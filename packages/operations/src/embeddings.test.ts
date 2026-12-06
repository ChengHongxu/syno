import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { AppError } from "@syno/shared";
import {
  RRF_K,
  computeRrfScore,
  createEmbeddingProvider,
  formatPgVectorLiteral,
  loadEmbeddingConfig,
} from "./embeddings.js";

async function withHttpServer(
  handler: (req: IncomingMessage, body: unknown, res: ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => {
      let body: unknown = null;
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      handler(req, body, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("computeRrfScore 按照 RRF(k=60) 正确融合与单调递减", () => {
  assert.equal(RRF_K, 60);
  assert.equal(computeRrfScore(null, null), 0);
  assert.equal(computeRrfScore(0, -1), 0);
  assert.equal(computeRrfScore(1, null), 1 / 61);
  assert.equal(computeRrfScore(null, 1), 1 / 61);
  assert.equal(computeRrfScore(1, 1), 2 / 61);
  assert.ok(computeRrfScore(1, 1) > computeRrfScore(1, null));
  assert.ok(computeRrfScore(1, 5) > computeRrfScore(2, 5));
});

test("formatPgVectorLiteral 格式化合法向量并拒绝空/非有限值", () => {
  assert.equal(formatPgVectorLiteral([0.1, -0.5, 1]), "[0.1,-0.5,1]");
  assert.throws(
    () => formatPgVectorLiteral([]),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );
  assert.throws(
    () => formatPgVectorLiteral([0.1, Number.NaN]),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );
  assert.throws(
    () => formatPgVectorLiteral([Number.POSITIVE_INFINITY]),
    (err: unknown) => err instanceof AppError && err.code === "bad_request",
  );
});

test("loadEmbeddingConfig 解析默认/OpenAI/Ollama 配置与边界夹紧", () => {
  const def = loadEmbeddingConfig({});
  assert.equal(def.provider, "none");
  assert.equal(def.baseUrl, "");
  assert.equal(def.model, "");
  assert.equal(def.timeoutMs, 8000);
  assert.equal(def.syncIntervalMs, 5000);
  assert.equal(createEmbeddingProvider(def), null);

  const openai = loadEmbeddingConfig({
    SYNO_EMBEDDING_PROVIDER: "OPENAI",
    SYNO_EMBEDDING_BASE_URL: "https://example.test/v1///",
    SYNO_EMBEDDING_API_KEY: "k-test",
    SYNO_EMBEDDING_TIMEOUT_MS: "999999",
    SYNO_EMBEDDING_SYNC_INTERVAL_MS: "100",
  });
  assert.equal(openai.provider, "openai");
  assert.equal(openai.baseUrl, "https://example.test/v1");
  assert.equal(openai.model, "text-embedding-3-small");
  assert.equal(openai.timeoutMs, 60_000);
  assert.equal(openai.syncIntervalMs, 5000);

  const ollama = loadEmbeddingConfig({ SYNO_EMBEDDING_PROVIDER: "ollama" });
  assert.equal(ollama.provider, "ollama");
  assert.equal(ollama.baseUrl, "http://127.0.0.1:11434");
  assert.equal(ollama.model, "nomic-embed-text");
});

test("OpenAI-compatible provider 发送 Bearer 鉴权并按 index 恢复向量顺序", async () => {
  let seenAuth: string | undefined;
  let seenPath: string | undefined;
  let seenBody: unknown;

  await withHttpServer(
    (req, body, res) => {
      seenAuth = req.headers.authorization;
      seenPath = req.url;
      seenBody = body;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { index: 1, embedding: [0, 1, 0] },
            { index: 0, embedding: [1, 0, 0] },
          ],
        }),
      );
    },
    async (baseUrl) => {
      const provider = createEmbeddingProvider({
        provider: "openai",
        baseUrl,
        apiKey: "secret-key",
        model: "embed-test",
        timeoutMs: 3000,
        syncIntervalMs: 5000,
      });
      assert.ok(provider);
      const out = await provider.embed(["first", "second"]);
      assert.equal(seenPath, "/embeddings");
      assert.equal(seenAuth, "Bearer secret-key");
      assert.deepEqual(seenBody, { model: "embed-test", input: ["first", "second"] });
      assert.deepEqual(out, [
        [1, 0, 0],
        [0, 1, 0],
      ]);
    },
  );
});

test("Ollama provider 支持 /api/embed 批量与 404 平滑降级 /api/embeddings", async () => {
  // 1. 新版批量端点
  await withHttpServer(
    (req, body, res) => {
      assert.equal(req.url, "/api/embed");
      assert.deepEqual(body, { model: "nomic-embed-text", input: ["a", "b"] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          embeddings: [
            [0.9, 0.1],
            [0.2, 0.8],
          ],
        }),
      );
    },
    async (baseUrl) => {
      const provider = createEmbeddingProvider({
        provider: "ollama",
        baseUrl,
        apiKey: "",
        model: "nomic-embed-text",
        timeoutMs: 3000,
        syncIntervalMs: 5000,
      });
      assert.ok(provider);
      const out = await provider.embed(["a", "b"]);
      assert.deepEqual(out, [
        [0.9, 0.1],
        [0.2, 0.8],
      ]);
    },
  );

  // 2. /api/embed 返回 404 时逐条回退 /api/embeddings
  const calls: string[] = [];
  await withHttpServer(
    (req, body, res) => {
      calls.push(req.url ?? "");
      if (req.url === "/api/embed") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
        return;
      }
      if (req.url === "/api/embeddings") {
        const prompt = (body as { prompt?: string }).prompt;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            embedding: prompt === "alpha" ? [1, 0] : [0, 1],
          }),
        );
        return;
      }
      res.writeHead(500).end();
    },
    async (baseUrl) => {
      const provider = createEmbeddingProvider({
        provider: "ollama",
        baseUrl,
        apiKey: "",
        model: "nomic-embed-text",
        timeoutMs: 3000,
        syncIntervalMs: 5000,
      });
      assert.ok(provider);
      const out = await provider.embed(["alpha", "beta"]);
      assert.deepEqual(calls, ["/api/embed", "/api/embeddings", "/api/embeddings"]);
      assert.deepEqual(out, [
        [1, 0],
        [0, 1],
      ]);
    },
  );
});

test("Embedding provider 响应 AbortSignal 预取消与请求中断", async () => {
  let hits = 0;
  let heldTimer: NodeJS.Timeout | null = null;
  await withHttpServer(
    (_req, _body, res) => {
      hits += 1;
      heldTimer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0] }] }));
        }
      }, 2000);
    },
    async (baseUrl) => {
      try {
        const provider = createEmbeddingProvider({
          provider: "openai",
          baseUrl,
          apiKey: "",
          model: "embed-test",
          timeoutMs: 5000,
          syncIntervalMs: 5000,
        });
        assert.ok(provider);

        // 1. 已触发的 AbortSignal 不应发 HTTP 请求
        const preAborted = new AbortController();
        preAborted.abort(new AppError("cancelled", "预取消"));
        await assert.rejects(
          () => provider.embed(["hello"], { signal: preAborted.signal }),
          (err: unknown) => err instanceof AppError && err.code === "cancelled",
        );
        assert.equal(hits, 0);

        // 2. 请求进行中触发 AbortSignal 应立即以 cancelled 中断
        const inflightAc = new AbortController();
        setTimeout(() => inflightAc.abort(new AppError("cancelled", "请求中取消")), 40);
        await assert.rejects(
          () => provider.embed(["hello"], { signal: inflightAc.signal }),
          (err: unknown) => err instanceof AppError && err.code === "cancelled",
        );
        assert.equal(hits, 1);
      } finally {
        if (heldTimer) clearTimeout(heldTimer);
      }
    },
  );
});
