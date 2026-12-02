import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

const GetTimeInput = z.object({
  timezone: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "An IANA time zone name, for example 'Asia/Karachi' or 'America/New_York'. " +
        "Leave it out to get the time in UTC.",
    ),
});

const GetTimeOutput = z.object({
  timezone: z.string().describe("The IANA time zone the time is shown in."),
  localTime: z.string().describe("The current date and time in that zone, written for people."),
  utcOffset: z.string().describe("The zone's current offset from UTC, for example 'GMT+05:00'."),
  iso: z.string().describe("The same moment as an ISO 8601 timestamp in UTC."),
});

export function registerGetTime(server: McpServer): void {
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time in an IANA time zone (UTC if none is given). " +
        "Use it when the user asks what time or date it is somewhere.",
      inputSchema: GetTimeInput,
      outputSchema: GetTimeOutput,
      annotations: {
        readOnlyHint: true, // changes nothing anywhere
        idempotentHint: false, // the answer changes every time it is called
        openWorldHint: false, // reads only the clock, no outside system
      },
    },
    async ({ timezone = "UTC" }) => {
      // Intl throws a RangeError for a name it doesn't know. We turn that into
      // a clear tool error the model can fix by retrying, instead of a crash.
      let localFormat: Intl.DateTimeFormat;
      let offsetFormat: Intl.DateTimeFormat;
      try {
        localFormat = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        });
        offsetFormat = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          timeZoneName: "longOffset",
        });
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                `Unknown time zone '${timezone}'. Use an IANA name such as ` +
                "'Asia/Karachi', 'Europe/London' or 'UTC'.",
            },
          ],
        };
      }

      const now = new Date();
      const output = {
        timezone: localFormat.resolvedOptions().timeZone,
        localTime: localFormat.format(now),
        utcOffset:
          offsetFormat.formatToParts(now).find((part) => part.type === "timeZoneName")?.value ??
          "unknown",
        iso: now.toISOString(),
      };
      return {
        content: [{ type: "text", text: `${output.localTime} (${output.timezone}, ${output.utcOffset})` }],
        structuredContent: output,
      };
    },
  );
}
