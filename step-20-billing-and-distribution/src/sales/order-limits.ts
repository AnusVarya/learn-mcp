// The limits on one order, shared by create_order's input schema
// (src/tools/create-order.ts) and the CSV import's row checks
// (src/imports/rows.ts), so a row the import accepts is one create_order
// would accept too. The order form widget keeps its own copy
// (widgets/order-form/data.ts), because widgets are bundled apart from the server.

export const MAX_LINES = 50;
export const MAX_QUANTITY = 10_000;
