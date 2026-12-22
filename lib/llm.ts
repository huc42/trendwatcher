import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

/**
 * Providers (all server-side, keys never reach the client):
 *  - Search: Tavily (https://api.tavily.com) — returns real URLs; free plan available.
 *  - LLM: any OpenAI-compatible Chat Completions API (Groq by default; also OpenRouter, Gemini, OpenAI).
 */
export class EngineError extends Error {
  constructor(public code: string, message: string, public retryMs?: number) {
    super(message);
  }
}

const env = (k: string) => process.env[k]?.trim() || "";
const LLM_BASE = () => (env("LLM_BASE_URL") || "https://api.groq.com/openai/v1").replace(/\/+$/, "");
const DEFAULT_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];
/** One model or a comma-separated fallback chain, e.g. "openai/gpt-oss-120b,llama-3.3-70b-versatile". */
function modelList() {
  const configured = env("LLM_MODEL").split(",").map((m) => m.trim()).filter(Boolean);
  return configured.length ? [...new Set(configured)] : providerName() === "Groq" ? DEFAULT_MODELS : [];
}
export const LLM_MODEL = () => modelList().join(", ");
export function hasLlmConfig() {
  const url = URL.parse(LLM_BASE());
  return !!url && ["https:", "http:"].includes(url.protocol) && !url.search && !url.hash && modelList().length > 0;
}

export const hasLlmKey = () => !!env("LLM_API_KEY");
export const hasSearchKey = () => !!env("TAVILY_API_KEY");
export const providerName = () => {
  const host = URL.parse(LLM_BASE())?.hostname;
  if (host === "api.groq.com") return "Groq";
  if (host === "openrouter.ai") return "OpenRouter";
  if (host === "generativelanguage.googleapis.com") return "Gemini";
  if (host === "api.openai.com") return "OpenAI";
  return "LLM";
};

/* ---------------- Concurrency limiter (respects free-tier TPM) ---------------- */
function limiter(max: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => queue.push(resolve));
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}
const concurrency = Number(env("LLM_CONCURRENCY"));
const llmSlot = limiter(Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 3);
const searchSlot = limiter(3);

/** Parses retry-after / x-ratelimit-reset-* style values ("2.5s", "1m3s", "12") into ms. */
function retryDelay(res: Response, attempt: number): number {
  const h = res.headers.get("retry-after") ?? res.headers.get("x-ratelimit-reset-tokens") ?? res.headers.get("x-ratelimit-reset-requests");
  if (h) {
    const m = h.match(/^(?:(\d+)m)?(?:([\d.]+)s?)?$/);
    if (m) {
      const ms = (Number(m[1] ?? 0) * 60 + Number(m[2] ?? 0)) * 1000;
      if (ms > 0) return Math.min(ms + 250, 20_000);
    }
  }
  return Math.min(1500 * 2 ** attempt, 12_000);
}

/** Reads the body within the same timeout as the headers. Provider bodies never reach the client. */
async function fetchJson(url: string, init: RequestInit, opts: { timeoutMs: number; retries: number; service: string; signal?: AbortSignal; no429Retry?: boolean }) {
  let lastErr: EngineError | undefined;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    opts.signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(opts.timeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    let res: Response;
    let body: unknown;
    try {
      res = await fetch(url, { ...init, signal, redirect: "error", cache: "no-store" });
      body = await res.json().catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof SyntaxError) return null;
        throw error;
      });
    } catch (e) {
      opts.signal?.throwIfAborted();
      const timedOut = timeout.aborted || (e instanceof Error && e.name === "TimeoutError");
      lastErr = new EngineError(timedOut ? "TIMEOUT" : "NETWORK", timedOut ? `${opts.service}: превышено время ожидания ответа.` : `${opts.service}: сетевая ошибка.`);
      if (attempt < opts.retries) await sleep(1000 * (attempt + 1), undefined, { signal: opts.signal });
      continue;
    }
    if (res.ok) return body;
    const diagnostic = z.object({
      error: z.union([z.string(), z.object({ message: z.string().optional(), code: z.string().optional() })]).optional(),
      detail: z.object({ error: z.string().optional() }).optional(),
    }).safeParse(body);
    const error = diagnostic.data?.error;
    const msg = typeof error === "string" ? error : error?.message ?? diagnostic.data?.detail?.error ?? "";
    if (res.status === 401 || res.status === 403) throw new EngineError("AUTH", `${opts.service} отклонил ключ доступа (${res.status}). Проверьте ключ на сервере.`);
    if (res.status === 432 || res.status === 433 || (res.status === 429 && /per day|\bTPD\b|\bRPD\b|daily|quota/i.test(msg)))
      throw new EngineError("QUOTA", `${opts.service}: исчерпан лимит провайдера.`);
    if (opts.no429Retry && (res.status === 404 || (typeof error === "object" && /^(model_not_found|model_decommissioned)$/.test(error.code ?? ""))))
      throw new EngineError("MODEL_UNAVAILABLE", `${opts.service}: проверьте URL и доступность модели в LLM_MODEL.`);
    if (res.status === 413 || /request too large/i.test(msg)) throw new EngineError("TOO_LARGE", `${opts.service}: запрос слишком большой для лимита модели.`);
    if (res.status === 429 && opts.no429Retry)
      throw new EngineError("RATE_LIMIT", `${opts.service}: превышен лимит запросов, попробуйте через минуту.`, retryDelay(res, 0));
    if (res.status === 429 || res.status >= 500) {
      lastErr = res.status === 429
        ? new EngineError("RATE_LIMIT", `${opts.service}: превышен лимит запросов, попробуйте через минуту.`)
        : new EngineError("API_ERROR", `${opts.service}: временная ошибка сервиса (${res.status}).`);
      if (attempt < opts.retries) await sleep(retryDelay(res, attempt), undefined, { signal: opts.signal });
      continue;
    }
    throw new EngineError("API_ERROR", `${opts.service}: запрос отклонён (HTTP ${res.status}).`);
  }
  throw lastErr ?? new EngineError("API_ERROR", `${opts.service}: неизвестная ошибка.`);
}

/* ---------------- LLM ---------------- */

export async function callModel(opts: CallOpts): Promise<string> {
  if (!hasLlmKey()) throw new EngineError("NO_API_KEY", "На сервере не настроен ключ языковой модели (LLM_API_KEY).");
  // Free tiers limit tokens-per-minute and per-day for EACH model. Rotate through the chain:
  // on a per-minute limit try the next model at once; if every model is busy, wait for the earliest reset.
  const models = modelList();
  if (!hasLlmConfig())
    throw new EngineError("LLM_CONFIG", "Проверьте LLM_BASE_URL и укажите доступную модель в LLM_MODEL.");
  const unavailable = new Map<string, EngineError>();
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, AbortSignal.timeout(120_000)])
    : AbortSignal.timeout(120_000);
  let start = rr++ % models.length; // spread load across models
  let last: unknown;
  while (!signal.aborted) {
    let minWait = Infinity;
    for (let k = 0; k < models.length; k++) {
      const model = models[(start + k) % models.length];
      if (unavailable.has(model)) continue;
      try {
        return await callOne(model, { ...opts, signal });
      } catch (e) {
        last = e;
        if (!(e instanceof EngineError)) throw e;
        if (e.code === "QUOTA" || e.code === "MODEL_UNAVAILABLE") { unavailable.set(model, e); continue; }
        if (e.code === "RATE_LIMIT") { minWait = Math.min(minWait, e.retryMs ?? 5000); continue; }
        throw e;
      }
    }
    if (unavailable.size === models.length) {
      throw [...unavailable.values()].find((e) => e.code === "QUOTA") ?? last;
    }
    await sleep(Math.min(minWait, 20_000), undefined, { signal });
    start = 0;
  }
  signal.throwIfAborted();
  throw last;
}
let rr = 0;

type CallOpts = { instructions: string; input: string; json?: boolean; timeoutMs?: number; maxTokens?: number; reasoning?: "low" | "medium"; signal?: AbortSignal };

/** Keep hidden reasoning short (it counts against free-tier token limits); "medium" only for the clustering step. */
function reasoningParams(model: string, level: "low" | "medium" = "low"): Record<string, unknown> {
  if (/gpt-oss/.test(model)) return { reasoning_effort: level, include_reasoning: false };
  if (/qwen3/.test(model)) return { reasoning_effort: "none" };
  return {};
}

/** Rough token estimate (mixed Cyrillic/Latin JSON ≈ 3 chars/token) — used to fit free-tier TPM caps. */
export const estTokens = (s: string) => Math.ceil(s.length / 3);
const TPM_CAP = () => Number(env("LLM_TPM_CAP")) || 8000;

async function callOne(model: string, opts: CallOpts): Promise<string> {
  if (providerName() !== "Groq") return callOneRaw(model, opts);
  const inputTok = estTokens(opts.instructions) + estTokens(opts.input) + 60;
  // Groq rejects requests whose prompt + max_tokens exceed what is left of the per-minute cap; keep a margin.
  const budget = Math.floor(TPM_CAP() * 0.9) - inputTok;
  const maxTokens = Math.max(1200, Math.min(opts.maxTokens ?? 4096, budget));
  try {
    return await callOneRaw(model, { ...opts, maxTokens });
  } catch (e) {
    // "Request too large" under load means this model's minute window is used up: rotate, don't shrink
    // (shrinking only produces truncated JSON).
    if (e instanceof EngineError && e.code === "TOO_LARGE") {
      throw new EngineError("RATE_LIMIT", e.message, 8000);
    }
    throw e;
  }
}

async function callOneRaw(model: string, opts: CallOpts) {
  return llmSlot(async () => {
    const raw = await fetchJson(
      `${LLM_BASE()}/chat/completions`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env("LLM_API_KEY")}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: opts.instructions },
            { role: "user", content: opts.input },
          ],
          ...(providerName() === "OpenAI"
            ? { max_completion_tokens: opts.maxTokens ?? 4096 }
            : { max_tokens: opts.maxTokens ?? 4096 }),
          ...(opts.json ? { response_format: { type: "json_object" } } : {}),
          ...(providerName() === "Groq" ? reasoningParams(model, opts.reasoning) : {}),
        }),
      },
      { timeoutMs: opts.timeoutMs ?? 50_000, retries: 1, service: `LLM (${providerName()})`, signal: opts.signal, no429Retry: true },
    );
    const data = z.object({
      choices: z.array(z.object({
        message: z.object({ content: z.string().nullable() }),
        finish_reason: z.string().nullish(),
      })).min(1),
    }).safeParse(raw);
    const choice = data.data?.choices[0];
    const text = choice?.message.content?.trim();
    if (choice?.finish_reason === "length") throw new EngineError("BAD_JSON", "Ответ модели обрезан по длине.");
    if (!text) throw new EngineError("BAD_JSON", "Модель вернула пустой или некорректный ответ.");
    return text;
  });
}

/** Extracts the first JSON object/array from model text. */
export function parseJsonLoose(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1] : text;
  const start = body.search(/[[{]/);
  if (start < 0) throw new EngineError("BAD_JSON", "Модель не вернула JSON.");
  const close = body[start] === "{" ? "}" : "]";
  const end = body.lastIndexOf(close);
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new EngineError("BAD_JSON", "Не удалось разобрать JSON-ответ модели.");
  }
}

export async function callJson<T>(opts: Parameters<typeof callModel>[0], validate: (raw: unknown) => T, retries = 1): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i <= retries; i++) {
    try {
      return validate(parseJsonLoose(await callModel({ ...opts, json: true })));
    } catch (e) {
      lastErr = e;
      if (opts.signal?.aborted || (e instanceof EngineError && e.code !== "BAD_JSON")) throw e;
      if (e instanceof Error && ["AbortError", "TimeoutError"].includes(e.name))
        throw new EngineError("TIMEOUT", "Превышено время ожидания языковой модели.");
    }
  }
  if (lastErr instanceof EngineError) throw lastErr;
  throw new EngineError("BAD_JSON", "Ответ модели не прошёл валидацию.");
}

/* ---------------- Search (Tavily) ---------------- */

export interface SearchHit {
  title: string;
  url: string;
  content: string;
  publishedDate: string | null;
  score: number;
}

export async function webSearch(query: string, opts: { startDate: string; endDate: string; topic?: "general" | "news"; maxResults?: number; signal?: AbortSignal }): Promise<SearchHit[]> {
  if (!hasSearchKey()) throw new EngineError("NO_API_KEY", "На сервере не настроен ключ поискового API (TAVILY_API_KEY).");
  return searchSlot(async () => {
    const raw = await fetchJson(
      "https://api.tavily.com/search",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${env("TAVILY_API_KEY")}` },
        body: JSON.stringify({
          query: query.slice(0, 380),
          topic: opts.topic ?? "general",
          search_depth: "basic",
          max_results: opts.maxResults ?? 6,
          start_date: opts.startDate,
          end_date: opts.endDate,
          include_published_date: true,
          include_answer: false,
          include_raw_content: false,
          include_images: false,
        }),
      },
      { timeoutMs: 15_000, retries: 1, service: "Поиск (Tavily)", signal: opts.signal },
    );
    const data = z.object({
      results: z.array(z.object({
        title: z.string().min(1),
        url: z.string().min(1),
        content: z.string().nullish(),
        published_date: z.string().nullish(),
        score: z.number().optional(),
      })),
    }).safeParse(raw);
    if (!data.success) throw new EngineError("BAD_SEARCH_RESPONSE", "Tavily вернул некорректный ответ.");
    return data.data.results.map((r) => ({
      title: r.title, url: r.url, content: r.content ?? "", publishedDate: r.published_date ?? null, score: r.score ?? 0,
    }));
  });
}
