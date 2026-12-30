import type { Config } from "../config.ts";
import type { Tool } from "../tools/types.ts";

/**
 * Outgoing scan: a deterministic check for card numbers, Social Security numbers and credentials in
 * anything about to leave this machine. It runs in the gateway, after policy, and turns a hit into an
 * approval that "approve all" cannot answer. No model is involved, so a prompt cannot talk it round.
 *
 * It recognises plain and URL-encoded text. It does not see through base64, encryption, images or a
 * secret split across several calls: it is a safety net, not a guarantee.
 */
export type FindingKind = "card" | "ssn" | "credential";
export type Finding = { kind: FindingKind; label: string };
export type ScanOptions = {
  /** Exact values that must never leave quietly (this install's own keys). */
  known?: string[];
  /** Ignore key-shaped values in HTTP auth headers, where a credential is supposed to be. */
  allowAuthHeaders?: boolean;
};
type Hit = Finding & { start: number; end: number };

const CREDENTIALS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|rk)[-_](?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g, // OpenAI, Anthropic, OpenRouter, Stripe
  /\bwhsec_[A-Za-z0-9+/=]{20,}/g,
  /\bsb_secret_[A-Za-z0-9_-]{16,}/g, // Supabase
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[A-Za-z0-9_-]{35}/g,
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, // Telegram bot token
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}/g, // JWT
];

const CARD_BRANDS = [
  /^4(?:\d{12}|\d{15}|\d{18})$/, // Visa
  /^(?:5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d\d|7[01]\d|720)\d{12})$/, // Mastercard
  /^3[47]\d{13}$/, // American Express
  /^6(?:011\d{12}|5\d{14}|4[4-9]\d{13})$/, // Discover
  /^35(?:2[89]|[3-8]\d)\d{12}$/, // JCB
  /^3(?:0[0-5]|[68]\d)\d{11}$/, // Diners Club
];
const CARD_LENGTHS = [19, 16, 15, 14, 13].map((n) => new RegExp(`(?:\\d[ -]?){${n - 1}}\\d(?![A-Za-z0-9])`, "y"));

const SSN = /(?<![\w-])(?!000|666|9\d\d)\d{3}([- ])(?!00)\d{2}\1(?!0000)\d{4}(?![\w-])/g;
const SSN_LABELLED = /(?:\bssn\b|social security)[^\d\n]{0,20}((?!000|666|9\d\d)\d{3}(?!00)\d{2}(?!0000)\d{4})(?!\d)/gi;
const SSN_KEY = /(?:^|_)ssn(?:$|_)|social_?security/i;

const AUTH_HEADER = /^(?:authorization|proxy-authorization|cookie|apikey|(?:x-)?[a-z-]*(?:api-key|auth-token|access-token))$/i;
const SECRET_NAME = /(?:_|^)(?:API_KEY|ACCESS_KEY|SECRET_KEY|TOKEN|SECRET|PASSWORD)$/i;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}

function cardHits(s: string): Hit[] {
  const hits: Hit[] = [];
  for (const m of s.matchAll(/(?<![A-Za-z0-9])(?<!\d\.)[2-6]/g)) {
    if (hits.length && m.index < hits[hits.length - 1].end) continue;
    for (const re of CARD_LENGTHS) {
      re.lastIndex = m.index;
      const text = re.exec(s)?.[0];
      if (!text) continue;
      const digits = text.replace(/\D/g, "");
      if (!CARD_BRANDS.some((b) => b.test(digits)) || !luhn(digits)) continue;
      hits.push({ kind: "card", label: `card number ending ${digits.slice(-4)}`, start: m.index, end: m.index + text.length });
      break;
    }
  }
  return hits;
}

function findIn(s: string, known: string[]): Hit[] {
  const hits: Hit[] = [];
  for (const value of known) {
    for (let i = s.indexOf(value); i >= 0; i = s.indexOf(value, i + value.length)) {
      hits.push({ kind: "credential", label: "one of this server's own keys", start: i, end: i + value.length });
    }
  }
  for (const re of CREDENTIALS) {
    for (const m of s.matchAll(re)) {
      const label = m[0].startsWith("-----") ? "private key" : `key or token starting ${m[0].slice(0, 4)}…`;
      hits.push({ kind: "credential", label, start: m.index, end: m.index + m[0].length });
    }
  }
  const ssn = (digits: string, start: number, length: number) =>
    hits.push({ kind: "ssn", label: `Social Security number ending ${digits.slice(-4)}`, start, end: start + length });
  for (const m of s.matchAll(SSN)) ssn(m[0], m.index, m[0].length);
  for (const m of s.matchAll(SSN_LABELLED)) ssn(m[1], m.index + m[0].length - m[1].length, m[1].length);
  hits.push(...cardHits(s));
  // Earliest first, longest first, no overlaps.
  hits.sort((a, b) => a.start - b.start || b.end - a.end);
  return hits.filter((h, i) => !hits.slice(0, i).some((p) => p.end > h.start));
}

function decoded(s: string): string {
  if (!/%[0-9a-f]{2}/i.test(s)) return s;
  // Runs are decoded separately so one stray "%" cannot hide the rest.
  return s.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

function scanString(s: string, known: string[], key: string): { hits: Finding[]; masked: string } {
  if (SSN_KEY.test(key) && /^\d{9}$/.test(s.trim())) {
    const f: Finding = { kind: "ssn", label: `Social Security number ending ${s.trim().slice(-4)}` };
    return { hits: [f], masked: `[${f.label}]` };
  }
  const hits = findIn(s, known);
  let masked = "";
  let at = 0;
  for (const h of hits) {
    masked += `${s.slice(at, h.start)}[${h.label}]`;
    at = h.end;
  }
  masked += s.slice(at);
  // Anything only visible once URL-decoded has no clean position in the original: hide the whole value.
  const plain = decoded(masked);
  const hidden = plain === masked ? [] : findIn(plain, known);
  return hidden.length ? { hits: [...hits, ...hidden], masked: `[hidden: ${hidden.map((h) => h.label).join(", ")}]` } : { hits, masked };
}

/** Find sensitive data anywhere in `value`, and return a copy safe to show, store or log. */
export function scan<T>(value: T, opts: ScanOptions = {}): { findings: Finding[]; masked: T } {
  const known = opts.known ?? [];
  const found = new Map<string, Finding>();
  const walk = (v: unknown, key: string, inHeaders: boolean): unknown => {
    if (typeof v === "string" || typeof v === "number" || typeof v === "bigint") {
      const r = scanString(String(v), known, key);
      if (!r.hits.length) return v;
      // The masked copy always hides the value; only the *finding* is waived for auth headers.
      const auth = opts.allowAuthHeaders && inHeaders && AUTH_HEADER.test(key);
      for (const h of r.hits) {
        if (auth && h.kind === "credential" && !known.some((k) => String(v).includes(k))) continue;
        found.set(h.label, { kind: h.kind, label: h.label });
      }
      return r.masked;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key, inHeaders));
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [scanString(k, known, "").masked, (walk(k, "", false), walk(x, k, key === "headers"))]),
      );
    }
    return v;
  };
  const masked = walk(value, "", false) as T;
  return { findings: [...found.values()], masked };
}

/** This install's own secrets: key-like environment variables, including those given to MCP servers. */
export function knownSecrets(cfg: Pick<Config, "mcpServers">): string[] {
  const envs = [process.env, ...Object.values(cfg.mcpServers).map((s) => s.env ?? {})];
  const out = new Set<string>();
  for (const env of envs) {
    for (const [k, v] of Object.entries(env)) if (v && v.length >= 12 && SECRET_NAME.test(k)) out.add(v);
  }
  return [...out];
}

const OUTGOING_TOOLS = new Set([
  "web_fetch", "web_search", "http_request", "terminal",
  "browser_navigate", "browser_type", "desktop_type",
]);

/**
 * Can this call carry its arguments off the machine? Read-only calls count: a GET request or an MCP
 * search sends its arguments to somebody else's server just as a POST does.
 */
export function isOutgoing(tool: Tool, effect: string): boolean {
  return effect === "external" || tool.toolset.startsWith("mcp:") || OUTGOING_TOOLS.has(tool.name);
}
