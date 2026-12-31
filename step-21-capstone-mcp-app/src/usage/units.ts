// What one tool call costs, in units of the company's monthly allowance
// (src/billing/plans.ts). Every tool costs 1 unit except these: looking at the
// plan, paying, and finding out which company you're in. None of this server's
// tools starts a large job, so there is no heavier price and nothing to confirm.

const FREE: ReadonlySet<string> = new Set(["get_my_plan", "upgrade_plan", "list_my_companies"]);

export const unitsFor = (tool: string) => (FREE.has(tool) ? 0 : 1);
