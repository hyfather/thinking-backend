import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// Accounts without ever showing a password to the model, and without any code deciding a
// request in its place.
//
//   - The gateway takes the password out of a request before it is queued, logged or put in a
//     prompt: the body the agent reads says "[redacted]", and the password travels beside the
//     job as a *sealed value*, encrypted at rest, that the agent can use but never read.
//   - Signing up: on a route that may write the accounts table's password column, the worker
//     hashes it (scrypt, per-user salt) and the agent stores the hash by its placeholder.
//   - Logging in is the agent's call like any other request. It asks the platform whether the
//     sealed password is that account's (check_password: yes or no), weighs the rest of what
//     it knows about the visitor, and starts the session itself (start_session). The platform
//     only starts one for the account this run proved a password for, or just created.
//   - On later requests the gateway verifies the cookie and tells the agent who is
//     asking (`request.user`).

const N = 16384, R = 8, P = 1, KEYLEN = 32;

const derive = (password: string, salt: Buffer, n = N, r = R, p = P): Promise<Buffer> =>
  new Promise((resolve, reject) => scrypt(password.normalize("NFKC"), salt, KEYLEN, { N: n, r, p }, (e, k) => (e ? reject(e) : resolve(k))));

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64")}$${(await derive(password, salt)).toString("base64")}`;
}

// A hash of nothing in particular, verified when the user doesn't exist, so a wrong
// username takes as long as a wrong password.
const DUMMY = hashPassword(randomBytes(12).toString("hex"));

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const real = typeof stored === "string" && stored.startsWith("scrypt$");
  const [, n, r, p, salt, hash] = (real ? stored! : await DUMMY).split("$");
  try {
    const want = Buffer.from(hash, "base64");
    const got = await derive(password, Buffer.from(salt, "base64"), Number(n), Number(r), Number(p));
    return timingSafeEqual(got, want) && real;
  } catch {
    return false;
  }
}

export interface SessionUser {
  id: string;
  username: string;
}

const COOKIE = "ia_session";
const MAX_AGE_S = 30 * 86_400;
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const mac = (secret: string, payload: string) => createHmac("sha256", secret).update(payload).digest("base64url");

export function sessionCookie(user: SessionUser, secret: string, secure: boolean): string {
  const payload = b64(JSON.stringify({ i: user.id, u: user.username, e: Math.floor(Date.now() / 1000) + MAX_AGE_S }));
  return `${COOKIE}=${payload}.${mac(secret, payload)}; Max-Age=${MAX_AGE_S}; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export const clearSessionCookie = (): string => `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;

export function readSession(cookieHeader: string | undefined, secret: string): SessionUser | null {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]+)\\.([A-Za-z0-9_-]+)`).exec(cookieHeader ?? "");
  if (!m) return null;
  const want = Buffer.from(mac(secret, m[1]));
  const got = Buffer.from(m[2]);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const v = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8")) as { i?: unknown; u?: unknown; e?: unknown };
    if (typeof v.i !== "string" || typeof v.u !== "string" || typeof v.e !== "number" || v.e < Date.now() / 1000) return null;
    return { id: v.i, username: v.u };
  } catch {
    return null;
  }
}

// The key sessions are signed with: IA_SESSION_SECRET, or one derived from the client salt.
// The gateway (which verifies and issues cookies) and the worker (which opens sealed
// passwords) work it out the same way.
export const sessionSecretOf = (cfg: { sessionSecret: string; clientSalt: string }): string =>
  cfg.sessionSecret || createHash("sha256").update(`session|${cfg.clientSalt}`).digest("hex");

// ---- keeping secrets out of logs and prompts ----

const SECRET_KEY = /pass(word|wd|phrase)?$|secret|token|^pin$/i;
export const REDACTED = "[redacted]";

// The request body as it may be logged, queued and shown to the model: values of
// password-like fields replaced. Non-JSON bodies are returned unchanged.
export function redactBody(body: string | null): string | null {
  if (!body || !/pass|secret|token|pin/i.test(body)) return body;
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    // Not JSON (a form post, a body cut short): the values that follow a password-like name
    // are replaced where they stand, so a password sent the wrong way isn't kept either.
    return body
      .replace(/((?:^|[&;\s])(?:[\w.\[\]-]*(?:pass(?:word|wd|phrase)?|secret|token)|pin)=)[^&;\s]*/gi, `$1${REDACTED}`)
      .replace(/("(?:[\w.-]*(?:pass(?:word|wd|phrase)?|secret|token)|pin)"\s*:\s*)"(?:[^"\\]|\\.)*"?/gi, `$1"${REDACTED}"`);
  }
  let changed = false;
  const walk = (x: unknown, depth: number): unknown => {
    if (depth > 6 || x === null || typeof x !== "object") return x;
    if (Array.isArray(x)) return x.map((y) => walk(y, depth + 1));
    return Object.fromEntries(
      Object.entries(x as Record<string, unknown>).map(([k, val]) => {
        if (SECRET_KEY.test(k) && val !== null && val !== undefined) {
          changed = true;
          return [k, REDACTED];
        }
        return [k, walk(val, depth + 1)];
      }),
    );
  };
  const out = walk(v, 0);
  return changed ? JSON.stringify(out) : body;
}

// ---- sealed values ----
// A value the agent may store but not read. In a tool call it writes the placeholder
// as the whole value; the tool swaps in the real one, only where that value is allowed.

export interface Sealed {
  value: string;
  columns: string[]; // "table.column" it may be written to with db_insert / db_update
  query?: boolean; // may also be used as a db_query / db_get parameter (never for secrets)
  // "table.column" hidden columns whose rows db_match_sealed may find by this value: which
  // accounts came from this visitor's address, without the agent ever seeing an address.
  match?: string[];
  // A password as the visitor sent it, encrypted (sealSecret): never written anywhere and never
  // a parameter. Only check_password reads it, and the worker, to hash it for a new account.
  secret?: boolean;
  length?: number; // of a secret, in characters: all the agent is told about it
}
export type SealedMap = Record<string, Sealed>;

export const sealedToken = (name: string) => `{{sealed:${name}}}`;
const TOKEN = /^\{\{sealed:([a-z0-9_]{1,40})\}\}$/;
const ANY_TOKEN = /\{\{sealed:[a-z0-9_]{1,40}\}\}/;

export function unsealRow(sealed: SealedMap | undefined, table: string, row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [col, v] of Object.entries(row)) {
    const m = typeof v === "string" ? TOKEN.exec(v) : null;
    if (!m) {
      if (typeof v === "string" && ANY_TOKEN.test(v)) throw new Error(`a sealed value must be the whole value of a column ("${col}")`);
      out[col] = v;
      continue;
    }
    const s = sealed?.[m[1]];
    if (!s) throw new Error(`no sealed value named "${m[1]}" came with this request`);
    if (s.secret || !s.columns.includes(`${table}.${col}`)) throw new Error(s.columns.length && !s.secret ? `sealed value "${m[1]}" may only be written to ${s.columns.join(", ")}` : `sealed value "${m[1]}" can't be stored anywhere`);
    out[col] = s.value;
  }
  return out;
}

export function unsealParams<T>(sealed: SealedMap | undefined, params: T[]): T[] {
  return params.map((v) => {
    const m = typeof v === "string" ? TOKEN.exec(v) : null;
    if (!m) return v;
    const s = sealed?.[m[1]];
    if (!s) throw new Error(`no sealed value named "${m[1]}" came with this request`);
    if (!s.query || s.secret) throw new Error(`sealed value "${m[1]}" cannot be used in a query`);
    return s.value as T;
  });
}

// ---- sealed secrets ----
// A password waits in the queue between the gateway and the worker. It waits encrypted
// (AES-256-GCM, a key derived from the session secret), and the job row lets go of it when the
// job is done (src/queue.ts).

const PASSWORD_KEY = /^pass(word|wd|phrase)?$/i;
const sealKey = (secret: string) => createHash("sha256").update(`sealed|${secret}`).digest();

export function sealSecret(plain: string, secret: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", sealKey(secret), iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `gcm$${iv.toString("base64")}$${c.getAuthTag().toString("base64")}$${ct.toString("base64")}`;
}

export function openSecret(sealed: string, secret: string): string | null {
  const [kind, iv, tag, ct] = sealed.split("$");
  if (kind !== "gcm" || !iv || !tag || ct === undefined) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", sealKey(secret), Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}

// The password a JSON body carries at its top level, if it has one: what gets sealed.
export function passwordIn(body: string | null): string | null {
  if (!body || !/pass/i.test(body)) return null;
  try {
    const v = JSON.parse(body) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (PASSWORD_KEY.test(k) && typeof val === "string") return val;
  } catch {
    /* not JSON: nothing to seal */
  }
  return null;
}
