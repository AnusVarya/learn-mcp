// A rule of the business said no: not found, wrong status, not enough stock.
// Thrown inside forTenant, so the transaction rolls back, and turned into a
// tool error the model can recover from (src/tools/inventory-result.ts).
export class Refusal extends Error {}
