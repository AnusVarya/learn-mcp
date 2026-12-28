Live MCP URL: https://learn-mcp-step-01.anastoufiq.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A stateless remote MCP server on Cloudflare Workers with two tools, `greet` and `get_time`. `src/index.ts` creates Cloudflare's `createMcpHandler` once and serves `/mcp`. For every request, the handler calls `createServer()` in `src/server.ts`, which builds a new `McpServer` (MCP SDK v2) and registers the tools from `src/tools/`. Nothing about a request is kept in module scope.

## Setup

```
npm install
```

- This npm only runs packages' install scripts when `allowScripts` in `package.json` allows them. `esbuild` and `workerd` are allowed, because Wrangler and the tests need them. `core-js-pure` stays blocked: its script only prints a funding message.
- On Windows, `workerd` needs the Microsoft Visual C++ Redistributable (x64). Without it, Wrangler fails with `write EOF`. Install it with `winget install Microsoft.VCRedist.2015+.x64`.

## Run locally

```
npm run dev
```

The MCP endpoint is `http://localhost:8787/mcp`. To try it from a second terminal with the MCP Inspector:

```
npx @modelcontextprotocol/inspector --cli --server-url http://localhost:8787/mcp --transport http --method tools/list
npx @modelcontextprotocol/inspector --cli --server-url http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Ayesha
npx @modelcontextprotocol/inspector --cli --server-url http://localhost:8787/mcp --transport http --method tools/call --tool-name get_time --tool-arg timezone=Asia/Karachi
```

For the web Inspector, run `npx @modelcontextprotocol/inspector`. Then choose **Streamable HTTP**, enter the URL and click **Connect**.

## Test

```
npm run typecheck   # wrangler types, then tsc for src/ and test/
npm test            # Vitest inside workerd, through @cloudflare/vitest-plugin
```

`test/stateless.test.ts` sends 20 concurrent `greet` calls with different names, and checks that each response carries its own name. That is how we know the server keeps no request state.

## Deploy

```
npx wrangler login
npm run deploy
```

The Worker is `learn-mcp-step-01`. The MCP URL is the printed `workers.dev` address plus `/mcp` (see the top of this file). Errors from the deployed server show up in the Cloudflare dashboard under **Workers & Pages → learn-mcp-step-01 → Logs**.

## Connect a client

- **claude.ai and Claude Desktop:** go to Customize → Connectors → Add → Custom → Web. Enter the URL and choose no authentication. Test prompt: "Use the Stockroom step 01 connector to greet Ayesha."
- **ChatGPT:** go to Plugins → + → Add custom MCP server. Enter the URL, choose no authentication, then click Create as a plugin. Test prompt: "@Stockroom step 01 greet Ayesha using the greet tool."

## Problems we hit, and their fixes

- **"Compatibility date … is in the future":** Wrangler checks `compatibility_date` against today's date in UTC, not your local date.
- **"Missing Host header" in tests:** `createMcpHandler` checks the `Host` header, so the test's fetch helper sets it.
- **TLS handshake failure right after the first deploy:** the new `workers.dev` subdomain needed a few minutes for its HTTPS certificate.
- **`@cloudflare/vitest-pool-workers` is deprecated:** use `@cloudflare/vitest-plugin` instead (same API). The old package's last release brings an older runtime that can't run this step's compatibility date.

## Reflection

- **What I learned:** a remote MCP server is just a Worker at a `/mcp` URL, and it stays safe for many users at once because `createMcpHandler` builds a fresh `McpServer` for every request instead of sharing one.
- **What was hard:** the local tools kept failing before my code even ran (the `write EOF` error from a missing Visual C++ runtime, a compatibility date that was "in the future" in UTC, and a renamed Vitest package); I got past each one by reading the exact error, finding its cause and fixing that one thing.
- **What I will learn next on my own:** how the 2026-07-28 MCP spec works without sessions, by reading the raw `tools/call` requests and responses in the MCP Inspector.
