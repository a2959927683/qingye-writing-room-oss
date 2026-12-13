import { promisify } from "node:util";
import { deflateRaw, deflateRawSync, inflateRawSync } from "node:zlib";
import { AppError } from "../errors.js";

export interface ZipEntryInput {
  name: string;
  content: Buffer | string;

  store?: boolean;

  mtime?: Date;
}

export interface ParsedZipEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  extraLength: number;
  content: Buffer;
}

export interface ParseZipOptions {

  maxEntries?: number;

  maxEntryUncompressedBytes?: number;

  maxTotalUncompressedBytes?: number;

  rejectUnsafePaths?: boolean;
}

const DEFAULT_MAX_ENTRIES = 4000;
const DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTimeAndDate(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);
  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

function normalizeEntryName(name: string): string {
  const normalized = name.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").includes("..")) {
    throw new Error(`非法的归档路径: ${name}`);
  }
  return normalized;
}

function validateZipEntryPath(rawName: string): string {
  if (rawName.includes("\0")) {
    throw new AppError("invalid_zip_path", "压缩包包含非法路径条目", 400);
  }
  const normalized = rawName.replace(/\\/g, "/");
  if (
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    throw new AppError("invalid_zip_path", "压缩包包含不安全的文件路径", 400);
  }
  return normalized;
}

function invalidZipError(): AppError {
  return new AppError("invalid_zip", "压缩包格式损坏或文件不完整", 400);
}

function zipLimitError(): AppError {
  return new AppError("zip_limit_exceeded", "电子书文件过大或包含异常压缩内容", 400);
}

function isInflateLimitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === "ERR_BUFFER_TOO_LARGE") return true;
  if (typeof err.message === "string" && /maxOutputLength|Cannot create a Buffer larger/i.test(err.message)) {
    return true;
  }
  return false;
}

function* encodeZip(entries: readonly ZipEntryInput[]): Generator<Buffer, Buffer, Buffer> {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  const defaultDate = new Date();

  for (const entry of entries) {
    const cleanName = normalizeEntryName(entry.name);
    const nameBytes = Buffer.from(cleanName, "utf8");
    const raw = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
    const crc = computeCrc32(raw);
    const useStore = Boolean(entry.store) || raw.length === 0;
    const payload = useStore ? raw : (yield raw);
    const method = useStore ? 0 : 8;
    const flags = 0x0800;
    const { dosTime, dosDate } = dosTimeAndDate(entry.mtime ?? defaultDate);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(raw.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(0x031e, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(raw.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBytes);
    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endOfCentral = Buffer.alloc(22);
  endOfCentral.writeUInt32LE(0x06054b50, 0);
  endOfCentral.writeUInt16LE(0, 4);
  endOfCentral.writeUInt16LE(0, 6);
  endOfCentral.writeUInt16LE(entries.length, 8);
  endOfCentral.writeUInt16LE(entries.length, 10);
  endOfCentral.writeUInt32LE(centralDirectory.length, 12);
  endOfCentral.writeUInt32LE(offset, 16);
  endOfCentral.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endOfCentral]);
}

export function buildZip(entries: readonly ZipEntryInput[]): Buffer {
  const records = encodeZip(entries);
  let next = records.next();
  while (!next.done) next = records.next(deflateRawSync(next.value, { level: 6 }));
  return next.value;
}

const deflateAsync = promisify(deflateRaw);

export async function buildZipAsync(entries: readonly ZipEntryInput[]): Promise<Buffer> {
  const records = encodeZip(entries);
  let next = records.next();
  while (!next.done) next = records.next(await deflateAsync(next.value, { level: 6 }));
  return next.value;
}

export function parseZip(buffer: Buffer, options?: ParseZipOptions): ParsedZipEntry[] {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw invalidZipError();
  }

  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxEntryUncompressedBytes = options?.maxEntryUncompressedBytes ?? DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES;
  const maxTotalUncompressedBytes = options?.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES;
  const rejectUnsafePaths = options?.rejectUnsafePaths ?? true;

  const assertRange = (start: number, length: number): void => {
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(length) ||
      start < 0 ||
      length < 0 ||
      start + length > buffer.length
    ) {
      throw invalidZipError();
    }
  };

  let eocdOffset = -1;
  const minEocd = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= minEocd; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw invalidZipError();
  assertRange(eocdOffset, 22);

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  if (entryCount > maxEntries) {
    throw zipLimitError();
  }

  let cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  let totalUncompressedBytes = 0;
  const results: ParsedZipEntry[] = [];

  for (let idx = 0; idx < entryCount; idx += 1) {
    assertRange(cdOffset, 46);
    if (buffer.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw invalidZipError();
    }
    const method = buffer.readUInt16LE(cdOffset + 10);
    const crc = buffer.readUInt32LE(cdOffset + 16);
    const compressedSize = buffer.readUInt32LE(cdOffset + 20);
    const uncompressedSize = buffer.readUInt32LE(cdOffset + 24);
    const nameLen = buffer.readUInt16LE(cdOffset + 28);
    const cdExtraLen = buffer.readUInt16LE(cdOffset + 30);
    const commentLen = buffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = buffer.readUInt32LE(cdOffset + 42);

    assertRange(cdOffset + 46, nameLen + cdExtraLen + commentLen);
    const rawName = buffer.toString("utf8", cdOffset + 46, cdOffset + 46 + nameLen);
    const name = rejectUnsafePaths ? validateZipEntryPath(rawName) : rawName;
    cdOffset += 46 + nameLen + cdExtraLen + commentLen;

    if (
      uncompressedSize > maxEntryUncompressedBytes ||
      totalUncompressedBytes + uncompressedSize > maxTotalUncompressedBytes
    ) {
      throw zipLimitError();
    }

    assertRange(localHeaderOffset, 30);
    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw invalidZipError();
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    assertRange(dataStart, compressedSize);
    const rawSlice = buffer.subarray(dataStart, dataStart + compressedSize);

    let content: Buffer;
    if (method === 0) {
      if (
        rawSlice.length > maxEntryUncompressedBytes ||
        totalUncompressedBytes + rawSlice.length > maxTotalUncompressedBytes
      ) {
        throw zipLimitError();
      }
      content = Buffer.from(rawSlice);
    } else if (method === 8) {
      const remainingBudget = Math.min(
        maxEntryUncompressedBytes,
        maxTotalUncompressedBytes - totalUncompressedBytes,
      );
      if (remainingBudget < 0) {
        throw zipLimitError();
      }
      try {
        content = inflateRawSync(rawSlice, { maxOutputLength: remainingBudget });
      } catch (error) {
        if (isInflateLimitError(error)) {
          throw zipLimitError();
        }
        throw invalidZipError();
      }
    } else {
      throw invalidZipError();
    }

    totalUncompressedBytes += content.length;
    if (
      content.length > maxEntryUncompressedBytes ||
      totalUncompressedBytes > maxTotalUncompressedBytes
    ) {
      throw zipLimitError();
    }

    if (content.length !== uncompressedSize || computeCrc32(content) !== crc) {
      throw invalidZipError();
    }

    results.push({
      name,
      method,
      crc32: crc,
      compressedSize,
      uncompressedSize,
      extraLength: localExtraLen,
      content,
    });
  }

  return results;
}

export function sanitizeXmlText(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i]! + text[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd)
    ) {
      out += text[i]!;
    }
  }
  return out;
}

export function escapeXml(text: string): string {
  return sanitizeXmlText(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
