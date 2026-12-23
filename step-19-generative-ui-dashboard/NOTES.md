MCP URL: https://learn-mcp-step-19.anastoufiq-c.workers.dev/mcp

# Step 19 notes: generative UI or a fixed screen?

## What this is based on

Building the dashboard, the automated tests and screenshots of the widgets in a simulated host. **The 20-prompt evaluation hasn't been run in Claude or ChatGPT yet** (`evals/dashboard-run.md` is blank), so nothing here says how reliably either model picks the right screen.

Here "generative" means the model picks and fills panels from a fixed library. It never writes HTML, SQL or figures.

## Where generative UI fits well

- **Questions that span several views.** "Where's my import, and what's in my draft?" or "What's selling and what isn't?" get one screen with just those panels. A fixed page would need one layout per combination, or show everything.
- **Varied wording about the same data.** A manager doesn't have to know which report to open. The model maps the question to a period and up to six panels.
- **Adding to it.** A new panel type works alongside the others without designing a new page.
- **Staying safe while flexible.** The choices are a strict schema. The server turns period names into dates using the company's fiscal year, takes the company from the sign-in, and marks names typed by people as untrusted. A panel with no data says so and the others still show.

## Where a fixed UI is better

- **Order entry.** It's frequent, always has the same fields and changes data. The order form stays one fixed widget: the model opens it and may pre-fill it, but doesn't compose it.
- **Single, known views.** One chart, a list of orders or the yearly report already have their own tools and widgets. A dashboard around one chart adds a choice that can go wrong and nothing else.
- **Changing the period.** Once the dashboard is up, buttons are quicker and more predictable than asking again. They call the same tool with the same panels, then tell the model what changed.
- **Routines that must look the same each time.** The monthly sales review shouldn't vary, so its skill names the six panels. That is a fixed screen written as instructions: the model should follow it, but nothing forces it to. A plain fixed page would guarantee it.
- **One number or a rule.** "What's our average order value?" or "Can we give a 10% discount?" need a sentence, not a screen.

## What it costs

- The same question may produce different panels on different days or in different clients. An evaluation can measure this but not remove it.
- Tool and skill descriptions become part of the UI, so a wording change can change which screen appears. The evaluation needs rerunning after one.
- One widget that holds every panel type is more to test than a single-purpose one, and chart labels get small at phone width (not fixed yet).

## The rule I'd use

Fix the screens people use often, that change data, or that must look identical. Let the model compose read-only views for open questions, from a small set of approved panels.

## Still to check

- [ ] Run the 20 prompts in Claude and ChatGPT and record them (`npm run evals:dashboard-score`).
- [ ] Revise this page where the results disagree with it, especially the monthly review and the one-number prompts.

## Evaluation results

Not run yet.

## Practice questions

Practice:
