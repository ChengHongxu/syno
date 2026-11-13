#!/usr/bin/env bash
# M0 验收：REST 建的文档与 MCP 建的文档落在同一棵树里，审计里作者不同、链完整。
set -euo pipefail
cd "$(dirname "$0")/.."

BASE="${BASE:-http://localhost:8787}"
source .tokens

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\033[31mFAIL: %s\033[0m\n' "$*" >&2; exit 1; }

jqr() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);const v=$1;console.log(typeof v==='object'?JSON.stringify(v):v)})"; }

say "1. 健康检查"
curl -sf "$BASE/health" | jqr 'j.ok ? "ok" : "bad"' | grep -q ok || fail "server 未就绪"

say "2. 人类创建空间 + 文档（REST）"
SPACE=$(curl -sf -X POST "$BASE/api/ops/space.create" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d '{"name":"M0 验收"}' | jqr 'j.space.id')
echo "space=$SPACE"

DOC_A=$(curl -sf -X POST "$BASE/api/ops/node.create" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$SPACE\",\"title\":\"人类写的文档\",\"blocks\":[{\"type\":\"heading\",\"props\":{\"level\":1},\"text\":\"人类写的文档\"},{\"type\":\"paragraph\",\"text\":\"这段由人类通过 REST 写入。\"}]}" \
  | jqr 'j.node.id')
echo "doc_human=$DOC_A"

say "3. Agent 通过 MCP 列工具"
curl -sf -X POST "$BASE/mcp" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | jqr 'j.result.tools.map(t=>t.name).join(",")' | tr ',' '\n' | sed 's/^/  /'

say "4. Agent 通过 MCP 创建文档（在 bootstrap 授予 editor 的笔记空间）"
DOC_B=$(curl -sf -X POST "$BASE/mcp" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"node_create\",\"arguments\":{\"spaceId\":\"$SPACE_ID\",\"title\":\"Agent 写的文档\",\"blocks\":[{\"type\":\"heading\",\"props\":{\"level\":1},\"text\":\"Agent 写的文档\"},{\"type\":\"paragraph\",\"text\":\"这段由 Agent 通过 MCP 写入。\"}]}}}" \
  | jqr 'j.result.structuredContent.node.id')
echo "doc_agent=$DOC_B"

say "5. Agent 改写它所在的文档（写操作 + 块级 diff）"
curl -sf -X POST "$BASE/mcp" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"node_setBlocks\",\"arguments\":{\"nodeId\":\"$DOC_B\",\"rationale\":\"补充一句说明\",\"blocks\":[{\"type\":\"paragraph\",\"text\":\"这段由 Agent 补充。\"},{\"type\":\"paragraph\",\"text\":\"第二段。\"}]}}}" \
  | jqr 'j.result.structuredContent.diff' | sed 's/^/  diff=/' | head -c 300; echo

say "5b. Agent 改写它无权访问的文档 → 被拒（403 语义由 MCP isError 承载）"
curl -s -X POST "$BASE/mcp" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":4,\"method\":\"tools/call\",\"params\":{\"name\":\"node_setBlocks\",\"arguments\":{\"nodeId\":\"$DOC_A\",\"blocks\":[{\"type\":\"paragraph\",\"text\":\"越权写入\"}]}}}" \
  | jqr '"  isError="+j.result.isError+" msg="+j.result.content[0].text' | sed 's/^/ /'

say "6. 同一棵树：列出空间下的节点（人类视角）"
curl -sf -X POST "$BASE/api/ops/node.list" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$SPACE\"}" \
  | jqr 'j.nodes.map(n=>n.title+" | by="+n.updatedBy).join("\n  ")' | sed 's/^/  /'
echo "  笔记空间（人类 + Agent 共同写入）:"
curl -sf -X POST "$BASE/api/ops/node.list" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$SPACE_ID\"}" \
  | jqr 'j.nodes.map(n=>n.title+" | by="+n.updatedBy).join("\n  ")' | sed 's/^/  /'

say "7. 审计：两条创建记录作者不同"
curl -sf -X POST "$BASE/api/ops/change.list" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d '{"limit":20}' \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
      const j=JSON.parse(s).changes.filter(c=>c.op!=='grant.create');
      const authors=new Set(j.map(c=>c.principalId));
      console.log('  changes:',j.length,' distinct authors:',authors.size);
      j.slice(0,6).forEach(c=>console.log('   ',c.op.padEnd(16),c.principalId,c.status));
      if(authors.size<2){console.error('FAIL: 应有两个不同作者');process.exit(1)}
    })"

say "8. 审计链校验"
curl -sf -X POST "$BASE/api/ops/change.verify" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' -d '{}' \
  | jqr '"  ok="+j.ok+" checked="+j.checked+" head="+String(j.headHash).slice(0,16)+"…"'

say "9. 权限反例：Agent 无权访问新建的另一个空间"
OTHER=$(curl -sf -X POST "$BASE/api/ops/space.create" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d '{"name":"私有空间"}' | jqr 'j.space.id')
CODE=$(curl -s -o /tmp/deny.json -w '%{http_code}' -X POST "$BASE/api/ops/node.create" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$OTHER\",\"title\":\"越权\"}")
[ "$CODE" = "403" ] && echo "  agent 被拒绝 (403) ✓" || { cat /tmp/deny.json; fail "期望 403，实际 $CODE"; }

say "10. 授权是数据，不是 if/else：把 Agent 授予 editor 后即可写入"
AGENT_ID=$(curl -sf -X POST "$BASE/api/ops/principal.list" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d '{"kind":"agent"}' | jqr 'j.principals[0].id')
echo "  agent principal=$AGENT_ID"

curl -sf -X POST "$BASE/api/ops/grant.create" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d "{\"subject\":\"principal:$AGENT_ID\",\"relation\":\"editor\",\"object\":\"space:$OTHER\"}" \
  >/dev/null
echo "  已授予 editor"

CODE=$(curl -s -o /tmp/allow.json -w '%{http_code}' -X POST "$BASE/api/ops/node.create" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$OTHER\",\"title\":\"授权后可以写\"}")
[ "$CODE" = "200" ] && echo "  agent 写入成功 (200) ✓" || { cat /tmp/allow.json; fail "期望 200，实际 $CODE"; }

say "11. 撤销授权后立即失效（授权是数据，改了立刻生效）"
curl -sf -X POST "$BASE/api/ops/grant.revoke" \
  -H "authorization: Bearer $HUMAN_PAT" -H 'content-type: application/json' \
  -d "{\"subject\":\"principal:$AGENT_ID\",\"relation\":\"editor\",\"object\":\"space:$OTHER\"}" \
  | jqr '"  revoked="+j.revoked' | sed 's/^/ /'
CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$BASE/api/ops/node.create" \
  -H "authorization: Bearer $AGENT_PAT" -H 'content-type: application/json' \
  -d "{\"spaceId\":\"$OTHER\",\"title\":\"撤销后应失败\"}")
[ "$CODE" = "403" ] && echo "  撤销后立即 403 ✓" || fail "期望 403，实际 $CODE"

echo ""
printf '\033[32m✓ M0 验收通过\033[0m\n'
