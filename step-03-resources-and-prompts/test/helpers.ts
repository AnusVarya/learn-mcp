import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { exports } from "cloudflare:workers";

// Send every HTTP request straight into this Worker's fetch handler, inside the
// same workerd runtime. No `wrangler dev` and no network needed. A request that
// never crosses the network has no Host header, and createMcpHandler checks
// Host against its allowed hostnames, so we set it the way a real client would.
const fetchWorker = (url: string | URL, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Host", new URL(url).host);
  return exports.default.fetch(new Request(url, { ...init, headers }));
};

/** Connects the official MCP client to this Worker's /mcp endpoint. */
export async function connect(): Promise<Client> {
  // localhost is one of the hostnames createMcpHandler accepts by default.
  // The SDK's client speaks the 2025 protocol unless told otherwise. Pin it to
  // 2026-07-28, the revision this bootcamp targets, so the tests exercise the
  // stateless protocol (and subscriptions/listen) rather than the legacy one.
  const client = new Client(
    { name: "notes-test", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), { fetch: fetchWorker }),
  );
  return client;
}
