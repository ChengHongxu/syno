import "dotenv/config";
import { ulid } from "@syno/shared";
import { createPool, withWorkspaceClient } from "@syno/db";
import { syncEffectiveAccessForPrincipal } from "@syno/operations";
import { mintToken } from "../apps/server/src/auth.js";

/**
 * 首次初始化：建工作空间、一个人类 owner、一个 Agent、一个空间、若干授权，并打印两枚 PAT。
 * PAT 只在这一次输出，库里只有哈希。真实产品里这一步是注册流程 + Agent 安装向导。
 */
const url = process.env.DATABASE_URL;
if (!url) {
  console.error("缺少 DATABASE_URL");
  process.exit(1);
}

const pool = createPool(url);
const WS = ulid();
const HUMAN = ulid();
const AGENT = ulid();
const SPACE = ulid();

const humanTok = mintToken();
const agentTok = mintToken();

try {
  await withWorkspaceClient(pool, WS, async (c) => {
    await c.query("insert into workspaces (id, slug, name) values ($1,$2,$3)", [
      WS,
      "syno",
      "同知",
    ]);

    await c.query(
      `insert into principals (id, workspace_id, kind, handle, display_name, email)
       values ($1,$2,'human',$3,$4,$5)`,
      [HUMAN, WS, "cheng", "Cheng", "cheng@example.com"],
    );

    // Agent：有 owner、有类型、初始信任等级 0、初始只读
    await c.query(
      `insert into principals (id, workspace_id, kind, handle, display_name, owner_id, agent_kind, trust_level)
       values ($1,$2,'agent','pi','Pi', $3, 'pi', 0)`,
      [AGENT, WS, HUMAN],
    );

    await c.query(
      `insert into credentials (id, principal_id, kind, label, token_hash)
       values ($1,$2,'pat','bootstrap-human',$3), ($4,$5,'pat','bootstrap-agent',$6)`,
      [ulid(), HUMAN, humanTok.hash, ulid(), AGENT, agentTok.hash],
    );

    await c.query(
      `insert into spaces (id, workspace_id, name, sort_key, created_by)
       values ($1,$2,'笔记','V',$3)`,
      [SPACE, WS, HUMAN],
    );

    // 人类是工作空间与空间的双重 owner；Agent 在该空间得到 editor（演示 M0 全链路）
    await c.query(
      `insert into grants (id, workspace_id, subject, relation, object, granted_by)
       values
         ($1,$2,$3,'owner','workspace:'||$2,$3),
         ($4,$2,$3,'owner','space:'||$5,$3),
         ($6,$2,$7,'editor','space:'||$5,$3)`,
      [ulid(), WS, `principal:${HUMAN}`, ulid(), SPACE, ulid(), `principal:${AGENT}`],
    );

    await syncEffectiveAccessForPrincipal(c, WS, HUMAN);
    await syncEffectiveAccessForPrincipal(c, WS, AGENT);
  });

  console.log("");
  console.log("工作空间:", WS);
  console.log("空间 Notes:", SPACE);
  console.log("");
  console.log("人类 PAT  :", humanTok.token);
  console.log("Agent PAT :", agentTok.token, "  (Pi, owner=Cheng, trust=0)");
  console.log("");
  console.log("把这两个值写进 .env.local / 你的 secret manager，只显示这一次。");
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await pool.end();
}
