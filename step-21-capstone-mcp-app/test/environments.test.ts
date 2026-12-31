import { describe, expect, it } from "vitest";
import wranglerConfig from "../wrangler.jsonc?raw";

// Dev (the top level of wrangler.jsonc), staging and production are separate
// environments. Bindings aren't inherited by a Wrangler environment,
// so each block lists all of them again, and a copy-and-paste slip there would
// quietly point dev at production's database. These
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

type Environment = {
  name: string;
  vars: { PUBLIC_URL: string } & Record<string, string>;
  hyperdrive: Array<{ binding: string; id: string }>;
  d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir: string }>;
  durable_objects: { bindings: Array<{ name: string; class_name: string }> };
  exports: Record<string, unknown>;
  ratelimits: Array<{ name: string; namespace_id: string; simple: unknown }>;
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
    ...e.hyperdrive.map((h) => `hyperdrive:${h.id}`),
    ...e.d1_databases.flatMap((d) => [`d1:${d.database_name}`, `d1:${d.database_id}`]),
    ...e.ratelimits.map((r) => `ratelimit:${r.namespace_id}`),
  ];
}

/** The binding names an environment has, kind by kind, so a missing one shows up. */
function bindingNames(e: Environment) {
  return {
    vars: Object.keys(e.vars).sort(),
    hyperdrive: e.hyperdrive.map((h) => h.binding).sort(),
    d1: e.d1_databases.map((d) => `${d.binding}:${d.migrations_dir}`).sort(),
    durableObjects: e.durable_objects.bindings.map((b) => `${b.name}:${b.class_name}`).sort(),
    exports: e.exports,
    ratelimits: e.ratelimits.map((r) => `${r.name}:${JSON.stringify(r.simple)}`).sort(),
  };
}

describe("the environments in wrangler.jsonc", () => {
  it("are dev, staging and production, with the Worker names the step uses", () => {
    // Exactly this one named environment, so none is left out of the checks below.
    expect(Object.keys(config.env)).toEqual(["staging", "production"]);
    expect(environments.staging.name).toBe("learn-mcp-step-21-staging");
    expect(environments.production.name).toBe("learn-mcp-step-21");
    expect(environments.dev.vars.PUBLIC_URL).toBe("http://localhost:8787");
  });

  it("each have every binding, var and Durable Object the others have", () => {
    const dev = bindingNames(environments.dev);
    for (const name of deployed) expect(bindingNames(environments[name]), name).toEqual(dev);
  });

  it("share no Worker, URL, database, Hyperdrive config or rate-limit counter", () => {
    const owner = new Map<string, Name>();
    for (const name of names) {
      for (const resource of ownResources(environments[name])) {
        expect(owner.get(resource), `${resource} is in both ${owner.get(resource)} and ${name}`).toBeUndefined();
        owner.set(resource, name);
      }
    }
  });

  it("deploy on their own workers.dev address", () => {
    for (const name of deployed) {
      const e = environments[name];
      expect(e.vars.PUBLIC_URL, name).toMatch(new RegExp(`^https://${e.name}\\.[a-z0-9-]+\\.workers\\.dev$`));
    }
  });

  it("can't deploy dev by mistake: its ids are local placeholders", () => {
    const dev = environments.dev;
    const ids = [...dev.hyperdrive.map((h) => h.id), ...dev.d1_databases.map((d) => d.database_id)];
    for (const id of ids) expect(id).toMatch(/^dev-local-only-/);
  });
});
