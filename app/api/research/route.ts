import { NextResponse } from "next/server";
import { runResearch } from "@/lib/engine";
import { EngineError, hasLlmKey, hasLlmConfig } from "@/lib/llm";
import { configuredSearchProviders } from "@/lib/search";
import { acquireResearch, clientIp, corsHeaders, preflight } from "@/lib/guard";
import { ResearchInputSchema, type ResearchEvent } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;
export const OPTIONS = preflight;

export async function POST(req: Request) {
  const cors = corsHeaders(req);
  const body = await req.json().catch(() => null);
  const parsed = ResearchInputSchema.safeParse(body);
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
        const research = await runResearch(parsed.data, emit, signal, { providers });
        emit({ type: "result", research });
      } catch (e) {
        if (connection.signal.aborted || req.signal.aborted) return;
        const err = deadline.aborted
          ? new EngineError("TIMEOUT", "Исследование не завершилось за 4,5 минуты. Сузьте вопрос и повторите запуск.")
          : e instanceof EngineError ? e : new EngineError("INTERNAL", "Внутренняя ошибка при выполнении исследования.");
        if (err.code === "INTERNAL") console.error("research failed:", e instanceof Error ? e.name : "unknown");
        emit({ type: "error", code: err.code, message: err.message });
      } finally {
        clearInterval(ping);
        g.release();
        if (!connection.signal.aborted) controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: { ...cors, "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
  });
}
