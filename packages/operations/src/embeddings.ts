import { AppError } from "@syno/shared";
import type { EmbeddingProviderLike } from "./types.js";

export type EmbeddingProviderKind = "none" | "openai" | "ollama";

export interface EmbeddingConfig {
  provider: EmbeddingProviderKind;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  syncIntervalMs: number;
}

export const RRF_K = 60;

/** 从环境变量读取向量化配置；默认 none 保持零外部依赖与纯关键词降级 */
export function loadEmbeddingConfig(env: NodeJS.ProcessEnv = process.env): EmbeddingConfig {
  const rawProvider = String(env.SYNO_EMBEDDING_PROVIDER ?? "none").trim().toLowerCase();
  const provider: EmbeddingProviderKind =
    rawProvider === "openai" || rawProvider === "ollama" ? rawProvider : "none";

  const defaultBaseUrl =
    provider === "openai"
      ? "https://api.openai.com/v1"
      : provider === "ollama"
        ? "http://127.0.0.1:11434"
        : "";
  const defaultModel =
    provider === "openai"
      ? "text-embedding-3-small"
      : provider === "ollama"
        ? "nomic-embed-text"
        : "";

  const baseUrl = String(env.SYNO_EMBEDDING_BASE_URL ?? defaultBaseUrl).trim().replace(/\/+$/, "");
  const apiKey = String(env.SYNO_EMBEDDING_API_KEY ?? "").trim();
  const model = String(env.SYNO_EMBEDDING_MODEL ?? defaultModel).trim();
  const rawTimeout = Number(env.SYNO_EMBEDDING_TIMEOUT_MS ?? 8000);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.min(rawTimeout, 60_000) : 8000;
  const rawInterval = Number(env.SYNO_EMBEDDING_SYNC_INTERVAL_MS ?? 5000);
  const syncIntervalMs =
    Number.isFinite(rawInterval) && rawInterval >= 500 ? rawInterval : 5000;

  return { provider, baseUrl, apiKey, model, timeoutMs, syncIntervalMs };
}

/** 计算 Reciprocal Rank Fusion 分数（k 默认 60，1-indexed 排名；null 表示未在该路召回） */
export function computeRrfScore(
  lexRank: number | null | undefined,
  vecRank: number | null | undefined,
  k = RRF_K,
): number {
  const lexPart = typeof lexRank === "number" && lexRank >= 1 ? 1 / (k + lexRank) : 0;
  const vecPart = typeof vecRank === "number" && vecRank >= 1 ? 1 / (k + vecRank) : 0;
  return lexPart + vecPart;
}

/** 将数值向量格式化为 pgvector 字面量 `[v1,v2,...]` */
export function formatPgVectorLiteral(vec: readonly number[]): string {
  if (!Array.isArray(vec) || vec.length === 0) {
    throw new AppError("bad_request", "向量不能为空");
  }
  const normalized = vec.map((v) => {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new AppError("bad_request", "向量包含非法非有限数值");
    }
    return String(v);
  });
  return `[${normalized.join(",")}]`;
}

function validateEmbeddingMatrix(vectors: unknown, expectedCount: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(`向量返回数量不匹配：预期 ${expectedCount}，实际 ${Array.isArray(vectors) ? vectors.length : 0}`);
  }
  return vectors.map((vec) => {
    if (!Array.isArray(vec) || vec.length === 0) {
      throw new Error("返回了空向量");
    }
    return vec.map((n) => {
      if (typeof n !== "number" || !Number.isFinite(n)) {
        throw new Error("向量包含非法数值");
      }
      return n;
    });
  });
}

async function fetchJsonWithAbort(
  url: string,
  init: RequestInit,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<{ status: number; ok: boolean; json: unknown; text: string }> {
  if (opts?.signal?.aborted) {
    throw new AppError("cancelled", "请求已取消");
  }
  const ac = new AbortController();
  let timedOut = false;
  let callerCancelled = false;

  const onCallerAbort = () => {
    callerCancelled = true;
    ac.abort(opts?.signal?.reason);
  };
  opts?.signal?.addEventListener("abort", onCallerAbort, { once: true });

  const timeoutMs = opts?.timeoutMs ?? 8000;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new Error("embedding request timeout"));
  }, timeoutMs);

  try {
    const res = await fetch(url, { ...init, signal: ac.signal });
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, ok: res.ok, json, text };
  } catch (err) {
    if (callerCancelled || opts?.signal?.aborted) {
      throw new AppError("cancelled", "请求已取消");
    }
    if (timedOut) {
      throw new Error(`Embedding 请求超时 (${timeoutMs}ms)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    opts?.signal?.removeEventListener("abort", onCallerAbort);
  }
}

/** 构造 OpenAI-compatible 或 Ollama 向量提供器；provider 为 none 或配置不完整时返回 null */
export function createEmbeddingProvider(cfg: EmbeddingConfig): EmbeddingProviderLike | null {
  if (cfg.provider === "none" || !cfg.baseUrl || !cfg.model) return null;

  if (cfg.provider === "openai") {
    const endpoint = `${cfg.baseUrl}/embeddings`;
    return {
      model: cfg.model,
      async embed(texts, opts) {
        if (texts.length === 0) return [];
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
        const res = await fetchJsonWithAbort(
          endpoint,
          {
            method: "POST",
            headers,
            body: JSON.stringify({ model: cfg.model, input: texts }),
          },
          { signal: opts?.signal, timeoutMs: opts?.timeoutMs ?? cfg.timeoutMs },
        );
        if (!res.ok) {
          throw new Error(`OpenAI Embedding 请求失败 (${res.status}): ${res.text.slice(0, 200)}`);
        }
        const data = (res.json as { data?: Array<{ index?: number; embedding?: unknown }> } | null)?.data;
        if (!Array.isArray(data)) {
          throw new Error("OpenAI Embedding 响应缺少 data 数组");
        }
        const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        return validateEmbeddingMatrix(
          sorted.map((d) => d.embedding),
          texts.length,
        );
      },
    };
  }

  // Ollama: 优先 /api/embed (批量)，404 时平滑降级到 /api/embeddings (单条顺序请求)
  const embedEndpoint = `${cfg.baseUrl}/api/embed`;
  const legacyEndpoint = `${cfg.baseUrl}/api/embeddings`;
  return {
    model: cfg.model,
    async embed(texts, opts) {
      if (texts.length === 0) return [];
      const timeoutMs = opts?.timeoutMs ?? cfg.timeoutMs;
      const res = await fetchJsonWithAbort(
        embedEndpoint,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: cfg.model, input: texts }),
        },
        { signal: opts?.signal, timeoutMs },
      );
      if (res.ok) {
        const embeddings = (res.json as { embeddings?: unknown } | null)?.embeddings;
        return validateEmbeddingMatrix(embeddings, texts.length);
      }
      if (res.status !== 404) {
        throw new Error(`Ollama Embedding 请求失败 (${res.status}): ${res.text.slice(0, 200)}`);
      }
      const out: number[][] = [];
      for (const prompt of texts) {
        const legacyRes = await fetchJsonWithAbort(
          legacyEndpoint,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: cfg.model, prompt }),
          },
          { signal: opts?.signal, timeoutMs },
        );
        if (!legacyRes.ok) {
          throw new Error(`Ollama 旧版 Embedding 请求失败 (${legacyRes.status}): ${legacyRes.text.slice(0, 200)}`);
        }
        const single = (legacyRes.json as { embedding?: unknown } | null)?.embedding;
        const [parsed] = validateEmbeddingMatrix([single], 1);
        out.push(parsed!);
      }
      return out;
    },
  };
}
