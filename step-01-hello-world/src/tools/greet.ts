import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

const GreetInput = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe("The name of the person to greet, for example 'Ayesha'."),
});

const GreetOutput = z.object({
  greeting: z.string().describe("The greeting, ready to show to the user."),
});

export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for one person by name. " +
        "Use it when the user asks you to greet, welcome or say hello to someone.",
      inputSchema: GreetInput,
      outputSchema: GreetOutput,
      annotations: {
        readOnlyHint: true, // changes nothing anywhere
        idempotentHint: true, // the same name always gives the same greeting
        openWorldHint: false, // talks to no outside system
      },
    },
    async ({ name }) => {
      const output = { greeting: `Hello, ${name}! Welcome to Stockroom.` };
      return {
        // A short text summary for clients that only read text, plus the same
        // data as structured content that matches outputSchema.
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
