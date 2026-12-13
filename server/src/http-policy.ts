import { isIP } from "node:net";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { AppError } from "./errors.js";

const DEFAULT_MAX_JSON_BYTES = 8 * 1024 * 1024;
const DECONSTRUCT_MAX_BYTES = 75 * 1024 * 1024;
const AUTH_MAX_BYTES = 16 * 1024;

function limited(maxSize: number) {
  return bodyLimit({
    maxSize,
    onError: () => {
      throw new AppError("payload_too_large", "请求内容过大，超出服务器单次接收上限", 413);
    },
  });
}

const normal = limited(DEFAULT_MAX_JSON_BYTES);
const upload = limited(DECONSTRUCT_MAX_BYTES);
const auth = limited(AUTH_MAX_BYTES);

export function requestLimit(path: string) {
  if (path === "/api/deconstruct/works/import") return upload;
  if (path.startsWith("/api/auth/")) return auth;
  return normal;
}

export function clientIpKey(c: Context): string {

  if (process.env.WRITE_TRUST_PROXY === "1") {
    const forwarded = c.req.header("x-forwarded-for")?.split(",").at(-1)?.trim();
    const ip = forwarded || c.req.header("x-real-ip")?.trim();
    if (ip && isIP(ip)) return ip;
  }
  return c.env?.incoming?.socket?.remoteAddress ?? "local";
}

export function isSecureRequest(c: Context): boolean {
  return c.req.url.startsWith("https://") ||
    (process.env.WRITE_TRUST_PROXY === "1" && c.req.header("x-forwarded-proto")?.trim().toLowerCase() === "https");
}

export function checkWriteOrigin(c: Context): void {
  if (["GET", "HEAD", "OPTIONS"].includes(c.req.method)) return;
  const origin = c.req.header("origin");
  const site = c.req.header("sec-fetch-site");
  const url = new URL(c.req.url);
  if (isSecureRequest(c)) url.protocol = "https:";
  if ((origin !== undefined && origin !== url.origin) || site === "cross-site" || site === "same-site") {
    throw new AppError("invalid_origin", "请从写作室页面提交请求", 403);
  }
}

async function parseJsonObject(c: Context, optional: boolean): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (optional && !raw.trim()) return {};
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new AppError("invalid_json", "请求内容格式不对", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppError("invalid_json", "请求内容格式不对", 400);
  }
  return body as Record<string, unknown>;
}

export function readJsonBody(c: Context) {
  return parseJsonObject(c, false);
}

export function readOptionalJsonBody(c: Context) {
  return parseJsonObject(c, true);
}
