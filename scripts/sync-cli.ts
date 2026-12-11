/**
 * Authenticated HTTPS/PAT Incremental Local Sync CLI for Syno.
 *
 * Usage:
 *   tsx scripts/sync-cli.ts --url https://syno.example.com --token syno_pat_... --dir ./vault
 *   SYNO_URL=https://syno.example.com SYNO_TOKEN=syno_pat_... tsx scripts/sync-cli.ts --dir ./vault
 *   tsx scripts/sync-cli.ts --space 01J... --dir ./vault
 *   tsx scripts/sync-cli.ts --propose --dir ./vault
 *   tsx scripts/sync-cli.ts --watch --interval 5000 --dir ./vault
 */
import "dotenv/config";
import { resolve } from "node:path";
import {
  createHttpSyncTransport,
  proposeRemoteWorkspaceChanges,
  pullRemoteWorkspace,
} from "@syno/sync";

export interface SyncCliOptions {
  url: string;
  token: string;
  dir: string;
  space?: string;
  propose: boolean;
  watch: boolean;
  intervalMs: number;
  help: boolean;
}

export function parseSyncCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): SyncCliOptions {
  const valueOf = (flag: string): string | undefined => {
    const eqPrefix = `${flag}=`;
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === flag) return argv[i + 1];
      if (arg.startsWith(eqPrefix)) return arg.slice(eqPrefix.length);
    }
    return undefined;
  };

  const help = argv.includes("--help") || argv.includes("-h");
  const url = (valueOf("--url") ?? env["SYNO_URL"] ?? "").trim();
  const token = (valueOf("--token") ?? env["SYNO_TOKEN"] ?? "").trim();
  const dir = (valueOf("--dir") ?? "./vault").trim() || "./vault";
  const space = valueOf("--space")?.trim() || undefined;
  const propose = argv.includes("--propose");
  const watch = argv.includes("--watch");
  const rawInterval = valueOf("--interval");
  const parsedInterval = rawInterval ? Number(rawInterval) : 5000;
  const intervalMs =
    Number.isFinite(parsedInterval) && parsedInterval >= 500 ? Math.trunc(parsedInterval) : 5000;

  return { url, token, dir, space, propose, watch, intervalMs, help };
}

function printHelp(): void {
  console.log(
    [
      "Syno Authenticated Incremental Local Sync CLI (HTTPS/PAT)",
      "",
      "Options:",
      "  --url <url>        Syno server URL (or env SYNO_URL)",
      "  --token <token>    Syno PAT or short-lived OAuth token (or env SYNO_TOKEN)",
      "  --dir <path>       Target local vault directory (default: ./vault)",
      "  --space <spaceId>  Sync only the specified space ID",
      "  --propose          Scan local edits/new nested .md files and submit Syno Proposals",
      "  --watch            Continuously poll and incrementally sync changes",
      "  --interval <ms>    Polling interval in ms for --watch (default: 5000, min: 500)",
      "  -h, --help         Show this help message",
    ].join("\n"),
  );
}

async function runPull(
  opts: SyncCliOptions,
  transport: ReturnType<typeof createHttpSyncTransport>,
): Promise<void> {
  const res = await pullRemoteWorkspace(transport, opts.dir, {
    spaceId: opts.space,
    preserveExternalEdits: true,
  });

  if (res.spaces.length === 0) {
    console.log("没有可同步的空间（请检查权限或 --space 参数）。");
    return;
  }

  for (const s of res.spaces) {
    const r = s.result;
    const modeTag = r.incremental ? "增量" : "全量";
    for (const path of r.externalModified) console.log(`[${s.spaceName}] 已保留本地修改 ${path}`);
    const extHint =
      r.externalModified.length > 0
        ? `，保留 ${r.externalModified.length} 个本地修改（运行 --propose 提交提案）`
        : "";
    console.log(
      `[${s.spaceName}] (${modeTag}) 写入 ${r.written} / 跳过 ${r.skipped} / 清理 ${r.removed} / 拉取节点 ${r.fetchedNodes} → ${r.root}${extHint}`,
    );
  }
}

async function runPropose(
  opts: SyncCliOptions,
  transport: ReturnType<typeof createHttpSyncTransport>,
): Promise<void> {
  const res = await proposeRemoteWorkspaceChanges(transport, opts.dir, {
    spaceId: opts.space,
    ...(opts.watch ? { onFileError: (path: string, error: Error) => {
      console.error(`[sync:watch] 跳过 ${path} 的提案提交，保留本地文件。${error.message}`);
    } } : {}),
  });

  let total = 0;
  for (const s of res) {
    for (const p of s.proposals) {
      total++;
      console.log(
        `[${s.spaceName}] 已提交提案 ${p.proposalId}：${p.relPath}（${p.kind === "create" ? "新建" : "更新"} ${p.nodeType}，操作：${p.ops.join(", ")}）`,
      );
    }
  }
  console.log(`本地提案扫描完成：共提交 ${total} 条待审提案。`);
}

async function main(): Promise<void> {
  const opts = parseSyncCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }
  if (!opts.url) {
    console.error("错误：缺少 --url 或环境变量 SYNO_URL");
    process.exit(1);
  }
  if (!opts.token) {
    console.error("错误：缺少 --token 或环境变量 SYNO_TOKEN");
    process.exit(1);
  }

  const transport = createHttpSyncTransport({
    baseUrl: opts.url,
    token: opts.token,
  });

  if (opts.propose && !opts.watch) {
    await runPropose(opts, transport);
    return;
  }

  if (!opts.watch) {
    await runPull(opts, transport);
    return;
  }

  console.log(
    `[sync:watch] 正在通过 HTTPS 持续增量同步至 ${resolve(opts.dir)}（间隔 ${opts.intervalMs}ms，按 Ctrl+C 停止）…`,
  );
  const sync = async () => {
    await runPull(opts, transport);
    if (opts.propose) await runPropose(opts, transport);
  };
  await sync();

  let running = false;
  await new Promise<void>((resolveStop) => {
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        await sync();
      } catch (err) {
        console.error("[sync:watch] 同步出错:", err instanceof Error ? err.message : err);
      } finally {
        running = false;
      }
    }, opts.intervalMs);

    const stop = () => {
      clearInterval(timer);
      resolveStop();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]).endsWith("sync-cli.ts");

if (isDirectEntry) {
  main().catch((err) => {
    console.error("[syno-sync] 执行失败:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
