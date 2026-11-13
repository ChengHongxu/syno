import { existsSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { config as loadDotenv } from "dotenv";

/**
 * 从当前文件向上找 .env。
 *
 * 不能依赖 cwd：`pnpm --filter @syno/server start` 的 cwd 是 apps/server，
 * 而 .env 在仓库根。用文件位置向上找，开发/生产/脚本三种启动方式都能命中。
 */
export function loadEnv(startDir = import.meta.dirname): void {
  let dir = startDir;
  const root = parse(dir).root;
  while (true) {
    const candidate = join(dir, ".env");
    if (existsSync(candidate)) {
      loadDotenv({ path: candidate, quiet: true });
      return;
    }
    if (dir === root) return;
    dir = dirname(dir);
  }
}
