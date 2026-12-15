import dns from "node:dns";
import { isIP } from "node:net";
import { AppError } from "../errors.js";

const PRIVATE_HOST_BLOCKED_MSG = "当前服务已启用私网防护，中转站地址不能指向本机或内网地址";
const PRIVATE_DNS_BLOCKED_MSG = "当前服务已启用私网防护，域名解析指向了本机或内网地址";

export function isPrivateNetworkBlocked(): boolean {
  return process.env.WRITE_BLOCK_PRIVATE_NET === "1";
}

function parseIpv4Int(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    acc = (acc << 8) | n;
  }
  return acc >>> 0;
}

function isPrivateOrReservedIpv4Int(num: number): boolean {
  const first = num >>> 24;
  if (first === 0) return true; // 0.0.0.0/8
  if (first === 10) return true; // 10.0.0.0/8
  if ((num >>> 22) === ((100 << 2) | 1)) return true; // 100.64.0.0/10
  if (first === 127) return true; // 127.0.0.0/8
  if ((num >>> 16) === ((169 << 8) | 254)) return true; // 169.254.0.0/16
  if ((num >>> 20) === ((172 << 4) | 1)) return true; // 172.16.0.0/12
  if ((num >>> 8) === ((192 << 16) | 0)) return true; // 192.0.0.0/24
  if ((num >>> 16) === ((192 << 8) | 168)) return true; // 192.168.0.0/16
  if ((num >>> 17) === ((198 << 7) | (18 >> 1))) return true; // 198.18.0.0/15
  if ((num >>> 28) >= 14) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function expandIpv6Hextets(ip: string): number[] | null {
  let work = ip;
  const lastColon = work.lastIndexOf(":");
  if (lastColon >= 0 && work.slice(lastColon + 1).includes(".")) {
    const v4Int = parseIpv4Int(work.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 2 ? missing < 0 : left.length !== 8) return null;
  const groups = halves.length === 2
    ? [...left, ...Array<string>(missing).fill("0"), ...right]
    : left;
  if (groups.length !== 8) return null;
  const out: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
    out.push(Number.parseInt(group, 16));
  }
  return out;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const kind = isIP(clean);
  if (kind === 4) {
    const num = parseIpv4Int(clean);
    return num !== null && isPrivateOrReservedIpv4Int(num);
  }
  if (kind === 6) {
    const hextets = expandIpv6Hextets(clean);
    if (!hextets) return true;
    const allZero = hextets.every((h) => h === 0);
    if (allZero) return true; // ::
    if (hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1) return true; // ::1
    if ((hextets[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((hextets[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((hextets[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96)
    const prefixZero = hextets.slice(0, 5).every((h) => h === 0);
    if (prefixZero && (hextets[5] === 0xffff || hextets[5] === 0)) {
      const mapped = (((hextets[6]! << 16) | hextets[7]!) >>> 0);
      return isPrivateOrReservedIpv4Int(mapped);
    }
    return false;
  }
  return false;
}

export function isPrivateHostname(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!.replace(/\.+$/, "");
  if (!clean) return true;
  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal")
  ) {
    return true;
  }
  return isPrivateOrReservedIp(clean);
}

function isMetadataOrUnroutableHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "0.0.0.0" ||
    host === "::" ||
    host === "metadata.google.internal" ||
    host.startsWith("169.254.") ||
    host.startsWith("fe80:") ||
    host === "100.100.100.200"
  );
}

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
  if (isPrivateNetworkBlocked() && isPrivateHostname(url.hostname)) {
    throw new AppError("private_relay_blocked", PRIVATE_HOST_BLOCKED_MSG, 400);
  }
  if (process.env.NODE_ENV === "production" && process.env.WRITE_ALLOW_PRIVATE_RELAY !== "1") {
    if (isMetadataOrUnroutableHost(url.hostname)) {
      throw new AppError("invalid_base_url", "中转站地址不能指向云主机元数据或不可路由地址", 400);
    }
  }
  const pathname = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/(?:chat\/completions|responses|messages)$/, "")
    .replace(/\/+$/, "");
  return `${url.origin}${pathname}${url.search}`;
}

export type OutboundLookup = (host: string) => Promise<Array<{ address: string }>>;

const defaultLookup: OutboundLookup = (host) =>
  dns.promises.lookup(host, { all: true, verbatim: true });

export async function assertOutboundUrlSafe(
  rawUrl: string,
  lookupFn: OutboundLookup = defaultLookup,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new AppError("invalid_base_url", "中转站地址格式不对，应以 http:// 或 https:// 开头", 400);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError("invalid_base_url", "中转站地址只能以 http:// 或 https:// 开头", 400);
  }
  if (!isPrivateNetworkBlocked()) {
    if (process.env.NODE_ENV === "production" && process.env.WRITE_ALLOW_PRIVATE_RELAY !== "1") {
      if (isMetadataOrUnroutableHost(url.hostname)) {
        throw new AppError("invalid_base_url", "中转站地址不能指向云主机元数据或不可路由地址", 400);
      }
    }
    return;
  }

  if (isPrivateHostname(url.hostname)) {
    throw new AppError("private_relay_blocked", PRIVATE_HOST_BLOCKED_MSG, 400);
  }
  const cleanHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]!.replace(/\.+$/, "");
  if (isIP(cleanHost) === 0) {
    const records = await lookupFn(cleanHost);
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address)) {
        throw new AppError("private_relay_blocked", PRIVATE_DNS_BLOCKED_MSG, 400);
      }
    }
  }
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
