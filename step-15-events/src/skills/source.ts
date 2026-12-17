import type { McpServer } from "@modelcontextprotocol/server";
import { type Skill, type SkillReadResult, type SkillSource, SkillsExtension, skillEntry } from "@modelcontextprotocol/server/ext/skills";
import { getCompanyPlaybook } from "../company/playbook";
import { getCompanySettings } from "../company/settings";
import { logSafely } from "../db/safe-error";
import type { TenantContext } from "../tenant/context";
import { renderCompanyPlaybook } from "./company-playbook";
import { sharedSkillEntries, sharedSkillFile } from "./shared";
import { COMPANY_PLAYBOOK, mimeTypeOf, skillPath, skillUri } from "./uris";

// Skills over MCP (the io.modelcontextprotocol/skills extension, book lesson
// 20.11), served with the SDK's SkillsExtension. It does the protocol work:
// it declares the extension, answers skills/list and skills/get, serves every
// skill:// file through resources/read, checks the entries we hand it, and
// answers -32602 for a skill we don't serve.
//
// What we decide, in the SkillSource below:
//   - Which skills this caller sees: the shared ones (src/skills/shared.ts)
//     for everyone, and company-playbook only if the caller's company has a
//     playbook, built from that company's rows and nobody else's. The company
//     comes from the verified tenant context (step 7), never from a URI or any
//     other input.
//   - How results may be cached: privately, and not reused (ttlMs 0). The
//     playbook's list, entry and file differ by company under the same URI,
//     so a shared cache could hand one company's playbook to another. The
//     shared skills could be cached publicly, but one extension takes one
//     cache setting, and "private" can't leak.
//   - Digests: published for every file, the playbook's included (not
//     "dynamic"), so a client can bind the user's approval to exactly what
//     they approved, and asks again when an admin changes the playbook.

export const SKILLS_CACHE = { ttlMs: 0, cacheScope: "private" } as const;

const PLAYBOOK_URI = skillUri(COMPANY_PLAYBOOK);

type CompanySkill = { entry: Skill; text: string };

/** The caller's company-playbook skill, or null if their company has no playbook. */
async function buildCompanyPlaybook(tenant: TenantContext): Promise<CompanySkill | null> {
  const [playbook, settings] = await Promise.all([getCompanyPlaybook(tenant), getCompanySettings(tenant)]);
  if (playbook === null) return null;
  const text = renderCompanyPlaybook(playbook, settings);
  return { entry: await skillEntry(skillPath(COMPANY_PLAYBOOK), { "SKILL.md": text }), text };
}

/** Serves this server's skills to the caller in `tenant`. Call it once per McpServer, before it connects. */
export function registerSkills(server: McpServer, tenant: TenantContext): void {
  // Built at most once per request (createServer runs per request), so a
  // list and a read in the same request see the same playbook. Nothing is
  // kept between requests.
  let companySkill: Promise<CompanySkill | null> | undefined;
  const company = () => (companySkill ??= buildCompanyPlaybook(tenant));

  const source: SkillSource = {
    async list() {
      const shared = await sharedSkillEntries();
      try {
        const own = await company();
        return { skills: own ? [...shared, own.entry] : shared };
      } catch (error) {
        // The shared skills still work without the database; the playbook
        // comes back on the next list. Only the error's kind is logged.
        logSafely("Couldn't build the company-playbook skill", error);
        return { skills: shared };
      }
    },

    async get(uri) {
      if (uri === PLAYBOOK_URI) return (await company())?.entry;
      return (await sharedSkillEntries()).find((entry) => entry.uri === uri);
    },

    async read(uri): Promise<SkillReadResult | undefined> {
      let result: SkillReadResult | undefined;
      if (uri === PLAYBOOK_URI) {
        const own = await company();
        result = own ? { text: own.text, mimeType: "text/markdown" } : undefined;
      } else {
        const shared = sharedSkillFile(uri);
        result = shared ? { text: shared.text, mimeType: mimeTypeOf(shared.file) } : undefined;
      }
      // One line per file served, so Workers Logs (or `wrangler tail`) shows
      // which company's client actually loaded which skill. The URI and IDs
      // only: never the file's text, which can hold the company's playbook.
      if (result) console.log({ event: "skill.read", orgId: tenant.orgId, requestId: tenant.requestId, uri });
      return result;
    },
  };

  new SkillsExtension({ source, cacheHint: SKILLS_CACHE }).attach(server);
}
