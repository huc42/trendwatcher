import { NextResponse } from "next/server";
import { runResearch } from "@/lib/engine";
import { EngineError, hasLlmKey, hasLlmConfig } from "@/lib/llm";
import { configuredSearchProviders } from "@/lib/search";
import { acquireResearch, clientIp, corsHeaders, preflight } from "@/lib/guard";
import { ResearchInputSchema, type ResearchEvent } from "@/lib/types";
import { readLiveRequest } from "@/lib/live";

export const dynamic = "force-dynamic";
export const maxDuration = 300;
export const OPTIONS = preflight;

export async function POST(req: Request) {
  const cors = corsHeaders(req);
  const request = await readLiveRequest(req, 16 * 1024);
  if (request instanceof Response) return request;
  const parsed = ResearchInputSchema.safeParse(request.body);
  if (!parsed.success)
    return NextResponse.json({ code: "INVALID_INPUT", message: parsed.error.issues.map((i) => i.message).join("; ") }, { status: 400, headers: cors });
  let providers;
  try { providers = configuredSearchProviders(); }
  catch {
    return NextResponse.json({ code: "SEARCH_CONFIG", message: "Проверьте настройку SEARCH_PROVIDERS." }, { status: 503, headers: cors });
  }
  if (!hasLlmKey() || !providers.length)
    return NextResponse.json(
      { code: "NO_API_KEY", message: "Сервис реального поиска не настроен владельцем приложения (нет ключа поиска или языковой модели). Демо-исследование доступно отдельной кнопкой." },
      { status: 503, headers: cors },
    );
  if (!hasLlmConfig())
    return NextResponse.json({ code: "LLM_CONFIG", message: "Проверьте LLM_BASE_URL и укажите доступную модель в LLM_MODEL." }, { status: 503, headers: cors });
  const g = acquireResearch(clientIp(req));
  if (!g.ok)
    return NextResponse.json({ code: g.code, message: g.message }, { status: g.status, headers: { ...cors, ...(g.retryAfterSec ? { "Retry-After": String(g.retryAfterSec) } : {}) } });

  const encoder = new TextEncoder();
  const connection = new AbortController();
  const deadline = AbortSignal.timeout(270_000);
  const signal = AbortSignal.any([req.signal, deadline, connection.signal]);
  const started = Date.now();
  const metrics = { searches: 0, searchFailures: 0, modelResponses: 0, knownTokens: 0, missingUsage: 0 };
  let outcome = "cancelled";
  const stream = new ReadableStream({
    cancel() {
      connection.abort();
    },
    async start(controller) {
      const emit = (e: ResearchEvent) => {
        if (connection.signal.aborted || req.signal.aborted) return;
        try {
          controller.enqueue(encoder.encode(JSON.stringify(e) + "\n"));
        } catch {
          /* client disconnected */
        }
      };
      // Keep-alive so proxies don't drop a quiet stream during long model calls.
      const ping = setInterval(() => emit({ type: "ping" }), 15_000);
      try {
        const research = await runResearch(parsed.data, emit, signal, {
          providers,
          russianMarket: true,
          researchOnly: true,
          onSearch: ({ error }) => {
            metrics.searches++;
            if (error) metrics.searchFailures++;
          },
          onUsage: ({ inputTokens, outputTokens }) => {
            metrics.modelResponses++;
            if (inputTokens === null || outputTokens === null) metrics.missingUsage++;
            metrics.knownTokens += (inputTokens ?? 0) + (outputTokens ?? 0);
          },
        });
        outcome = research.evidence?.sufficiency ?? "completed";
        emit({ type: "result", research });
      } catch (e) {
        if (connection.signal.aborted || req.signal.aborted) return;
        const err = deadline.aborted
          ? new EngineError("TIMEOUT", "Исследование не завершилось за 4,5 минуты. Сузьте вопрос и повторите запуск.")
          : e instanceof EngineError ? e : new EngineError("INTERNAL", "Внутренняя ошибка при выполнении исследования.");
        outcome = err.code;
        emit({ type: "error", code: err.code, message: err.message });
      } finally {
        clearInterval(ping);
        g.release();
        if (process.env.NODE_ENV === "production") console.info(JSON.stringify({ event: "research", outcome, durationMs: Date.now() - started, ...metrics }));
        if (!connection.signal.aborted) controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { ...cors, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" },
  });
}
