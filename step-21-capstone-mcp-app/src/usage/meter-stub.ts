import { env } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { companyObjectName } from "../tenant/keys";
import type { UsageMeter } from "./meter";

// The only way to reach a UsageMeter: named from the verified company.

export function usageMeter(tenant: Pick<TenantContext, "orgId">): DurableObjectStub<UsageMeter> {
  return env.USAGE_METER.getByName(companyObjectName(tenant));
}
