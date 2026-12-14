import { describe, expect, it } from "vitest";
import { companyObjectName, TenantEnvelope, tenantEnvelope, tenantKey, tenantObjectName } from "../src/tenant/keys";
import { tenant } from "./helpers";

// Unit tests for the tenant-scoped names (src/tenant/keys.ts). Every later
// step builds KV keys, Durable Object names and background messages with
// these, so a mistake here would leak in many places at once.

const a = tenant("ayesha", "karachi-foods", "member");
const b = tenant("ayesha", "lahore-traders", "member"); // the same person in another company

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(a, "settings")).toBe("org:karachi-foods:settings");
    expect(tenantKey(a, "cache", "top_customers")).toBe("org:karachi-foods:cache:top_customers");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(a, "settings")).not.toBe(tenantKey(b, "settings"));
  });

  it("needs at least one part after the company", () => {
    expect(() => tenantKey(a)).toThrow(/at least one part/);
  });

  it("refuses empty parts and parts with ':', so no key can pass for another", () => {
    expect(() => tenantKey(a, "")).toThrow();
    // Without this rule, ("a:b") and ("a", "b") would be the same key, and a
    // part could pretend to start another company's segment.
    expect(() => tenantKey(a, "x:org:lahore-traders")).toThrow(/':'/);
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
    expect(() => tenantKey({ orgId: "karachi:foods" }, "settings")).toThrow();
  });
});

describe("Durable Object names", () => {
  it("name one person in one company", () => {
    expect(tenantObjectName(a)).toBe("org:karachi-foods:user:ayesha");
  });

  it("differ for the same person in two companies", () => {
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
  });

  it("name state the whole company shares", () => {
    expect(companyObjectName(a)).toBe("org:karachi-foods");
    expect(companyObjectName(a)).not.toBe(companyObjectName(b));
  });

  it("refuse IDs that would blur the name", () => {
    expect(() => tenantObjectName({ orgId: "karachi-foods", userId: "x:user:bilal" })).toThrow();
    expect(() => tenantObjectName({ orgId: "", userId: "ayesha" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries the company, the person and the request, and nothing else", () => {
    expect(tenantEnvelope(a)).toEqual({ orgId: "karachi-foods", userId: "ayesha", requestId: a.requestId });
    // The role and tier are left out on purpose: a handler re-reads the
    // current role when it runs, instead of trusting one captured earlier.
    expect(Object.keys(tenantEnvelope(a)).sort()).toEqual(["orgId", "requestId", "userId"]);
  });

  it("is refused by a handler when a field is missing or blank", () => {
    expect(TenantEnvelope.safeParse({ orgId: "karachi-foods", userId: "ayesha" }).success).toBe(false);
    expect(TenantEnvelope.safeParse({ orgId: "", userId: "ayesha", requestId: "r1" }).success).toBe(false);
    expect(TenantEnvelope.safeParse({ orgId: "karachi-foods", userId: "ayesha", requestId: "r1" }).success).toBe(true);
  });
});
