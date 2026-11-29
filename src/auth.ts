import { createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// Accounts without ever showing a password to the model.
//
//   - A password is hashed here (scrypt, per-user salt) by the app's frontend-server
//     code, in the gateway, before anything is queued. The request the agent gets has
//     the password field redacted; the hash travels beside the job as a *sealed value*
//     that the agent can place into one named column without being able to read it.
//   - Logging in needs no judgement and no write: the frontend server checks the hash
//     and answers with a signed session cookie (HMAC, stateless).
//   - On later requests the gateway verifies the cookie and tells the agent who is
//     asking (`request.user`), so the agent never handles credentials at all.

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
    return body;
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
    if (!s.columns.includes(`${table}.${col}`)) throw new Error(`sealed value "${m[1]}" may only be written to ${s.columns.join(", ")}`);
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
    if (!s.query) throw new Error(`sealed value "${m[1]}" cannot be used in a query`);
    return s.value as T;
  });
}
