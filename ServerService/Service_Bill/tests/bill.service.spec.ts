import BillService from "../src/services/bill.service";
import { errorCode_e, OrderSource, OrderStatus, productType_e, stockStatus_e } from "../src/utils/enum";
import axios from "axios";
import { migrateInventoryDetails } from "../src/services/inventory-migration";

describe("BillService", () => {
  it("migrates legacy stock using orders that are still pending shipment", async () => {
    const bulkWrite = jasmine.createSpy("bulkWrite").and.resolveTo(undefined);
    const productModel = {
      find: jasmine.createSpy("find").and.returnValue({
        lean: () => Promise.resolve([{ _id: "mongo-id", id: "PROD001", amount: -2 }]),
      }),
      bulkWrite,
    };
    const orderModel = {
      aggregate: jasmine.createSpy("aggregate").and.resolveTo([
        { _id: "PROD001", quantity: 5 },
      ]),
    };

    await migrateInventoryDetails(orderModel as any, productModel as any);

    expect(bulkWrite).toHaveBeenCalledWith([{
      updateOne: {
        filter: { _id: "mongo-id", inventorySchemaVersion: { $ne: 2 } },
        update: { $set: { actualAmount: 3, pendingDeliveryAmount: 5, status: stockStatus_e.preOrder, inventorySchemaVersion: 2 } },
      },
    }]);
  });

  it("preserves a legacy negative balance without enough pending orders", async () => {
    const bulkWrite = jasmine.createSpy("bulkWrite").and.resolveTo(undefined);
    const productModel = {
      find: () => ({ lean: () => Promise.resolve([{ _id: "mongo-id", id: "P-OLD", amount: -34 }]) }),
      bulkWrite,
    };
    const orderModel = {
      aggregate: () => Promise.resolve([{ _id: "P-OLD", quantity: 2 }]),
    };
    spyOn(console, "warn");

    await migrateInventoryDetails(orderModel as any, productModel as any);

    expect(bulkWrite).toHaveBeenCalledWith([{
      updateOne: {
        filter: { _id: "mongo-id", inventorySchemaVersion: { $ne: 2 } },
        update: { $set: { actualAmount: 0, pendingDeliveryAmount: 34, status: stockStatus_e.preOrder, inventorySchemaVersion: 2 } },
      },
    }]);
  });

  function createService(contactExists = true) {
    const service = new BillService(
      {} as any,
      {} as any,
      {} as any,
      jasmine.createSpy("createServiceToken").and.returnValue("service-token"),
      undefined,
      "http://minio.example:9000/",
      "http://stock.example:3003/",
    ) as any;
    service.stockPost = spyOn(axios, "post").and.resolveTo({
      data: { success: true },
    } as any);
    service.contactRepo = {
      findByCodeName: jasmine
        .createSpy("findByCodeName")
        .and.resolveTo(contactExists ? { codeName: "CUST001", billName: "Customer One" } : null),
    };
    service.repo = {
      prepareOrder: jasmine.createSpy("prepareOrder").and.callFake((data) => ({
        ...data,
        orderID: data.orderID ?? "ORD-GENERATED",
      })),
      saveOrder: jasmine.createSpy("saveOrder").and.callFake((order) => Promise.resolve(order)),
      findByCustomerAndOrder: jasmine.createSpy("findByCustomerAndOrder").and.resolveTo([]),
      getOrder: jasmine.createSpy("getOrder"),
      updateDirectEvidence: jasmine.createSpy("updateDirectEvidence"),
      updateOrder: jasmine.createSpy("updateOrder").and.callFake((orderID, data) => Promise.resolve({ orderID, ...data })),
      updateStatus: jasmine.createSpy("updateStatus").and.callFake((orderID, status) => Promise.resolve({ orderID, status })),
      deleteOrder: jasmine.createSpy("deleteOrder").and.resolveTo({ orderID: "ORD001" }),
      findByStatus: jasmine.createSpy("findByStatus").and.resolveTo([]),
      findOnlineByCustomer: jasmine.createSpy("findOnlineByCustomer").and.resolveTo([]),
      findHistoryByCustomer: jasmine.createSpy("findHistoryByCustomer").and.resolveTo([]),
      updateOnlineEvidence: jasmine.createSpy("updateOnlineEvidence"),
      cancelOnline: jasmine.createSpy("cancelOnline"),
      cancelOnlineByAdmin: jasmine.createSpy("cancelOnlineByAdmin"),
      confirmOnlinePayment: jasmine.createSpy("confirmOnlinePayment"),
    };
    service.productRepo = {
      findById: jasmine.createSpy("findById").and.resolveTo({
        id: "PROD001",
        type: productType_e.merchandise,
        name: "Product One",
        img: "product/PROD001.jpg",
        status: stockStatus_e.normal,
        amount: 10,
        price: 500,
      }),
      findByIds: jasmine.createSpy("findByIds").and.resolveTo([
        {
          id: "PROD001",
          type: productType_e.merchandise,
          name: "Product One",
          img: "product/PROD001.jpg",
          status: stockStatus_e.normal,
          amount: 10,
          price: 500,
        },
      ]),
    };

    return service;
  }

  it("reads customer history across order sources", async () => {
    const service = createService();
    const orders = [{ source: OrderSource.Online, items: [] }, { source: OrderSource.Direct, items: [] }, { items: [] }];
    service.repo.findHistoryByCustomer.and.resolveTo(orders);
    const history = await service.getCustomerOrderHistory("CUST001");
    expect(history.items.map((order: any) => order.source)).toEqual([OrderSource.Online, OrderSource.Direct, OrderSource.Direct]);
    expect(history.hasMore).toBeFalse();
    expect(history.nextCursor).toBeNull();
    expect(service.repo.findHistoryByCustomer).toHaveBeenCalledWith("CUST001", 20, undefined);
    expect(service.repo.findOnlineByCustomer).not.toHaveBeenCalled();
  });

  it("stores direct evidence without changing the order status", async () => {
    const service = createService();
    const order = { orderID: "D1", customerID: "C1", source: OrderSource.Direct, status: OrderStatus.WaitingPayment };
    const evidence = { fileName: "proof.pdf", mimeType: "application/pdf", objectKey: "D1/proof", updatedAt: new Date() };
    service.repo.getOrder.and.resolveTo(order);
    service.repo.updateDirectEvidence.and.resolveTo({ ...order, confirmationEvidence: evidence });
    const result = await service.updateDirectEvidence("C1", "D1", evidence);
    expect(result.status).toBe(OrderStatus.WaitingPayment);
    expect(service.repo.updateDirectEvidence).toHaveBeenCalledWith("C1", "D1", evidence);
    expect(service.repo.updateStatus).not.toHaveBeenCalled();
  });

  it("rejects evidence access for a different customer and uploads to online orders", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({ customerID: "C1", source: OrderSource.Online });
    await expectAsync(service.getAdminEvidenceOrder("C2", "O1")).toBeRejected();
    await expectAsync(service.updateDirectEvidence("C1", "O1", {})).toBeRejected();
    expect(service.repo.updateDirectEvidence).not.toHaveBeenCalled();
  });

  it("rejects history requests without a customer", async () => {
    const service = createService();
    await expectAsync(service.getCustomerOrderHistory(undefined)).toBeRejected();
    expect(service.repo.findHistoryByCustomer).not.toHaveBeenCalled();
  });

  it("returns a bounded page and a cursor for the last returned order", async () => {
    const service = createService();
    const createdAt = new Date("2026-09-26T00:00:00.000Z");
    service.repo.findHistoryByCustomer.and.resolveTo([
      { orderID: "C", createdAt, items: [] },
      { orderID: "B", createdAt, items: [] },
      { orderID: "A", createdAt, items: [] },
    ]);
    const page = await service.getCustomerOrderHistory("CUST001", "2");
    expect(page.items.map((order: any) => order.orderID)).toEqual(["C", "B"]);
    expect(page.hasMore).toBeTrue();
    service.repo.findHistoryByCustomer.and.resolveTo([]);
    const last = await service.getCustomerOrderHistory("CUST001", "2", page.nextCursor);
    expect(service.repo.findHistoryByCustomer).toHaveBeenCalledWith("CUST001", 2, { createdAt, orderID: "B" });
    expect(last).toEqual({ items: [], hasMore: false, nextCursor: null });
  });

  it("rejects invalid pagination before querying orders", async () => {
    const service = createService();
    for (const limit of [0, 101, -1, 1.5, "bad", []]) {
      await expectAsync(service.getCustomerOrderHistory("CUST001", limit)).toBeRejected();
    }
    await expectAsync(service.getCustomerOrderHistory("CUST001", 20, "invalid")).toBeRejected();
    expect(service.repo.findHistoryByCustomer).not.toHaveBeenCalled();
  });

  it("creates an order when customerID exists in Contact", async () => {
    const service = createService();
    const payload = {
      customerID: "CUST001",
      status: OrderStatus.PrepareProduct,
      items: [
        {
          productID: "PROD001",
          quantity: 2,
          priceOriginal: 500,
          priceAfterDiscount: 450,
          discountPercent: 10,
        },
      ],
      totalAmount: 900,
    };

    const result = await service.createOrder(payload);

    expect(service.contactRepo.findByCodeName).toHaveBeenCalledWith("CUST001");
    expect(service.repo.prepareOrder).toHaveBeenCalledWith({
      ...payload,
      source: OrderSource.Direct,
    });
    expect(service.repo.saveOrder).toHaveBeenCalled();
    expect(result).toEqual({
      ...payload,
      orderID: "ORD-GENERATED",
      source: OrderSource.Direct,
      preOrder: false,
    });
  });

  it("stores PreOrder when reservation makes stock negative", async () => {
    const service = createService();
    service.stockPost.and.resolveTo({
      data: { success: true, data: { items: [
        { productID: "PROD001", beforeAmount: 1, afterAmount: -1 },
      ] } },
    });

    const order = await service.createOrder({
      customerID: "CUST001",
      status: OrderStatus.PrepareProduct,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 500, priceAfterDiscount: 500 }],
      totalAmount: 1000,
    });

    expect(order.preOrder).toBe(true);
    expect(service.repo.saveOrder).toHaveBeenCalledWith(jasmine.objectContaining({ preOrder: true }));
  });

  it("deducts stock when creating an order with an another product", async () => {
    const service = createService();
    const payload = {
      customerID: "CUST001",
      status: OrderStatus.PrepareProduct,
      items: [
        {
          productID: "OTHER001",
          quantity: 3,
          priceOriginal: 100,
          priceAfterDiscount: 100,
        },
      ],
      totalAmount: 300,
    };

    await service.createOrder(payload);

    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "ORD-GENERATED",
        note: "Reserve stock for order creation",
        items: [{ productID: "OTHER001", delta: -3 }],
      },
      {
        headers: {
          Authorization: "Bearer service-token",
          "Content-Type": "application/json",
        },
      },
    );
  });

  it("rejects an another product order when stock is insufficient", async () => {
    const service = createService();
    service.stockPost.and.rejectWith({
      response: {
        data: {
          errCode: errorCode_e.InvalidStateError,
          message: "Insufficient stock for product OTHER001. Available: 2",
        },
      },
    });

    try {
      await service.createOrder({
        customerID: "CUST001",
        status: OrderStatus.PrepareProduct,
        items: [
          {
            productID: "OTHER001",
            quantity: 3,
            priceOriginal: 100,
            priceAfterDiscount: 100,
          },
        ],
        totalAmount: 300,
      });
      fail("Expected createOrder to throw");
    } catch (err: any) {
      expect(err.code).toBe(errorCode_e.InvalidStateError);
      expect(service.repo.saveOrder).not.toHaveBeenCalled();
    }
  });

  it("restores stock through the API when saving a new order fails", async () => {
    const service = createService();
    service.repo.saveOrder.and.rejectWith(new Error("Order write failed"));

    try {
      await service.createOrder({
        customerID: "CUST001",
        status: OrderStatus.PrepareProduct,
        items: [{
          productID: "PROD001",
          quantity: 2,
          priceOriginal: 500,
          priceAfterDiscount: 500,
        }],
        totalAmount: 1000,
      });
      fail("Expected createOrder to throw");
    } catch (err: any) {
      expect(err.message).toBe("Order write failed");
      expect(service.stockPost.calls.count()).toBe(2);
      expect(service.stockPost.calls.argsFor(1)[1]).toEqual({
        reference: "ORD-GENERATED",
        note: "Rollback stock after order creation failed",
        items: [{ productID: "PROD001", delta: 2 }],
      });
    }
  });

  it("restores stock when deleting an order with an another product", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "ORD001",
      status: OrderStatus.PrepareProduct,
      items: [
        {
          productID: "OTHER001",
          quantity: 2,
          priceOriginal: 100,
          priceAfterDiscount: 100,
        },
      ],
      totalAmount: 200,
    });
    await service.deleteOrder("ORD001");

    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "ORD001",
        note: "Restore stock for order deletion",
        items: [{ productID: "OTHER001", delta: 2 }],
      },
      jasmine.any(Object),
    );
  });

  [
    OrderStatus.Submitted,
    OrderStatus.PaymentNotified,
    OrderStatus.PaymentConfirmed,
    OrderStatus.PrepareProduct,
    OrderStatus.PrepareShipment,
    OrderStatus.Billing,
    OrderStatus.WaitingPayment,
  ].forEach((status) => {
    it(`soft-cancels an online order in status ${status}`, async () => {
      const service = createService();
      const order = {
        orderID: "SO-001",
        source: OrderSource.Online,
        status,
        items: [{
          productID: "PROD001",
          quantity: 1,
          priceOriginal: 500,
          priceAfterDiscount: 500,
        }],
      };
      service.repo.getOrder.and.resolveTo(order);
      service.repo.cancelOnlineByAdmin.and.resolveTo({
        ...order,
        status: OrderStatus.Cancelled,
      });

      const result = await service.deleteOrder("SO-001");

      expect(service.repo.cancelOnlineByAdmin).toHaveBeenCalledWith("SO-001", status);
      expect(service.repo.deleteOrder).not.toHaveBeenCalled();
      expect(result).toEqual({ deleted: true });
    });
  });

  [OrderStatus.Completed, OrderStatus.Cancelled].forEach((status) => {
    it(`rejects cancellation of an online order in status ${status}`, async () => {
      const service = createService();
      service.repo.getOrder.and.resolveTo({
        orderID: "SO-001",
        source: OrderSource.Online,
        status,
        items: [{ productID: "PROD001", quantity: 1, priceOriginal: 100, priceAfterDiscount: 100 }],
      });

      await expectAsync(service.deleteOrder("SO-001")).toBeRejected();
      expect(service.stockPost).not.toHaveBeenCalled();
      expect(service.repo.cancelOnlineByAdmin).not.toHaveBeenCalled();
    });
  });

  it("restores physical stock for an older online order already ready to ship", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-OLD",
      source: OrderSource.Online,
      status: OrderStatus.PrepareShipment,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });
    service.repo.cancelOnlineByAdmin.and.resolveTo({ orderID: "SO-OLD", status: OrderStatus.Cancelled });

    await service.deleteOrder("SO-OLD");

    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "SO-OLD",
        note: "Restore stock for admin order cancellation",
        mode: "physical",
        items: [{ productID: "PROD001", delta: 2 }],
      },
      jasmine.any(Object),
    );
  });

  it("searches orders with optional status", async () => {
    const service = createService();

    const result = await service.searchOrders("CUST001", "ORD001", String(OrderStatus.Billing));

    expect(service.repo.findByCustomerAndOrder).toHaveBeenCalledWith(
      "CUST001",
      "ORD001",
      OrderStatus.Billing,
      undefined,
    );
    expect(result).toEqual([]);
  });

  it("adds stock product details to search order items", async () => {
    const service = createService();
    const createdAt = new Date("2026-05-23T10:00:00.000Z");
    service.repo.findByCustomerAndOrder.and.resolveTo([
      {
        orderID: "ORD001",
        customerID: "CUST001",
        status: OrderStatus.Billing,
        source: OrderSource.Direct,
        createdAt,
        totalAmount: 900,
        items: [
          {
            productID: "PROD001",
            quantity: 2,
            priceOriginal: 500,
            priceAfterDiscount: 450,
            discountPercent: 10,
          },
        ],
      },
    ]);

    const result = await service.searchOrders("CUST001", "ORD001", String(OrderStatus.Billing));

    expect(service.productRepo.findByIds).toHaveBeenCalledWith(["PROD001"]);
    expect(result).toEqual([
      {
        id: "ORD001",
        preOrder: false,
        customerID: "CUST001",
        customer: "Customer One",
        date: createdAt,
        total: 900,
        status: OrderStatus.Billing,
        source: OrderSource.Direct,
        list: [
          {
            id: "PROD001",
            type: productType_e.merchandise,
            name: "Product One",
            img: "http://minio.example:9000/product/PROD001.jpg",
            status: stockStatus_e.normal,
            price: 500,
            amount: 2,
            total: 900,
            percentDiscount: 10,
            priceAfterDiscount: 450,
          },
        ],
      },
    ]);
  });

  it("reports a product's PreOrder status in search results", async () => {
    const service = createService();
    service.productRepo.findByIds.and.resolveTo([{
      id: "PROD001",
      type: productType_e.merchandise,
      name: "Product One",
      img: "product/PROD001.jpg",
      status: stockStatus_e.preOrder,
      amount: -2,
    }]);
    service.repo.findByCustomerAndOrder.and.resolveTo([{
      orderID: "ORD001",
      customerID: "CUST001",
      status: OrderStatus.Billing,
      source: OrderSource.Direct,
      createdAt: new Date("2026-05-23T10:00:00.000Z"),
      totalAmount: 500,
      items: [{ productID: "PROD001", quantity: 1, priceOriginal: 500, priceAfterDiscount: 500 }],
    }]);

    const result = await service.searchOrders("CUST001", "ORD001", String(OrderStatus.Billing));
    expect(result[0].list[0].status).toBe(stockStatus_e.preOrder);
  });

  it("rebases a legacy product image URL onto the configured MinIO host", async () => {
    const service = createService();
    service.productRepo.findByIds.and.resolveTo([
      {
        id: "PROD001",
        type: productType_e.merchandise,
        name: "Product One",
        img: "https://old-minio.example:9000/product/PROD001.jpg",
        status: stockStatus_e.normal,
        price: 500,
      },
    ]);
    service.repo.findByCustomerAndOrder.and.resolveTo([
      {
        orderID: "ORD001",
        customerID: "CUST001",
        status: OrderStatus.Billing,
        createdAt: new Date("2026-05-23T10:00:00.000Z"),
        totalAmount: 450,
        items: [
          {
            productID: "PROD001",
            quantity: 1,
            priceOriginal: 500,
            priceAfterDiscount: 450,
            discountPercent: 10,
          },
        ],
      },
    ]);

    const result = await service.searchOrders("CUST001", "ORD001");

    expect(result[0].list[0].img)
      .toBe("http://minio.example:9000/product/PROD001.jpg");
  });

  it("rejects search orders with invalid status", async () => {
    const service = createService();

    try {
      await service.searchOrders(undefined, undefined, "99");
      fail("Expected searchOrders to throw");
    } catch (err: any) {
      expect(err.code).toBe(errorCode_e.InvalidInputError);
      expect(service.repo.findByCustomerAndOrder).not.toHaveBeenCalled();
    }
  });

  it("rejects order creation when customerID does not exist", async () => {
    const service = createService(false);

    try {
      await service.createOrder({ customerID: "UNKNOWN" });
      fail("Expected createOrder to throw");
    } catch (err: any) {
      expect(err.code).toBe(errorCode_e.NotFoundError);
      expect(service.repo.saveOrder).not.toHaveBeenCalled();
    }
  });

  it("rejects order creation when totalAmount does not match items total", async () => {
    const service = createService();

    try {
      await service.createOrder({
        customerID: "CUST001",
        status: OrderStatus.PrepareProduct,
        items: [
          {
            productID: "PROD001",
            quantity: 2,
            priceOriginal: 500,
            priceAfterDiscount: 450,
            discountPercent: 10,
          },
        ],
        totalAmount: 901,
      });
      fail("Expected createOrder to throw");
    } catch (err: any) {
      expect(err.code).toBe(errorCode_e.InvalidInputError);
      expect(service.repo.saveOrder).not.toHaveBeenCalled();
    }
  });

  it("blocks updates after an order reaches billing", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "ORD001",
      status: OrderStatus.Billing,
    });

    try {
      await service.updateOrder("ORD001", { totalAmount: 200 });
      fail("Expected updateOrder to throw");
    } catch (err: any) {
      expect(err.code).toBe(errorCode_e.InvalidStateError);
      expect(service.repo.updateOrder).not.toHaveBeenCalled();
    }
  });

  it("rejects protected fields in order updates", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "ORD001",
      status: OrderStatus.PrepareProduct,
      items: [
        {
          productID: "PROD001",
          quantity: 1,
          priceOriginal: 100,
          priceAfterDiscount: 100,
        },
      ],
      totalAmount: 100,
    });

    try {
      await service.updateOrder("ORD001", { status: OrderStatus.Completed });
      fail("Expected updateOrder to throw");
    } catch (err: any) {
      expect(err.code).toBe(errorCode_e.InvalidInputError);
      expect(service.repo.updateOrder).not.toHaveBeenCalled();
    }
  });

  it("moves an order to the next workflow step", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "ORD001",
      status: OrderStatus.PrepareProduct,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });

    const result = await service.moveToNextStep("ORD001");

    expect(service.repo.updateStatus).toHaveBeenCalledWith("ORD001", OrderStatus.PrepareShipment, OrderStatus.PrepareProduct);
    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "ORD001",
        note: "Fulfill reserved stock for shipment preparation",
        mode: "fulfillment",
        items: [{ productID: "PROD001", delta: -2 }],
      },
      jasmine.any(Object),
    );
    expect(result).toEqual({ orderID: "ORD001", status: OrderStatus.PrepareShipment });
  });

  it("creates an online order centrally in Submitted status", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo(null);
    const payload = {
      orderID: "SO-001",
      customerID: "CUST001",
      items: [{
        productID: "PROD001",
        quantity: 1,
        priceOriginal: 500,
        priceAfterDiscount: 450,
      }],
      totalAmount: 450,
    };

    await service.createOrder(payload, OrderSource.Online);

    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "SO-001",
        note: "Reserve stock for order creation",
        items: [{ productID: "PROD001", delta: -1 }],
        requireActualStock: true,
      },
      jasmine.any(Object),
    );

    expect(service.repo.prepareOrder).toHaveBeenCalledWith({
      ...payload,
      source: OrderSource.Online,
      status: OrderStatus.Submitted,
    });
  });

  it("fulfills reserved stock when an online order enters payment notification", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-001",
      customerID: "CUST001",
      source: OrderSource.Online,
      status: OrderStatus.Submitted,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });
    const evidence = { fileName: "receipt.png", mimeType: "image/png", objectKey: "receipt", updatedAt: new Date() };
    service.repo.updateOnlineEvidence.and.resolveTo({ orderID: "SO-001", status: OrderStatus.PaymentNotified, stockFulfilled: true });

    await service.updateOnlineEvidence("CUST001", "SO-001", evidence);

    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "SO-001",
        note: "Fulfill reserved stock for online payment notification",
        mode: "fulfillment",
        items: [{ productID: "PROD001", delta: -2 }],
      },
      jasmine.any(Object),
    );
    expect(service.repo.updateOnlineEvidence).toHaveBeenCalledWith("CUST001", "SO-001", evidence);
  });

  it("restores stock if payment evidence update loses the status race", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-001",
      customerID: "CUST001",
      source: OrderSource.Online,
      status: OrderStatus.Submitted,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });
    const evidence = { fileName: "receipt.png", mimeType: "image/png", objectKey: "receipt", updatedAt: new Date() };
    service.repo.updateOnlineEvidence.and.resolveTo(null);

    await expectAsync(service.updateOnlineEvidence("CUST001", "SO-001", evidence)).toBeRejected();
    expect(service.stockPost).toHaveBeenCalledTimes(2);
    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "SO-001",
        note: "Rollback online payment notification",
        mode: "fulfillment",
        items: [{ productID: "PROD001", delta: 2 }],
      },
      jasmine.any(Object),
    );
  });

  it("does not fulfill stock again when payment evidence is replaced or confirmed", async () => {
    const service = createService();
    const evidence = { fileName: "receipt.png", mimeType: "image/png", objectKey: "receipt", updatedAt: new Date() };
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-001",
      customerID: "CUST001",
      source: OrderSource.Online,
      status: OrderStatus.PaymentNotified,
      stockFulfilled: true,
      confirmationEvidence: evidence,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });
    service.repo.updateOnlineEvidence.and.resolveTo({ orderID: "SO-001", status: OrderStatus.PaymentNotified, stockFulfilled: true });
    service.repo.confirmOnlinePayment.and.resolveTo({ orderID: "SO-001", status: OrderStatus.PrepareProduct, stockFulfilled: true });

    await service.updateOnlineEvidence("CUST001", "SO-001", evidence);
    await service.confirmOnlinePayment("SO-001", "admin");

    expect(service.stockPost).not.toHaveBeenCalled();
  });

  it("restores physical stock when an admin cancels a notified online order", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-001",
      source: OrderSource.Online,
      status: OrderStatus.PaymentNotified,
      stockFulfilled: true,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });
    service.repo.cancelOnlineByAdmin.and.resolveTo({ orderID: "SO-001", status: OrderStatus.Cancelled });

    await service.deleteOrder("SO-001");

    expect(service.stockPost).toHaveBeenCalledWith(
      "http://stock.example:3003/stock/adjust",
      {
        reference: "SO-001",
        note: "Restore stock for admin order cancellation",
        mode: "physical",
        items: [{ productID: "PROD001", delta: 2 }],
      },
      jasmine.any(Object),
    );
  });

  it("does not fulfill stock twice when a confirmed online order becomes ready to ship", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-001",
      source: OrderSource.Online,
      status: OrderStatus.PrepareProduct,
      stockFulfilled: true,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });

    await service.moveToNextStep("SO-001");

    expect(service.repo.updateStatus).toHaveBeenCalledWith("SO-001", OrderStatus.PrepareShipment, OrderStatus.PrepareProduct);
    expect(service.stockPost).not.toHaveBeenCalled();
  });

  it("fulfills a legacy online packing order when it becomes ready to ship", async () => {
    const service = createService();
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-OLD",
      source: OrderSource.Online,
      status: OrderStatus.PrepareProduct,
      items: [{ productID: "PROD001", quantity: 2, priceOriginal: 100, priceAfterDiscount: 100 }],
    });

    await service.moveToNextStep("SO-OLD");

    expect(service.repo.updateStatus).toHaveBeenCalledWith("SO-OLD", OrderStatus.PrepareShipment, OrderStatus.PrepareProduct, true);
    expect(service.stockPost).toHaveBeenCalledTimes(1);
  });

  it("skips Billing after an online order is ready to ship", async () => {
    const service = createService();
    service.createIncomeTransaction = jasmine
      .createSpy("createIncomeTransaction")
      .and.resolveTo(undefined);
    service.repo.getOrder.and.resolveTo({
      orderID: "SO-001",
      customerID: "CUST001",
      source: OrderSource.Online,
      status: OrderStatus.PrepareShipment,
      items: [{
        productID: "PROD001",
        quantity: 1,
        priceOriginal: 500,
        priceAfterDiscount: 450,
      }],
    });

    await service.moveToNextStep("SO-001");

    expect(service.repo.updateStatus).toHaveBeenCalledWith(
      "SO-001",
      OrderStatus.Completed,
    );
  });
});
