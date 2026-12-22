import { describe, expect, it } from "vitest";
import wranglerConfig from "../wrangler.jsonc?raw";
import { EVENTS_DLQ, EVENTS_QUEUE } from "../src/events/queue";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "../src/imports/queue";

// Step 18: dev (the top level of wrangler.jsonc), staging and production are
// separate environments. Bindings aren't inherited by a Wrangler environment,
// so each block lists all of them again, and a copy-and-paste slip there would
// quietly point staging at production's database, queue or Workflow. These
// tests read the config itself and fail on any such slip. No database needed.

/** Strips // and /* comments and trailing commas, leaving strings (and the // in URLs) alone. */
function parseJsonc(text: string): unknown {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      out += text.slice(start, i + 1);
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i + 2) + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

type Consumer = { queue: string; dead_letter_queue?: string } & Record<string, unknown>;
type Environment = {
  name: string;
  vars: { PUBLIC_URL: string; RESOURCE_PREFIX: string; EMBEDDINGS: string } & Record<string, string>;
  ai?: { binding: string };
  hyperdrive: Array<{ binding: string; id: string }>;
  kv_namespaces: Array<{ binding: string; id: string }>;
  d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir: string }>;
  durable_objects: { bindings: Array<{ name: string; class_name: string }> };
  exports: Record<string, unknown>;
  queues: { producers: Array<{ binding: string; queue: string }>; consumers: Consumer[] };
  ratelimits: Array<{ name: string; namespace_id: string; simple: unknown }>;
  triggers: { crons: string[] };
  workflows: Array<{ name: string; binding: string; class_name: string }>;
};

const config = parseJsonc(wranglerConfig) as Environment & { env: { staging: Environment; production: Environment } };
type Name = "dev" | "staging" | "production";
const environments: Record<Name, Environment> = { dev: config, staging: config.env.staging, production: config.env.production };
const names: Name[] = ["dev", "staging", "production"];
const deployed = ["staging", "production"] as const;

/** Everything in an environment that must belong to it alone. */
function ownResources(e: Environment): string[] {
  return [
    `worker:${e.name}`,
    `url:${e.vars.PUBLIC_URL}`,
    `prefix:${e.vars.RESOURCE_PREFIX}`,
    ...e.hyperdrive.map((h) => `hyperdrive:${h.id}`),
    ...e.kv_namespaces.map((k) => `kv:${k.id}`),
    ...e.d1_databases.flatMap((d) => [`d1:${d.database_name}`, `d1:${d.database_id}`]),
    ...queueNames(e).map((q) => `queue:${q}`),
    ...e.workflows.map((w) => `workflow:${w.name}`),
    ...e.ratelimits.map((r) => `ratelimit:${r.namespace_id}`),
  ];
}

function queueNames(e: Environment): string[] {
  const all = [
    ...e.queues.producers.map((p) => p.queue),
    ...e.queues.consumers.flatMap((c) => [c.queue, c.dead_letter_queue ?? c.queue]),
  ];
  return [...new Set(all)].sort();
}

/** The binding names an environment has, kind by kind, so a missing one shows up. */
function bindingNames(e: Environment) {
  return {
    vars: Object.keys(e.vars).sort(),
    ai: e.ai?.binding,
    hyperdrive: e.hyperdrive.map((h) => h.binding).sort(),
    kv: e.kv_namespaces.map((k) => k.binding).sort(),
    d1: e.d1_databases.map((d) => `${d.binding}:${d.migrations_dir}`).sort(),
    durableObjects: e.durable_objects.bindings.map((b) => `${b.name}:${b.class_name}`).sort(),
    exports: e.exports,
    producers: e.queues.producers.map((p) => p.binding).sort(),
    ratelimits: e.ratelimits.map((r) => `${r.name}:${JSON.stringify(r.simple)}`).sort(),
    crons: e.triggers.crons,
    workflows: e.workflows.map((w) => `${w.binding}:${w.class_name}`).sort(),
  };
}

describe("the three environments in wrangler.jsonc", () => {
  it("are dev, staging and production, with the Worker names the step uses", () => {
    // Exactly these two named environments, so none is left out of the checks below.
    expect(Object.keys(config.env)).toEqual(["staging", "production"]);
    expect(environments.production.name).toBe("learn-mcp-step-18");
    expect(environments.staging.name).toBe("learn-mcp-step-18-staging");
    expect(environments.dev.vars.PUBLIC_URL).toBe("http://localhost:8787");
  });

  it("each have every binding, var, Durable Object, queue, cron and Workflow the others have", () => {
    const dev = bindingNames(environments.dev);
    for (const name of deployed) expect(bindingNames(environments[name]), name).toEqual(dev);
  });

  it("share no Worker, URL, database, Hyperdrive config, KV namespace, queue, Workflow or rate-limit counter", () => {
    const owner = new Map<string, Name>();
    for (const name of names) {
      for (const resource of ownResources(environments[name])) {
        expect(owner.get(resource), `${resource} is in both ${owner.get(resource)} and ${name}`).toBeUndefined();
        owner.set(resource, name);
      }
    }
  });

  it("name every queue and Workflow after their RESOURCE_PREFIX, which is the Worker's own name", () => {
    for (const name of names) {
      const e = environments[name];
      const prefix = e.vars.RESOURCE_PREFIX;
      expect(prefix, name).toBe(e.name);
      expect(queueNames(e), name).toEqual(
        [`${prefix}-events`, `${prefix}-events-dlq`, `${prefix}-order-imports`, `${prefix}-order-imports-dlq`].sort(),
      );
      expect(e.workflows.map((w) => w.name), name).toEqual([`${prefix}-generate-sales-report`]);
    }
  });

  it("use the same queue settings everywhere, apart from the names", () => {
    const shape = (e: Environment) =>
      e.queues.consumers.map((c) => JSON.stringify(c).replaceAll(e.vars.RESOURCE_PREFIX, "<prefix>"));
    for (const name of deployed) expect(shape(environments[name]), name).toEqual(shape(environments.dev));
  });

  it("deploy with the real embedder and on their own workers.dev address", () => {
    for (const name of deployed) {
      const e = environments[name];
      expect(e.vars.EMBEDDINGS, name).toBe("workers-ai");
      expect(e.vars.PUBLIC_URL, name).toMatch(new RegExp(`^https://${e.name}\\.[a-z0-9-]+\\.workers\\.dev$`));
    }
  });

  it("can't deploy dev by mistake: its ids are local placeholders", () => {
    const dev = environments.dev;
    const ids = [...dev.hyperdrive.map((h) => h.id), ...dev.kv_namespaces.map((k) => k.id), ...dev.d1_databases.map((d) => d.database_id)];
    for (const id of ids) expect(id).toMatch(/^dev-local-only-/);
  });

  it("match the queue names the consumer tells apart (src/imports/queue.ts, src/events/queue.ts)", () => {
    // The tests run with the top level's vars, so the code's names are dev's.
    expect([EVENTS_QUEUE, EVENTS_DLQ, ORDER_IMPORTS_QUEUE, ORDER_IMPORTS_DLQ].sort()).toEqual(queueNames(environments.dev));
  });
});
