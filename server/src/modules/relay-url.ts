import { AppError } from "../errors.js";

export function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new AppError("invalid_base_url", "请填写中转站地址", 400);
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new AppError("invalid_base_url", "中转站地址格式不对，应以 http:// 或 https:// 开头", 400);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError("invalid_base_url", "中转站地址只能以 http:// 或 https:// 开头", 400);
  }
  if (!url.hostname) throw new AppError("invalid_base_url", "中转站地址里缺少主机名", 400);
  if (url.username || url.password || url.hash) {
    throw new AppError("invalid_base_url", "中转站地址不能包含账号密码或页面锚点", 400);
  }

  for (const name of url.searchParams.keys()) {
    if (/^(?:api[-_]?key|key|access[-_]?token|token|authorization|secret|password|signature|sig)$/i.test(name)) {
      throw new AppError("invalid_base_url", "请把密钥从地址中移除，并在密钥栏单独填写", 400);
    }
  }
  if (process.env.NODE_ENV === "production" && process.env.WRITE_ALLOW_PRIVATE_RELAY !== "1") {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const blocked =
      host === "0.0.0.0" ||
      host === "::" ||
      host === "metadata.google.internal" ||
      host.startsWith("169.254.") ||
      host.startsWith("fe80:") ||
      host === "100.100.100.200";
    if (blocked) {
      throw new AppError("invalid_base_url", "中转站地址不能指向云主机元数据或不可路由地址", 400);
    }
  }
  const pathname = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/(?:chat\/completions|responses|messages)$/, "")
    .replace(/\/+$/, "");
  return `${url.origin}${pathname}${url.search}`;
}

export function requireKeyForRelay(
  saved: { baseUrl: string; apiKey: string },
  baseUrl: string,
  typedKey?: string,
): string {
  if (typedKey) return typedKey;
  if (saved.apiKey && (!saved.baseUrl || new URL(baseUrl).origin !== new URL(saved.baseUrl).origin)) {
    throw new AppError("missing_key", "更换中转站域名、端口或协议后，请重新填写密钥", 400);
  }
  return saved.apiKey;
}
