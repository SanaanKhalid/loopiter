import { Buffer } from "node:buffer";

const MIN_DECLARED_SECRET = 4;

/** Provider keys the rejection excerpts use when the caller does not pass a secret list. */
export function harnessSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return [env.AZURE_OPENAI_API_KEY, env.OPENAI_API_KEY].filter(
    (value): value is string => typeof value === "string" && value.length >= 4,
  );
}

/** Keep earlier secrets, then add new ones. Values shorter than 4 code units are left out. */
export function appendSecrets(base: readonly string[], extra: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const secrets: string[] = [];
  for (const value of [...base, ...extra]) {
    if (typeof value !== "string" || value.length < 4 || seen.has(value)) continue;
    seen.add(value);
    secrets.push(value);
  }
  return secrets;
}

/** Harness keys plus task credentials. This is the rejection-excerpt default. */
export function rejectionSecretList(
  taskCredentials?: readonly unknown[] | null,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return appendSecrets(harnessSecretValues(env), taskCredentials ?? []);
}

/**
 * Spellings of one declared secret. Values shorter than 4 code points are left alone.
 * Includes URL encoding, lowercase percent-hex, form encoding that uses + for a
 * space, JSON escaping, and base64 (standard and URL-safe, with and without padding).
 * A single newline between characters is matched separately, not listed here.
 */
export function secretSpellings(secret: string): string[] {
  if ([...secret].length < MIN_DECLARED_SECRET) return [];
  const forms = new Set<string>([secret]);
  const encoded = encodeURIComponent(secret);
  const lower = encoded.replace(/%[0-9A-F]{2}/g, (token) => token.toLowerCase());
  if (encoded !== secret) forms.add(encoded);
  if (lower !== encoded) forms.add(lower);
  if (encoded.includes("%20")) {
    forms.add(encoded.replaceAll("%20", "+"));
    forms.add(lower.replaceAll("%20", "+"));
  }
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) forms.add(escaped);
  const doubled = JSON.stringify(escaped).slice(1, -1);
  if (doubled !== escaped && doubled !== secret) forms.add(doubled);
  const standard = Buffer.from(secret, "utf8").toString("base64");
  const url = standard.replaceAll("+", "-").replaceAll("/", "_");
  for (const value of [standard, standard.replace(/=+$/u, ""), url, url.replace(/=+$/u, "")]) {
    if ([...value].length >= MIN_DECLARED_SECRET) forms.add(value);
  }
  return [...forms];
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

/** One `\n`, `\r`, `\t`, or `\r\n` between characters. A doubled break at one position does not match. */
export function newlineTolerantSource(secret: string): string {
  return [...secret].map(escapeRegExp).join("(?:\\r\\n|\\r|\\n|\\t)?");
}

/**
 * Python's IGNORECASE matches U+0130 (İ) and U+0131 (ı) as i.
 * The unicode flag here does not, so fold both before matching.
 * Each is one code unit, so match indexes stay aligned with the original text.
 */
export function foldSecretCase(value: string): string {
  return value.replaceAll("\u0130", "i").replaceAll("\u0131", "i");
}

function redactCaseInsensitive(text: string, secrets: readonly string[]): string {
  const ordered = [...new Set(secrets)].sort(
    (left, right) => [...right].length - [...left].length,
  );
  if (ordered.length === 0) return text;
  const folded = foldSecretCase(text);
  const pattern = new RegExp(ordered.map((secret) => escapeRegExp(foldSecretCase(secret))).join("|"), "giu");
  let redacted = "";
  let cursor = 0;
  for (const match of folded.matchAll(pattern)) {
    const start = match.index;
    if (start === undefined) continue;
    redacted += text.slice(cursor, start) + "[redacted]";
    cursor = start + match[0].length;
  }
  if (cursor === 0) return text;
  return redacted + text.slice(cursor);
}

/**
 * JWT, AWS access key, and sk- shapes.
 * A letter immediately before sk- is left alone, unless a backslash precedes
 * that letter or the letter ends a \\u escape written as text. A hyphenated
 * word stays unchanged. An access key followed by a digit is still removed.
 */
export function redactShapedSecrets(text: string): string {
  return text
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/(?<![A-Z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Z])/g, "[redacted]")
    .replace(
      /(?<!(?<!\\)[A-Za-z])sk-[A-Za-z0-9._~+/-]{8,}|(?<=\\u[0-9a-fA-F]{4})sk-[A-Za-z0-9._~+/-]{8,}/g,
      "[redacted]",
    );
}

/**
 * Declared secrets, their spellings, one newline between characters, case changes,
 * and shaped tokens. Pattern redaction still runs when `secrets` is empty.
 */
export function redactKnownSecrets(text: string, secrets: readonly string[]): string {
  const eligible = secrets.filter((secret) => [...secret].length >= MIN_DECLARED_SECRET);
  const forms = [...new Set(eligible.flatMap(secretSpellings))].sort(
    (left, right) => [...right].length - [...left].length,
  );
  let redacted = text;
  for (const form of forms) redacted = redacted.split(form).join("[redacted]");
  for (const secret of eligible) {
    redacted = redacted.replace(new RegExp(newlineTolerantSource(secret), "g"), "[redacted]");
  }
  return redactShapedSecrets(redactCaseInsensitive(redacted, eligible));
}

const REDACTION_MARKERS = ["[redacted]", "[REDACTED]"];

/** Do not leave a cut in the middle of a redaction marker, such as `Bearer [re`. */
export function trimPartialRedactionMarker(text: string): string {
  const chars = [...text];
  let end = chars.length;
  const head = () => chars.slice(0, end).join("");
  for (let guard = 0; guard < REDACTION_MARKERS.length + 1; guard += 1) {
    const current = head();
    let trim = 0;
    for (const marker of REDACTION_MARKERS) {
      const max = Math.min(marker.length - 1, current.length);
      for (let len = max; len >= 1; len -= 1) {
        if (!current.endsWith(marker.slice(0, len))) continue;
        trim = Math.max(trim, len);
        break;
      }
    }
    if (trim === 0) break;
    end -= trim;
  }
  return chars.slice(0, Math.max(0, end)).join("");
}
