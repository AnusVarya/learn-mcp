import { resolve4, resolve6 } from "node:dns/promises";

// Where a webhook may go. A client names the URL, and our Worker then sends
// requests to it, so without checks anyone with an account could aim the Worker at an
// address only it can reach (server-side request forgery).
//
// Three checks of our own, each time we're about to send, not only when the
// subscription is made:
//   1. the URL itself: https, a real host name, no port, login or IP address;
//   2. the host is on our own list, EVENT_CALLBACK_HOSTS in wrangler.jsonc;
//   3. the host's addresses, looked up now, are all public ones.
// And webhook.ts never follows a redirect, which would skip all three.
//
// What this can't do: the spec wants the request sent to the very address that
// was checked, and fetch() in a Worker can't be told which address to use. DNS
// could change in between. That's why the list of hosts matters most: only a
// host we chose can try it. The global_fetch_strictly_public flag
// (wrangler.jsonc) is one more guard behind these, not a replacement.

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/** The hosts an operator has approved, exactly as written: no wildcards. */
export function allowedHosts(setting: string): ReadonlySet<string> {
  return new Set(
    setting
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter((host) => host !== ""),
  );
}

/** Endings that only ever mean a private network or this machine. */
const LOCAL_NAME = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|private|home\.arpa)$/;

/** Checks 1 and 2. */
export function checkCallbackUrl(value: string, hosts: ReadonlySet<string>): UrlCheck {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "The callback URL isn't a valid URL." };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "The callback URL must start with https://." };
  if (url.username !== "" || url.password !== "") return { ok: false, reason: "The callback URL can't contain a user name or password." };
  if (url.port !== "") return { ok: false, reason: "The callback URL can't name a port." };
  if (url.hash !== "") return { ok: false, reason: "The callback URL can't have a # part." };
  // URL has already turned every way of writing an IPv4 address (2130706433,
  // 0x7f.1, 127.1) into four numbers, and puts IPv6 in brackets.
  const host = url.hostname;
  if (host.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return { ok: false, reason: "The callback URL must use a host name, not an IP address." };
  }
  if (!host.includes(".") || host.endsWith(".") || LOCAL_NAME.test(host)) {
    return { ok: false, reason: "The callback URL must be on a public host." };
  }
  if (!hosts.has(host)) return { ok: false, reason: "This server doesn't send events to that host." };
  return { ok: true, url };
}

/** IPv4 ranges that aren't public (IANA's special-purpose registry), as [first address, prefix length]. */
const PRIVATE_V4: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, including cloud metadata at 169.254.169.254
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/** An IPv4 address as one number, or null if it isn't one. */
function v4Number(address: string): number | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address)?.slice(1).map(Number);
  if (!parts || parts.some((part) => part > 255)) return null;
  return parts.reduce((n, part) => n * 256 + part, 0);
}

/** Whether an address is on the public internet. Anything it can't read counts as not. */
export function isPublicAddress(address: string): boolean {
  const v4 = v4Number(address);
  if (v4 !== null) {
    return !PRIVATE_V4.some(([first, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(v4 / size) === Math.floor(v4Number(first)! / size);
    });
  }
  // IPv6: public addresses are all in 2000::/3. That alone leaves out loopback
  // (::1), private (fc00::/7), link-local (fe80::/10) and IPv4 in disguise
  // (::ffff:10.0.0.1). Within it, refuse the ranges that wrap another address
  // or are only for documentation.
  if (!/^[0-9a-f:]+$/i.test(address) || !address.includes(":")) return false;
  const [first = 0, second = 0] = address.split(":").map((group) => Number.parseInt(group || "0", 16));
  if (first < 0x2000 || first > 0x3fff) return false;
  if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false; // Teredo and others; documentation
  if (first === 0x2002) return false; // 6to4
  return !(first === 0x3fff && second < 0x1000); // documentation
}

export type Resolver = (host: string) => Promise<string[]>;

/** Every address the host has now. A host often has only one of the two kinds. */
const resolveHost: Resolver = async (host) => {
  const answers = await Promise.allSettled([resolve4(host), resolve6(host)]);
  return answers.flatMap((answer) => (answer.status === "fulfilled" ? answer.value : []));
};

/**
 * Check 3. "unknown" means no address was found: a wrong name, or DNS failing
 * for a moment, so it's worth trying again. One private address among several
 * is enough to refuse, because we can't choose which one is used.
 */
export async function hostAddresses(host: string, resolve: Resolver = resolveHost): Promise<"public" | "private" | "unknown"> {
  const addresses = await resolve(host);
  if (addresses.length === 0) return "unknown";
  return addresses.every(isPublicAddress) ? "public" : "private";
}
