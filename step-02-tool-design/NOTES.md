**Live /mcp URL:** https://learn-mcp-step-02.anastoufiq.workers.dev/mcp

# Step 02 notes

## Bad tool vs good tool: `save` vs `create_note`

Both tools store a note in Workers KV. The bad one is in `src/examples/bad-save-tool.ts` (not registered, so never deployed); the good one is in `src/tools/create-note.ts`. A model never sees the code, only the name, description, input schema and annotations, so that is where they differ.

| | Bad: `save` | Good: `create_note` |
|---|---|---|
| Name | `save`: save what? | `create_note`: a verb and the thing it acts on |
| Description | None | What it does, what it returns, when to use it, and that each call adds a new note |
| Input | `data`: anything | `account` (1–80 chars), `kind` (`call`, `meeting`, `email`, `follow_up`, `other`), `title` (1–100), `body` (1–2,000), each described with an example |
| Output | `"ok"` | The saved note with its new `id`, as text and as structured content |
| Annotations | None, so hosts assume the worst | Not read-only, not destructive, not idempotent |
| Errors | Throws, and the model sees a raw exception | Each message says how to fix the call; a KV failure says to check `list_notes` before retrying |

### Why the good version gets called correctly more often

1. **The model can find it.** When a user says "log that I called Ali at Karachi Foods", the model matches that against tool names and descriptions. `create_note` with "use it when the user asks you to note, record, log or remember something about a customer" is an obvious match. `save` with no description is a guess, and it could just as well be taken for saving a file or a setting.
2. **The model sends the right shape.** The schema tells the model exactly which fields a note has. With `data: any`, one call sends a string, the next an object with `text`, the next `{ customer, note }`, so the stored notes have no consistent shape and nothing can list or filter them later.
3. **Mistakes are stopped and explained.** An empty title, a 5,000-character body or the kind `"phone"` is rejected before anything is saved, with a message that says what to send instead, so the model's retry succeeds. `save` stores whatever it gets.
4. **The model can follow up.** `create_note` returns the note's ID, so "actually, delete that" becomes a `delete_note` call. After `save` returns `"ok"`, the model has nothing to refer to.
5. **Hosts treat it safely.** With annotations, Claude and ChatGPT know `create_note` adds data but never removes any. With none, `save` is treated as possibly destructive, so users get confirmation prompts they shouldn't need.
6. **Failures don't make duplicates.** If a write fails, `create_note` says the note may already exist and to check before retrying. A model retrying `save` after a raw exception may save the same note twice.

The good version is more code, but every extra line is information the model uses to pick the tool, fill it in, or recover when something goes wrong.

## Reflection

- **What I learned:** q k worker stateless he issi liye notes kv main jaate he taake jab naya mcp server create hoto data same rahe
- **What was hard:** main tool description or schema main confuse ho gaya phir mene research ki k description sirf us tool ki information he jabke schema input ya output ki qisam he
- **What I will learn next on my own:** main apni firm k liye issi tarah tools configure karonga jo mere client ki monthtly sales or puchase bataye ga
