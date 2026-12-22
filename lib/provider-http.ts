import "server-only";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

export class EngineError extends Error {
  constructor(public code: string, message: string, public retryMs?: number) {
    super(message);
  }
}

export function limiter(max: number) {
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
export async function fetchJson(url: string, init: RequestInit, opts: { timeoutMs: number; retries: number; service: string; signal?: AbortSignal; no429Retry?: boolean; onRemainingRequests?: (value: number) => void }) {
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
    if (res.ok) {
      const remaining = res.headers.get("x-ratelimit-remaining-requests");
      if (remaining && /^\d{1,9}$/.test(remaining)) opts.onRemainingRequests?.(Number(remaining));
      return body;
    }
    const diagnostic = z.object({
      error: z.union([z.string(), z.object({ message: z.string().optional(), code: z.string().optional() })]).optional(),
      detail: z.object({ error: z.string().optional() }).optional(),
    }).safeParse(body);
    const error = diagnostic.data?.error;
    const msg = typeof error === "string" ? error : error?.message ?? diagnostic.data?.detail?.error ?? "";
    if (res.status === 401 || res.status === 403) throw new EngineError("AUTH", `${opts.service} отклонил ключ доступа (${res.status}). Проверьте ключ на сервере.`);
    if (res.status === 400 && opts.no429Retry && typeof error === "object" && error.code === "json_validate_failed")
      throw new EngineError("BAD_JSON", "Провайдер отклонил невалидный JSON модели.");
    if (res.status === 402 || res.status === 432 || res.status === 433 || (res.status === 429 && /per day|\bTPD\b|\bRPD\b|daily|quota/i.test(msg)))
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
