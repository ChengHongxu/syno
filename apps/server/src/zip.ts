/**
 * 零外部依赖的标准 ZIP 读写器（基于 Node 内置 node:zlib）：
 * - 完整支持 UTF-8 文件名标记（Bit 11 / 0x0800），中文路径无乱码
 * - 支持 STORE（0）与 DEFLATE（8）压缩方式
 * - 读取时从中央目录（Central Directory）解析条目，完美兼容 Notion / macOS / Java 产出的 Data Descriptor 流式 ZIP
 * - 防御 Zip Slip（../ 路径穿越）与 Zip Bomb（条目数 / 总解压字节上限）
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipInputEntry {
  name: string;
  data: Buffer | Uint8Array | string;
  mtime?: Date;
}

export interface ZipOutputEntry {
  name: string;
  data: Buffer;
}

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date: Date): { dosTime: number; dosDate: number } {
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

export function normalizeZipPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments: string[] = [];
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      throw new Error(`ZIP 条目路径非法（禁止路径穿越）: ${raw}`);
    }
    segments.push(seg);
  }
  return segments.join("/");
}

/** 将文件列表打包为标准 ZIP Buffer */
export function createZip(entries: ZipInputEntry[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;
  const now = new Date();

  for (const entry of entries) {
    const cleanName = normalizeZipPath(entry.name);
    if (!cleanName) continue;

    const rawBuf =
      typeof entry.data === "string"
        ? Buffer.from(entry.data, "utf8")
        : Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data);
    const nameBuf = Buffer.from(cleanName, "utf8");
    const checksum = crc32(rawBuf);

    let method = 0;
    let payload = rawBuf;
    if (rawBuf.length >= 64) {
      const deflated = deflateRawSync(rawBuf, { level: 6 });
      if (deflated.length < rawBuf.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { dosTime, dosDate } = toDosTimeDate(entry.mtime ?? now);
    const flags = 0x0800; // UTF-8 文件名

    // Local File Header (30 bytes + name + payload)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localChunks.push(lfh, nameBuf, payload);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE(0, 38); // external attrs
    cdh.writeUInt32LE(offset, 42);

    centralChunks.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralChunks.length / 2, 8);
  eocd.writeUInt16LE(centralChunks.length / 2, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

/** 解析标准 ZIP Buffer，返回非目录文件列表 */
export function readZip(
  buf: Buffer,
  opts: { maxEntries?: number; maxTotalBytes?: number } = {},
): ZipOutputEntry[] {
  const maxEntries = opts.maxEntries ?? 4000;
  const maxTotalBytes = opts.maxTotalBytes ?? 128 * 1024 * 1024;

  if (buf.length < 22) {
    throw new Error("无效的 ZIP 文件：体积过小");
  }

  // 从末尾向前查找 End of Central Directory (0x06054b50)
  const searchStart = Math.max(0, buf.length - 65_557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= searchStart; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("无效的 ZIP 文件：找不到中央目录结束标记（EOCD）");
  }

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const centralSize = buf.readUInt32LE(eocdOffset + 12);
  const centralOffset = buf.readUInt32LE(eocdOffset + 16);

  if (entryCount > maxEntries) {
    throw new Error(`ZIP 内文件数量超过上限（${entryCount} > ${maxEntries}）`);
  }
  if (centralOffset + centralSize > buf.length) {
    throw new Error("ZIP 中央目录越界或文件已损坏");
  }

  const results: ZipOutputEntry[] = [];
  let cursor = centralOffset;
  let totalUnpacked = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("ZIP 中央目录记录损坏");
    }
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    // 跳过目录条目和 macOS Finder 元数据
    if (rawName.endsWith("/") || rawName.startsWith("__MACOSX/") || rawName.endsWith("/.DS_Store") || rawName === ".DS_Store") {
      continue;
    }

    const name = normalizeZipPath(rawName);
    if (!name) continue;

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏: ${name}`);
    }
    const lhNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`ZIP 条目数据越界: ${name}`);
    }

    if (uncompressedSize > maxTotalBytes || totalUnpacked + uncompressedSize > maxTotalBytes) {
      throw new Error(`ZIP 解压总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 安全上限`);
    }

    const remainingBudget = maxTotalBytes - totalUnpacked;
    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      if (compressed.length > remainingBudget) {
        throw new Error(`ZIP 解压总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 安全上限`);
      }
      data = Buffer.from(compressed);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: remainingBudget });
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          throw new Error(`ZIP 解压总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 安全上限`);
        }
        throw err;
      }
    } else {
      throw new Error(`不支持的 ZIP 压缩算法 (${method}): ${name}`);
    }

    // 真实累计解压字节数，防止伪造 header.uncompressedSize=0 绕过上限
    totalUnpacked += data.length;
    if (totalUnpacked > maxTotalBytes) {
      throw new Error(`ZIP 解压总大小超过 ${Math.round(maxTotalBytes / 1024 / 1024)}MB 安全上限`);
    }
    if (uncompressedSize !== 0 && data.length !== uncompressedSize) {
      throw new Error(`ZIP 条目解压长度与头部不符: ${name}`);
    }

    if (crc32(data) !== expectedCrc) {
      throw new Error(`ZIP CRC32 校验失败: ${name}`);
    }

    results.push({ name, data });
  }

  return results;
}
