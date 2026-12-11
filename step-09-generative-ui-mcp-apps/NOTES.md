https://learn-mcp-step-09.anastoufiq.workers.dev/mcp

# Step 9: Generative UI with MCP Apps

Three React widgets, built with the standard MCP Apps APIs only (`@modelcontextprotocol/ext-apps`), served as `ui://stockroom/...` resources:

- **OrdersTable** for `list_orders`, with Load more (calls `list_orders` back through the host)
- **SalesChart** for `get_sales_summary`, with Month / Product / Customer buttons (calls `get_sales_summary` back)
- **OrderForm**, opened by the new read-only `open_order_form`, which places the order by calling `create_order` back through the host

Tested in Claude and ChatGPT with the checklist in `CLIENT-TESTS.md`: all checks passed in both. Screenshots: `claude.png`, `chatgpt.png`.

Setup notes: this step's Neon branches (`step-09`, `step-09-dev`) are in a second Neon project, because the first one reached the free plan's 10-branch limit.

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
