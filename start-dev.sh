#!/bin/bash
# Syno 开发环境启动脚本

cd ~/Workspace/syno

echo "启动数据库..."
docker compose up -d postgres
sleep 3

echo "启动后端服务（端口 8787）..."
pnpm --filter @syno/server dev > /tmp/syno-server.log 2>&1 &
BACKEND_PID=$!
sleep 5

echo "启动前端服务（端口 5173，监听 0.0.0.0）..."
cd apps/web && npx vite --host 0.0.0.0 > /tmp/syno-web.log 2>&1 &
FRONTEND_PID=$!
cd ..

echo ""
echo "✓ 服务已启动"
echo "  数据库: localhost:55432"
echo "  后端API: http://localhost:8787"
echo "  前端: http://localhost:5173"
echo ""
echo "  后端PID: $BACKEND_PID"
echo "  前端PID: $FRONTEND_PID"
echo ""
echo "登录 Token: 见仓库根的 .tokens（HUMAN_PAT=…）"
echo ""
echo "查看日志："
echo "  tail -f /tmp/syno-server.log"
echo "  tail -f /tmp/syno-web.log"
