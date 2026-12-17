import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/keys";
import type { UserState } from "./user-state";

// The only way to reach a UserState object. The name comes from the tenant
// context that index.ts built from the verified token and the membership row
// re-read from D1 on this request (src/tenant/context.ts), through the step 7
// helper, so it is always org:<orgId>:user:<userId>.
//
// It takes the tenant context, never an ID: no tool, resource or prompt
// accepts a company or user ID, so the model can't name someone else's
// object. Getting the stub doesn't start the object; the first call does.

/** The signed-in user's own UserState object, in their current company. */
export function userState(tenant: Pick<TenantContext, "orgId" | "userId">): DurableObjectStub<UserState> {
  return env.USER_STATE.getByName(tenantObjectName(tenant));
}
