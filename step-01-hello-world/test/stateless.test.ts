import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Send every HTTP request straight into this Worker's fetch handler, inside the
// same workerd runtime. No `wrangler dev` and no network needed. A request that
// never crosses the network has no Host header, and createMcpHandler checks
// Host against its allowed hostnames, so we set it the way a real client would.
const fetchWorker = (url: string | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Host", new URL(url).host);
  return exports.default.fetch(new Request(url, { ...init, headers }));
};

describe("stateless /mcp", () => {
  it("gives each of 20 concurrent greet calls its own name", async () => {
    // The official MCP client speaks the protocol for us. localhost is one of
    // the hostnames createMcpHandler accepts by default.
    const client = new Client({ name: "stateless-test", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), { fetch: fetchWorker }),
    );

    const names = Array.from({ length: 20 }, (_, i) => `Person ${i + 1}`);

    // Fire all 20 at once. Each is its own POST to /mcp, so the Worker handles
    // them concurrently in the same isolate.
    const results = await Promise.all(
      names.map((name) => client.callTool({ name: "greet", arguments: { name } })),
    );

    results.forEach((result, i) => {
      const expected = `Hello, ${names[i]}! Welcome to Stockroom.`;
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ greeting: expected });
      expect(result.content).toEqual([{ type: "text", text: expected }]);
    });

    await client.close();
  });
});
