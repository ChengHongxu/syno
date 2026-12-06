/**
 * 通用工具：ULID、错误、排序键、规范化 JSON、哈希。
 *
 * 这里的 ULID **必须由应用层生成**——这是「换 CRDT 不丢引用」的前提，
 * 所以不要改用任何 CRDT 库内建的 element id。
 */
import { createHash } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()): string {
  let ts = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  // 80 位随机，用 crypto 保证跨实例不冲突
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  let rand = "";
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      rand += CROCKFORD[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return (ts + rand).slice(0, 26);
}

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "cancelled"
  | "internal";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
  get httpStatus(): number {
    switch (this.code) {
      case "bad_request":
        return 400;
      case "unauthorized":
        return 401;
      case "forbidden":
        return 403;
      case "not_found":
        return 404;
      case "conflict":
        return 409;
      case "rate_limited":
        return 429;
      case "cancelled":
        return 499;
      default:
        return 500;
    }
  }
}

/**
 * 稳定序列化：用于 hash 链。key 排序后再序列化，
 * 否则同一份数据在不同进程里得到不同 hash。
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(input: string): string {
  // 同步实现：仅在 Node 环境使用（服务端与脚本）
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export async function sha256HexAsync(input: string): Promise<string> {
  const data = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------ */
/* 排序键（fractional indexing）                                       */
/* ------------------------------------------------------------------ */

const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while (n < a.length && n < b.length && a[n] === b[n]) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const digitA = a.length > 0 ? DIGITS.indexOf(a[0]!) : 0;
  const digitB = b !== null && b.length > 0 ? DIGITS.indexOf(b[0]!) : DIGITS.length;
  if (digitA < 0 || (b !== null && b.length > 0 && digitB < 0)) {
    throw new AppError("internal", `排序键包含非法字符: a=${JSON.stringify(a)}, b=${JSON.stringify(b)}`);
  }
  if (digitB - digitA > 1) {
    return DIGITS[Math.round(0.5 * (digitA + digitB))]!;
  }
  // a 为空且 b 以最小字符 '0' 开头时（digitA === digitB === 0），不能直接返回 "0"——
  // 否则下一次 keyBetween(null, "0") 无法产生更小的键，会导致序反转；需递归进入下一位
  if (b !== null && digitB === digitA) {
    if (b.length > 1) {
      return DIGITS[digitA]! + midpoint("", b.slice(1));
    }
    throw new AppError("internal", `排序键区间非法: 不存在小于 "${b}" 的键`);
  }
  if (b !== null && b.length > 1) return b.slice(0, 1);
  return DIGITS[digitA]! + midpoint(a.length > 0 ? a.slice(1) : "", null);
}

/**
 * 返回一个严格位于 a 与 b 之间的排序键。
 * a 为 null 表示「最前」，b 为 null 表示「最后」。
 */
export function keyBetween(a: string | null, b: string | null): string {
  if (a !== null && b !== null && a >= b) {
    throw new AppError("internal", `排序键区间非法: ${a} >= ${b}`);
  }
  return midpoint(a ?? "", b);
}
