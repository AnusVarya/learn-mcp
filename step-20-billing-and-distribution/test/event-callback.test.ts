import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { allowedHosts, checkCallbackUrl, hostAddresses, isPublicAddress } from "../src/events/callback-url";
import { post, secretBytes, sign, verifyCallback } from "../src/events/webhook";
import wranglerConfig from "../wrangler.jsonc?raw";
import { type Endpoint, fakeInternet, HOOK, SECRET } from "./event-helpers";

// Where a webhook may go, and how it's signed and sent (step 15). No database.

const hosts = allowedHosts(" hooks.example.test, Hooks.Other.Test ,");

describe("which callback URLs are accepted", () => {
  it("sends nowhere as shipped: an empty EVENT_CALLBACK_HOSTS approves no host at all (step 16, threat model R10)", () => {
    expect(wranglerConfig).toMatch(/"EVENT_CALLBACK_HOSTS": ""/);
    const none = allowedHosts("");
    expect(none.size).toBe(0);
    for (const url of ["https://hooks.chatgpt.com/x", "https://claude.ai/cb", HOOK]) expect(checkCallbackUrl(url, none)).toMatchObject({ ok: false });
  });

  it("takes https on an approved host, and nothing that only looks like one", () => {
    expect(checkCallbackUrl(HOOK, hosts)).toMatchObject({ ok: true });
    expect(checkCallbackUrl("https://HOOKS.other.test/x?y=1", hosts)).toMatchObject({ ok: true });
    for (const url of [
      "https://example.test/",
      "https://evil.hooks.example.test/",
      "https://hooks.example.test.evil.com/",
      "https://evil.com/?hooks.example.test",
    ]) {
      expect(checkCallbackUrl(url, hosts), url).toMatchObject({ ok: false, reason: expect.stringMatching(/doesn't send events to that host/) });
    }
    expect(checkCallbackUrl(HOOK, allowedHosts(""))).toMatchObject({ ok: false }); // an empty list allows nothing
  });

  it.each([
    ["http", "http://hooks.example.test/"],
    ["another scheme", "ftp://hooks.example.test/"],
    ["not a URL", "hooks.example.test"],
    ["a login", "https://user:pass@hooks.example.test/"],
    ["a login that hides the host", "https://hooks.example.test@evil.com/"],
    ["a port", "https://hooks.example.test:8443/"],
    ["a fragment", "https://hooks.example.test/#x"],
    ["an IPv4 address", "https://10.0.0.1/"],
    ["IPv4 as one number", "https://2130706433/"],
    ["IPv4 in hex", "https://0x7f.1/"],
    ["an IPv6 address", "https://[::1]/"],
    ["localhost", "https://localhost/"],
    ["a name under localhost", "https://app.localhost/"],
    ["an internal name", "https://metadata.google.internal/"],
    ["a .local name", "https://printer.local/"],
    ["a name with no dot", "https://intranet/"],
    ["a trailing dot", "https://hooks.example.test./"],
  ])("refuses %s, even if the host were on the list", (_what, url) => {
    const everything = allowedHosts(`hooks.example.test,evil.com,10.0.0.1,127.0.0.1,[::1],localhost,app.localhost,metadata.google.internal,printer.local,intranet,hooks.example.test.`);
    const checked = checkCallbackUrl(url, everything);
    // The login that hides a host parses as evil.com, and is refused for its login.
    expect(checked.ok).toBe(false);
  });
});

describe("which addresses are public", () => {
  it.each(["93.184.216.34", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.0.1", "100.128.0.1", "2606:4700::1111", "2a00:1450:4009::1"])("%s is", (address) =>
    expect(isPublicAddress(address)).toBe(true),
  );
  it.each([
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:a00:1", "64:ff9b::a00:1", "2001::1", "2001:db8::1", "2002:a00:1::", "3fff::1",
    "", "not an address", "999.1.1.1", "cname.example.test.",
  ])("%s isn't", (address) => expect(isPublicAddress(address)).toBe(false));

  it("one private address among several is enough to refuse the host", async () => {
    expect(await hostAddresses("x", async () => ["93.184.216.34", "2606:4700::1111"])).toBe("public");
    expect(await hostAddresses("x", async () => ["93.184.216.34", "10.0.0.1"])).toBe("private");
    expect(await hostAddresses("x", async () => [])).toBe("unknown");
  });
});

describe("signing", () => {
  it("matches the example in the Standard Webhooks specification", async () => {
    const body = '{"test": 2432232314}';
    expect(await sign("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, body)).toBe(
      "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    );
  });

  it("accepts only whsec_ and 24 to 64 bytes", () => {
    expect(secretBytes(SECRET)).toHaveLength(32);
    for (const bad of ["", "whsec_", btoa("x".repeat(32)), `whsec_${btoa("x".repeat(23))}`, `whsec_${btoa("x".repeat(65))}`, "whsec_not base64!"]) {
      expect(secretBytes(bad), bad).toBeNull();
    }
  });
});

describe("sending", () => {
  let net: Endpoint;
  beforeEach(() => {
    net = fakeInternet();
  });
  afterEach(() => vi.restoreAllMocks());
  const send = () => post({ url: new URL(HOOK), secrets: [SECRET], webhookId: "msg_1", subscriptionId: "sub_1", body: { hello: "world" } });

  it("signs exactly the body it sends, with the four headers", async () => {
    expect(await send()).toMatchObject({ ok: true });
    const [request] = net.received;
    expect(request!.headers.get("webhook-id")).toBe("msg_1");
    expect(request!.headers.get("x-mcp-subscription-id")).toBe("sub_1");
    const timestamp = Number(request!.headers.get("webhook-timestamp"));
    expect(Math.abs(timestamp - Date.now() / 1000)).toBeLessThan(5);
    expect(request!.headers.get("webhook-signature")).toBe(await sign(SECRET, "msg_1", timestamp, request!.text));
  });

  it("sends nothing to a host whose address is private now, whatever it was before", async () => {
    net.addresses = ["169.254.169.254"];
    expect(await send()).toEqual({ ok: false, final: true, error: "connection_refused" });
    net.addresses = []; // DNS didn't answer: worth another try
    expect(await send()).toEqual({ ok: false, final: false, error: "connection_refused" });
    expect(net.received).toEqual([]);
  });

  it.each([
    [302, { final: false, error: "http_4xx" }], // a redirect isn't followed; fakeInternet fails the test if it could be
    [404, { final: false, error: "http_4xx" }],
    [410, { final: true, error: "http_4xx" }],
    [413, { final: true, error: "http_4xx" }],
    [503, { final: false, error: "http_5xx" }],
  ])("treats %i as a failure", async (status, expected) => {
    net.reply = () => new Response(null, { status, headers: { location: "https://hooks.example.test/elsewhere" } });
    expect(await send()).toEqual({ ok: false, ...expected });
    expect(net.received).toHaveLength(1);
  });

  it("gives up on an endpoint that doesn't answer", async () => {
    net.reply = () => Promise.reject(new DOMException("timed out", "TimeoutError"));
    expect(await send()).toEqual({ ok: false, final: false, error: "timeout" });
  });

  it("verifies a callback only if it repeats the challenge", async () => {
    const verify = () => verifyCallback({ url: new URL(HOOK), secret: SECRET, subscriptionId: "sub_1" });
    expect(await verify()).toBeNull();
    expect(net.verifications[0]!.headers.get("webhook-id")).toMatch(/^msg_verification_[0-9a-f]{32}$/);
    for (const echo of [
      () => Response.json({ challenge: "something else" }),
      () => Response.json({}),
      () => Response.json(null),
      () => new Response("OK"),
      () => new Response("x".repeat(100_000)),
    ]) {
      net.echo = echo;
      expect(await verify()).toBe("challenge_failed");
    }
  });
});
