/**
 * 公开分享链接的安全与密码学工具（仅服务端运行）：
 * - 高熵 URL-safe 分享短令牌生成（96-bit base64url）
 * - Argon2id 访问密码哈希与常量时间校验
 * - 密码解锁会话 Cookie 的 HMAC-SHA256 签名与防重放/改密即时失效校验（绑定 passwordVersion）
 */
import { argon2, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const argon2Async = promisify(argon2);

const ARGON2_MEMORY = 65_536; // 64 MiB
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const ARGON2_TAG_LENGTH = 32;

export function mintShareToken(): string {
  return randomBytes(12).toString("base64url");
}

export async function hashSharePassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await argon2Async("argon2id", {
    message: Buffer.from(password, "utf8"),
    nonce: salt,
    parallelism: ARGON2_PARALLELISM,
    tagLength: ARGON2_TAG_LENGTH,
    memory: ARGON2_MEMORY,
    passes: ARGON2_PASSES,
  });
  return `$argon2id$v=19$m=${ARGON2_MEMORY},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${salt.toString("base64url")}$${derived.toString("base64url")}`;
}

export async function verifySharePassword(password: string, encoded: string): Promise<boolean> {
  const parts = encoded.split("$");
  if (parts.length !== 6 || parts[1] !== "argon2id") return false;
  const params = Object.fromEntries(
    (parts[3] ?? "").split(",").map((kv) => {
      const [k, v] = kv.split("=");
      return [k, Number(v)];
    }),
  );
  const memory = Number(params.m) || ARGON2_MEMORY;
  const passes = Number(params.t) || ARGON2_PASSES;
  const parallelism = Number(params.p) || ARGON2_PARALLELISM;
  const salt = Buffer.from(parts[4] ?? "", "base64url");
  const expected = Buffer.from(parts[5] ?? "", "base64url");
  if (salt.length < 8 || expected.length < 16) return false;

  const actual = await argon2Async("argon2id", {
    message: Buffer.from(password, "utf8"),
    nonce: salt,
    parallelism,
    tagLength: expected.length,
    memory,
    passes,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function signShareUnlockToken(
  secret: string,
  shareId: string,
  passwordVersion: number,
  expiresEpochSec: number,
): string {
  const payload = `${shareId}.${passwordVersion}.${expiresEpochSec}`;
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyShareUnlockToken(
  secret: string,
  rawValue: string | null | undefined,
  shareId: string,
  passwordVersion: number,
  nowEpochSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!rawValue) return false;
  const parts = rawValue.split(".");
  if (parts.length !== 4) return false;
  const [sid, verStr, expStr, sig] = parts;
  if (!sid || !verStr || !expStr || !sig) return false;
  if (sid !== shareId) return false;
  if (Number(verStr) !== passwordVersion) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= nowEpochSec) return false;

  const payload = `${sid}.${verStr}.${expStr}`;
  const expectedSig = createHmac("sha256", secret).update(payload).digest();
  const actualSig = Buffer.from(sig, "base64url");
  if (actualSig.length !== expectedSig.length) return false;
  return timingSafeEqual(actualSig, expectedSig);
}
