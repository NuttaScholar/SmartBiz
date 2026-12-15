import React, { useMemo } from "react";
import { useStockContext } from "../hooks/useStockContex";
import { stockDialog_e } from "../context/StockContext";
import { productType_e } from "../../../enum";
import { productInfo_t } from "../../../API/StockService/type";
import DialogEditProductList from "../../../component/Organisms/DialogEditProductList";
import DialogQuestion from "../../../component/Organisms/DialogQuestion";

//*********************************************
// Type
//*********************************************
//*********************************************
// Constante
//*********************************************

//*********************************************
// Transition
//*********************************************

//*********************************************
// Interface
//*********************************************
interface myProps {
  type: "in" | "out";
  listOption?: productInfo_t[];
}
//*********************************************
// Component
//*********************************************
const DialogStockEdit: React.FC<myProps> = (props) => {
  // Hook *********************
  const { state, setState } = useStockContext();
  const [stockWarning, setStockWarning] = React.useState<string | null>(null);
  //const authContext = useAuth();
  // Local Variable ***********
  const info = useMemo(() => {
    if (state.productList && state.indexList !== undefined) {
      return state.productList[state.indexList];
    } else {
      return {
        id: "",
        name: "",
        amount: 0,
        price: 0,
        img: "",
        type: productType_e.another,
      } as productInfo_t;
    }
  }, [state.productList, state.indexList]);
  // Local Function ***********
  const handleSubmit = (val :productInfo_t) => {    
    if (props.type === "out") {
      const stockAmount =
        props.listOption?.find((item) => item.id === val.id)?.actualAmount ?? 0;
      const amount = val.amount || 0;

      if (amount > stockAmount) {
        setStockWarning(`จำนวนสินค้า ${val.name || val.id} มีในสต็อกจริงเพียง ${stockAmount} ชิ้น แต่ต้องการตัด ${amount} ชิ้น`);
        return;
      }
    }

    setState({
      ...state,
      dialogOpen: stockDialog_e.none,
      productList: state.productList?.map((item, index) =>
        index === state.indexList ? val : item
      ),
    });
  };
  const onClose = () => {
    setState({ ...state, dialogOpen: stockDialog_e.none });
  };
  return (
    <>
      <DialogEditProductList
        open={state.dialogOpen === stockDialog_e.editForm}
        onClose={onClose}
        defaultValue={info}
        onSubmit={handleSubmit}
        hideFieldPrice={props.type === "out"}
      />
      <DialogQuestion
        open={stockWarning !== null}
        title="จำนวนสินค้าไม่เพียงพอ"
        content={stockWarning}
        confirmText="ตกลง"
        hideCancel
        onConfirm={() => setStockWarning(null)}
        onClose={() => setStockWarning(null)}
      />
    </>
  );
};
export default DialogStockEdit;
