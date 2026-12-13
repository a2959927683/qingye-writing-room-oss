import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import type { Context, Hono, Next } from "hono";
import { getRootDb } from "../db.js";
import { AppError } from "../errors.js";
import { checkWriteOrigin, clientIpKey, isSecureRequest, readJsonBody, requestLimit } from "../http-policy.js";
import { ROOT_TENANT, runWithTenant } from "../tenant.js";

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "member";
  createdAt: string;
}

export interface RegistrationPolicy {
  registrationOpen: boolean;
  inviteRequired: boolean;
}

const SESSION_COOKIE = "qingye_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 15;
const REGISTER_WINDOW_MS = 60 * 60 * 1000;
const REGISTER_MAX_ATTEMPTS = 12;
const MAX_RATE_KEYS = 2000;
const authRateBuckets = new Map<string, number[]>();

let authSchemaDb: ReturnType<typeof getRootDb> | null = null;

export function isAuthEnabled(): boolean {
  if (process.env.WRITE_AUTH_ENABLED === "1") return true;
  if (process.env.WRITE_AUTH_ENABLED === "0") return false;
  return true;
}

function isRateLimitEnabled(): boolean {
  if (process.env.WRITE_AUTH_RATE_LIMIT === "1") return true;
  if (process.env.WRITE_AUTH_RATE_LIMIT === "0") return false;
  return true;
}

function configuredInviteCode(): string {
  return (process.env.WRITE_INVITE_CODE ?? "").trim();
}

export function getRegistrationPolicy(hasAnyUser: boolean): RegistrationPolicy {

  if (!hasAnyUser) {
    return { registrationOpen: true, inviteRequired: configuredInviteCode().length > 0 };
  }
  const allowRaw = (process.env.WRITE_ALLOW_REGISTRATION ?? "").trim().toLowerCase();
  if (allowRaw === "0" || allowRaw === "false" || allowRaw === "off") {
    return { registrationOpen: false, inviteRequired: false };
  }
  const inviteCode = configuredInviteCode();
  if (inviteCode.length > 0) {
    return { registrationOpen: true, inviteRequired: true };
  }
  if (allowRaw === "1" || allowRaw === "true" || allowRaw === "on") {
    return { registrationOpen: true, inviteRequired: false };
  }

  const isProd = process.env.NODE_ENV === "production";
  return { registrationOpen: !isProd, inviteRequired: false };
}

function matchesInviteCode(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function pruneRateBuckets(now: number): void {
  if (authRateBuckets.size < MAX_RATE_KEYS) return;
  const maxWindow = Math.max(LOGIN_WINDOW_MS, REGISTER_WINDOW_MS);
  for (const [key, stamps] of authRateBuckets.entries()) {
    const kept = stamps.filter((t) => now - t < maxWindow);
    if (kept.length === 0) authRateBuckets.delete(key);
    else authRateBuckets.set(key, kept);
  }
  if (authRateBuckets.size >= MAX_RATE_KEYS) {

    const oldest = authRateBuckets.keys().next().value;
    if (oldest) authRateBuckets.delete(oldest);
  }
}

function checkRateLimit(bucketKey: string, windowMs: number, limit: number, message: string): void {
  if (!isRateLimitEnabled()) return;
  const now = Date.now();
  const stamps = (authRateBuckets.get(bucketKey) ?? []).filter((t) => now - t < windowMs);
  if (stamps.length + (pendingLogins.get(bucketKey) ?? 0) >= limit) {
    throw new AppError("too_many_requests", message, 429);
  }
}

function recordRateHit(bucketKey: string, windowMs: number): void {
  if (!isRateLimitEnabled()) return;
  const now = Date.now();
  pruneRateBuckets(now);
  const stamps = (authRateBuckets.get(bucketKey) ?? []).filter((t) => now - t < windowMs);
  stamps.push(now);
  authRateBuckets.set(bucketKey, stamps);
}

function clearRateBucket(bucketKey: string): void {
  authRateBuckets.delete(bucketKey);
}

export function ensureAuthTables(): void {
  const db = getRootDb();
  if (authSchemaDb === db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS user_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
  `);
  authSchemaDb = db;
}

function primaryAdminUserId(): string | null {
  ensureAuthTables();
  const row = getRootDb()
    .prepare("SELECT id FROM users WHERE role = 'admin' ORDER BY created_at ASC, id ASC LIMIT 1")
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

export function resolveTenantForUser(user: AuthUser): string {
  if (user.role === "admin") {
    const primary = primaryAdminUserId();
    if (!primary || primary === user.id) {
      return ROOT_TENANT;
    }
  }
  return user.id;
}

const pendingLogins = new Map<string, number>();
let outstandingHashes = 0;

async function hashPassword(password: string, salt: string): Promise<Buffer> {
  if (outstandingHashes >= 8) throw new AppError("too_many_requests", "登录请求较多，请稍后再试", 429);
  outstandingHashes++;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 64, (error, result) => error ? reject(error) : resolve(result));
    });
  } finally {
    outstandingHashes--;
  }
}

async function verifyPassword(
  password: string,
  row: { password_salt: string; password_hash: string } | undefined,
  keys: string[],
): Promise<boolean> {
  for (const key of keys) pendingLogins.set(key, (pendingLogins.get(key) ?? 0) + 1);
  try {
    const actual = await hashPassword(password, row?.password_salt ?? "0".repeat(32));
    const expected = Buffer.from(row?.password_hash ?? "0".repeat(128), "hex");
    return actual.length === expected.length && timingSafeEqual(actual, expected) && row !== undefined;
  } finally {
    for (const key of keys) {
      const pending = (pendingLogins.get(key) ?? 1) - 1;
      if (pending > 0) pendingLogins.set(key, pending);
      else pendingLogins.delete(key);
    }
  }
}

function checkRegistration(hasAnyUser: boolean, inviteCode: string) {
  const policy = getRegistrationPolicy(hasAnyUser);
  if (!policy.registrationOpen) {
    throw new AppError("registration_disabled", "当前已关闭自助注册，请联系站点管理员", 403);
  }
  if (policy.inviteRequired && (!inviteCode || !matchesInviteCode(inviteCode, configuredInviteCode()))) {
    throw new AppError("invalid_invite_code", "邀请码无效或未填写，请核对后重试", 403);
  }
}

function sessionDigest(token: string) {
  return "sha256:" + createHash("sha256").update(token).digest("hex");
}

function parseCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractSessionToken(c: Context): string | null {
  const cookieToken = parseCookie(c.req.header("cookie"), SESSION_COOKIE);
  if (cookieToken) return cookieToken;
  const authHeader = c.req.header("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  return null;
}

function setSessionCookie(c: Context, token: string): void {
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  const secureFlag = isSecureRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${maxAge}; SameSite=Lax${secureFlag}`,
  );
}

function clearSessionCookie(c: Context): void {
  const secureFlag = isSecureRequest(c) ? "; Secure" : "";
  c.header(
    "Set-Cookie",
    `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secureFlag}`,
  );
}

function getUserByToken(token: string): AuthUser | null {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  ensureAuthTables();
  const digest = sessionDigest(token);
  const db = getRootDb();
  const now = new Date().toISOString();
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.display_name, u.role, u.created_at, s.expires_at, s.token
       FROM user_sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token IN (?, ?)`,
    )
    .get(digest, token) as
    | {
        id: string;
        username: string;
        display_name: string;
        role: "admin" | "member";
        created_at: string;
        expires_at: string;
        token: string;
      }
    | undefined;
  if (!row) return null;
  if (row.expires_at <= now) {
    db.prepare("DELETE FROM user_sessions WHERE token = ?").run(row.token);
    return null;
  }

  if (row.token === token) db.prepare("UPDATE user_sessions SET token = ? WHERE token = ?").run(digest, token);
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    createdAt: row.created_at,
  };
}

function createSession(userId: string): string {
  ensureAuthTables();
  const db = getRootDb();
  const now = Date.now();
  const token = randomBytes(32).toString("hex");
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + SESSION_TTL_MS).toISOString();
  db.prepare("DELETE FROM user_sessions WHERE expires_at <= ?").run(createdAt);
  db.prepare(
    "INSERT INTO user_sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  ).run(sessionDigest(token), userId, expiresAt, createdAt);
  return token;
}

function countUsers(): number {
  ensureAuthTables();
  const row = getRootDb().prepare("SELECT COUNT(*) AS cnt FROM users").get() as { cnt: number };
  return row?.cnt ?? 0;
}

function validateCredentials(usernameRaw: unknown, passwordRaw: unknown): {
  username: string;
  password: string;
} {
  const username = typeof usernameRaw === "string" ? usernameRaw.trim() : "";
  const password = typeof passwordRaw === "string" ? passwordRaw : "";
  if (username.length < 2 || username.length > 32) {
    throw new AppError("invalid_username", "账号长度需在 2 到 32 个字符之间", 400);
  }
  if (!/^[\u4e00-\u9fa5A-Za-z0-9_.-]+$/.test(username)) {
    throw new AppError("invalid_username", "账号仅支持中文、字母、数字及 _ . -", 400);
  }
  if (password.length < 6 || password.length > 128) {
    throw new AppError("invalid_password", "密码长度需在 6 到 128 位之间", 400);
  }
  return { username, password };
}

export function registerAuthRoutes(app: Hono): void {

  app.use("/api/*", async (c: Context, next: Next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("X-Content-Type-Options", "nosniff");
    checkWriteOrigin(c);
    if (!isAuthEnabled()) {
      await runWithTenant(ROOT_TENANT, () => next());
      return;
    }
    const reqPath = c.req.path;
    if (reqPath === "/api/health" || reqPath.startsWith("/api/auth/")) {
      await next();
      return;
    }
    const token = extractSessionToken(c);
    const user = token ? getUserByToken(token) : null;
    if (!user) {
      return c.json(
        { error: { code: "unauthorized", message: "请先登录后再继续操作" } },
        401,
      );
    }
    const tenantId = resolveTenantForUser(user);
    await runWithTenant(tenantId, () => next());
  });

  app.use("/api/*", (c, next) => requestLimit(c.req.path)(c, next));

  app.get("/api/auth/me", (c) => {
    const enabled = isAuthEnabled();
    if (!enabled) {
      return c.json({
        authEnabled: false,
        user: null,
        hasAnyUser: true,
        registrationOpen: false,
        inviteRequired: false,
      });
    }
    ensureAuthTables();
    const token = extractSessionToken(c);
    const user = token ? getUserByToken(token) : null;
    const hasAnyUser = countUsers() > 0;
    const policy = getRegistrationPolicy(hasAnyUser);
    return c.json({
      authEnabled: true,
      user,
      hasAnyUser,
      registrationOpen: policy.registrationOpen,
      inviteRequired: policy.inviteRequired,
    });
  });

  app.post("/api/auth/register", async (c) => {
    ensureAuthTables();
    const ip = clientIpKey(c);
    const registerKey = `register:${ip}`;

    const body = await readJsonBody(c);
    const { username, password } = validateCredentials(body.username, body.password);
    const displayNameRaw = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const displayName = (displayNameRaw || username).slice(0, 32);
    const inviteCodeInput = typeof body.inviteCode === "string" ? body.inviteCode.trim() : "";

    checkRateLimit(registerKey, REGISTER_WINDOW_MS, REGISTER_MAX_ATTEMPTS, "注册请求过于频繁，请稍后再试");
    recordRateHit(registerKey, REGISTER_WINDOW_MS);
    checkRegistration(countUsers() > 0, inviteCodeInput);
    const db = getRootDb();
    const id = `usr_${randomBytes(8).toString("hex")}`;
    const salt = randomBytes(16).toString("hex");
    const passwordHash = (await hashPassword(password, salt)).toString("hex");
    const now = new Date().toISOString();

    let role: "admin" | "member" = "member";
    db.exec("BEGIN IMMEDIATE");
    try {
      const existingCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM users").get() as { cnt: number };
      const hasAnyUser = (existingCountRow?.cnt ?? 0) > 0;

      checkRegistration(hasAnyUser, inviteCodeInput);
      const existing = db
        .prepare("SELECT id FROM users WHERE username = ? COLLATE NOCASE")
        .get(username) as { id: string } | undefined;
      if (existing) {
        throw new AppError("username_taken", "这个账号已经被注册了，请换一个或直接登录", 409);
      }

      role = hasAnyUser ? "member" : "admin";
      db.prepare(
        `INSERT INTO users (id, username, display_name, password_hash, password_salt, role, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, username, displayName, passwordHash, salt, role, now, now);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {

      }
      throw error;
    }

    const token = createSession(id);
    setSessionCookie(c, token);

    const user: AuthUser = { id, username, displayName, role, createdAt: now };
    return c.json({ ok: true, user }, 201);
  });

  app.post("/api/auth/login", async (c) => {
    ensureAuthTables();
    const ip = clientIpKey(c);
    const body = await readJsonBody(c);
    const rawUserKey = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
    const ipKey = `login:ip:${ip}`;
    const acctKey = rawUserKey ? `login:acct:${ip}:${rawUserKey}` : ipKey;
    checkRateLimit(ipKey, LOGIN_WINDOW_MS, LOGIN_MAX_FAILURES * 2, "尝试次数过多，请 15 分钟后再试");
    checkRateLimit(acctKey, LOGIN_WINDOW_MS, LOGIN_MAX_FAILURES, "密码输错次数过多，请 15 分钟后再试");

    const { username, password } = validateCredentials(body.username, body.password);

    const db = getRootDb();
    const row = db
      .prepare(
        `SELECT id, username, display_name, password_hash, password_salt, role, created_at
         FROM users WHERE username = ? COLLATE NOCASE`,
      )
      .get(username) as
      | {
          id: string;
          username: string;
          display_name: string;
          password_hash: string;
          password_salt: string;
          role: "admin" | "member";
          created_at: string;
        }
      | undefined;

    const verified = await verifyPassword(password, row, [ipKey, acctKey]);
    if (!row || !verified) {
      recordRateHit(ipKey, LOGIN_WINDOW_MS);
      recordRateHit(acctKey, LOGIN_WINDOW_MS);
      throw new AppError("invalid_credentials", "账号或密码不正确", 401);
    }

    clearRateBucket(acctKey);
    const token = createSession(row.id);
    setSessionCookie(c, token);

    const user: AuthUser = {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      role: row.role,
      createdAt: row.created_at,
    };
    return c.json({ ok: true, user });
  });

  app.post("/api/auth/logout", (c) => {
    const token = extractSessionToken(c);
    if (token && /^[a-f0-9]{64}$/.test(token)) {
      ensureAuthTables();
      getRootDb().prepare("DELETE FROM user_sessions WHERE token IN (?, ?)").run(sessionDigest(token), token);
    }
    clearSessionCookie(c);
    return c.json({ ok: true });
  });
}
