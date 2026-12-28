import { inflateRawSync } from "node:zlib";

export type ZipLimits = {
  maxArchiveBytes: number;
  maxEntries: number;
  maxUncompressedBytes: number;
  maxEntryBytes: number;
  maxPathLength: number;
};

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxArchiveBytes: 4 * 1024 * 1024,
  maxEntries: 200,
  maxUncompressedBytes: 8 * 1024 * 1024,
  maxEntryBytes: 2 * 1024 * 1024,
  maxPathLength: 300,
};

export class ZipArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipArchiveError";
  }
}

export type ZipEntry = {
  path: string;
  data: Buffer;
  isDirectory: boolean;
};

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let value = 0xffffffff;
  for (const byte of data) value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

export function sanitizeArchivePath(raw: string, limits = DEFAULT_ZIP_LIMITS): string {
  const isDirectory = raw.endsWith("/");
  const trimmed = isDirectory ? raw.slice(0, -1) : raw;
  if (!trimmed) throw new ZipArchiveError("压缩包包含空路径");
  if (trimmed.length > limits.maxPathLength) throw new ZipArchiveError("压缩包内路径过长");
  if (trimmed.includes("\\")) throw new ZipArchiveError("压缩包路径不能包含反斜杠");
  if (trimmed.includes("\0")) throw new ZipArchiveError("压缩包路径包含无效字符");
  if (trimmed.startsWith("/")) throw new ZipArchiveError("压缩包不能包含绝对路径");
  if (/^[A-Za-z]:/.test(trimmed)) throw new ZipArchiveError("压缩包不能包含盘符路径");
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) throw new ZipArchiveError("压缩包路径包含控制字符");
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new ZipArchiveError("压缩包路径不能包含 . 或 ..");
  }
  return isDirectory ? `${segments.join("/")}/` : segments.join("/");
}

function readUInt16(buffer: Buffer, offset: number): number {
  return buffer.readUInt16LE(offset);
}

function readUInt32(buffer: Buffer, offset: number): number {
  return buffer.readUInt32LE(offset);
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (readUInt32(buffer, offset) === EOCD_SIGNATURE) return offset;
  }
  throw new ZipArchiveError("不是有效的 ZIP 文件");
}

function decompressEntry(
  buffer: Buffer,
  compression: number,
  compressedSize: number,
  uncompressedSize: number,
  dataStart: number,
  name: string,
): Buffer {
  if (dataStart + compressedSize > buffer.length) {
    throw new ZipArchiveError(`压缩包条目数据不完整：${name}`);
  }
  const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
  if (compression === 0) {
    if (compressedSize !== uncompressedSize) {
      throw new ZipArchiveError(`压缩包条目大小不一致：${name}`);
    }
    return Buffer.from(compressed);
  }
  if (compression === 8) {
    let output: Buffer;
    try {
      output = inflateRawSync(compressed, {
        maxOutputLength: Math.max(1, uncompressedSize),
      });
    } catch {
      throw new ZipArchiveError(`压缩包条目解压失败：${name}`);
    }
    if (output.length !== uncompressedSize) {
      throw new ZipArchiveError(`压缩包条目解压后大小不一致：${name}`);
    }
    return output;
  }
  throw new ZipArchiveError(`压缩包使用了不支持的压缩方式（${compression}）`);
}

/** 读取 ZIP 中央目录并校验条目路径、类型、大小与 CRC；任何异常都拒绝整个压缩包。 */
export function readZipEntries(buffer: Buffer, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  if (buffer.length === 0) throw new ZipArchiveError("压缩包为空");
  if (buffer.length > limits.maxArchiveBytes) {
    throw new ZipArchiveError(
      `压缩包过大（最多 ${Math.floor(limits.maxArchiveBytes / 1024 / 1024)}MB）`,
    );
  }
  if (buffer.length < 22) throw new ZipArchiveError("不是有效的 ZIP 文件");
  const eocdOffset = findEndOfCentralDirectory(buffer);
  const diskNumber = readUInt16(buffer, eocdOffset + 4);
  const centralDisk = readUInt16(buffer, eocdOffset + 6);
  const entriesOnDisk = readUInt16(buffer, eocdOffset + 8);
  const entriesTotal = readUInt16(buffer, eocdOffset + 10);
  const centralSize = readUInt32(buffer, eocdOffset + 12);
  const centralOffset = readUInt32(buffer, eocdOffset + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entriesTotal) {
    throw new ZipArchiveError("不支持分卷 ZIP 压缩包");
  }
  if (entriesTotal === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new ZipArchiveError("不支持 ZIP64 压缩包");
  }
  if (entriesTotal === 0) throw new ZipArchiveError("压缩包内没有文件");
  if (entriesTotal > limits.maxEntries) {
    throw new ZipArchiveError(`压缩包内文件过多（最多 ${limits.maxEntries} 个）`);
  }
  const centralEnd = centralOffset + centralSize;
  if (centralOffset > buffer.length || centralEnd > buffer.length) {
    throw new ZipArchiveError("ZIP 中央目录越界");
  }
  const entries: ZipEntry[] = [];
  const seenPaths = new Set<string>();
  let totalUncompressed = 0;
  let cursor = centralOffset;
  for (let index = 0; index < entriesTotal; index += 1) {
    if (cursor + 46 > centralEnd) throw new ZipArchiveError("ZIP 中央目录不完整");
    if (readUInt32(buffer, cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipArchiveError("ZIP 中央目录条目标记无效");
    }
    const flags = readUInt16(buffer, cursor + 8);
    const compression = readUInt16(buffer, cursor + 10);
    const expectedCrc = readUInt32(buffer, cursor + 16);
    const compressedSize = readUInt32(buffer, cursor + 20);
    const uncompressedSize = readUInt32(buffer, cursor + 24);
    const nameLength = readUInt16(buffer, cursor + 28);
    const extraLength = readUInt16(buffer, cursor + 30);
    const commentLength = readUInt16(buffer, cursor + 32);
    const diskStart = readUInt16(buffer, cursor + 34);
    const externalAttributes = readUInt32(buffer, cursor + 38);
    const localOffset = readUInt32(buffer, cursor + 42);
    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLength + extraLength + commentLength;
    if (nextCursor > centralEnd) throw new ZipArchiveError("ZIP 中央目录条目越界");
    const rawName = buffer.subarray(nameStart, nameStart + nameLength).toString("utf8");
    const path = sanitizeArchivePath(rawName, limits);
    const mode = (externalAttributes >>> 16) & 0xffff;
    const fileType = mode & 0o170000;
    if (fileType === 0o120000) {
      throw new ZipArchiveError(`压缩包不能包含符号链接：${path}`);
    }
    if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
      throw new ZipArchiveError(`压缩包包含不支持的文件类型：${path}`);
    }
    const isDirectory = rawName.endsWith("/") || fileType === 0o040000;
    if (flags & 0x1) throw new ZipArchiveError(`压缩包包含加密文件：${path}`);
    if (diskStart !== 0) throw new ZipArchiveError("不支持分卷 ZIP 压缩包");
    if (isDirectory && (compressedSize !== 0 || uncompressedSize !== 0)) {
      throw new ZipArchiveError(`压缩包目录条目包含数据：${path}`);
    }
    if (uncompressedSize > limits.maxEntryBytes) {
      throw new ZipArchiveError(`压缩包内单个文件过大（最多 2MB）：${path}`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > limits.maxUncompressedBytes) {
      throw new ZipArchiveError(
        `压缩包解压后过大（最多 ${Math.floor(limits.maxUncompressedBytes / 1024 / 1024)}MB）`,
      );
    }
    const key = path.toLowerCase();
    if (seenPaths.has(key)) throw new ZipArchiveError(`压缩包包含重复路径：${path}`);
    seenPaths.add(key);
    if (localOffset + 30 > buffer.length) throw new ZipArchiveError(`压缩包条目越界：${path}`);
    if (readUInt32(buffer, localOffset) !== LOCAL_SIGNATURE) {
      throw new ZipArchiveError(`ZIP 本地文件头无效：${path}`);
    }
    const localFlags = readUInt16(buffer, localOffset + 6);
    if (localFlags & 0x1) throw new ZipArchiveError(`压缩包包含加密文件：${path}`);
    const localNameLength = readUInt16(buffer, localOffset + 26);
    const localExtraLength = readUInt16(buffer, localOffset + 28);
    const localNameStart = localOffset + 30;
    if (localNameStart + localNameLength > buffer.length) {
      throw new ZipArchiveError(`ZIP 本地文件头越界：${path}`);
    }
    const localName = buffer
      .subarray(localNameStart, localNameStart + localNameLength)
      .toString("utf8");
    if (localName !== rawName) throw new ZipArchiveError(`ZIP 条目文件名不一致：${path}`);
    const dataStart = localNameStart + localNameLength + localExtraLength;
    if (isDirectory) {
      entries.push({ path, data: Buffer.alloc(0), isDirectory: true });
    } else {
      const data = decompressEntry(
        buffer,
        compression,
        compressedSize,
        uncompressedSize,
        dataStart,
        path,
      );
      if (crc32(data) !== expectedCrc) throw new ZipArchiveError(`压缩包条目校验失败：${path}`);
      entries.push({ path, data, isDirectory: false });
    }
    cursor = nextCursor;
  }
  return entries;
}
