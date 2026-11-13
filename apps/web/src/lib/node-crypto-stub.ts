/**
 * Browser stub for node:crypto.
 * sha256Hex is server-only; browser code uses sha256HexAsync (Web Crypto).
 * This stub lets Vite/Rollup bundle @syno/shared without failing at build time.
 */
export function createHash(_algo: string): never {
  throw new Error("[syno] sha256Hex is server-only. Use sha256HexAsync in browser code.");
}
