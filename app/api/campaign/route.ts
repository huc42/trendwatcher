import { NextResponse } from "next/server";
import { z } from "zod";
import { alternativeCampaign, regenerateCreative } from "@/lib/engine";
import { EngineError, hasLlmKey, hasLlmConfig } from "@/lib/llm";
import { acquireCampaign, clientIp, corsHeaders, preflight } from "@/lib/guard";
import { CampaignConceptSchema, ResearchInputSchema, SourceSchema, TrendSchema } from "@/lib/types";
import { readLiveRequest } from "@/lib/live";
import { exactQuote } from "@/lib/evidence";
import { publicSourceUrl } from "@/lib/report";

export const dynamic = "force-dynamic";
export const maxDuration = 180;
export const OPTIONS = preflight;

const Body = z.object({
  action: z.enum(["alternative", "regenerate"]),
  input: ResearchInputSchema,
  trend: TrendSchema,
  sources: z.array(SourceSchema).max(60),
  existing: z.array(CampaignConceptSchema).max(12).default([]),
});

export async function POST(req: Request) {
  const cors = corsHeaders(req);
  const request = await readLiveRequest(req, 256 * 1024);
  if (request instanceof Response) return request;
  const parsed = Body.safeParse(request.body);
  if (!parsed.success) return NextResponse.json({ code: "INVALID_INPUT", message: "Некорректный запрос." }, { status: 400, headers: cors });
  if (!hasLlmKey()) return NextResponse.json({ code: "NO_API_KEY", message: "Языковая модель не настроена на сервере." }, { status: 503, headers: cors });
  if (!hasLlmConfig()) return NextResponse.json({ code: "LLM_CONFIG", message: "Проверьте LLM_BASE_URL и укажите доступную модель в LLM_MODEL." }, { status: 503, headers: cors });
  const { action, input, trend, existing } = parsed.data;
  const sources = parsed.data.sources.filter((s) => s.verification === "verified" && publicSourceUrl(s.url) &&
    s.evidenceQuote && s.excerpt && exactQuote(s.evidenceQuote, s.excerpt));
  if (!sources.length) return NextResponse.json({ code: "INSUFFICIENT_EVIDENCE", message: "Для генерации нужны ссылки и дословные цитаты из фрагментов публикаций." }, { status: 422, headers: cors });
  const g = acquireCampaign(clientIp(req));
  if (!g.ok) return NextResponse.json({ code: g.code, message: g.message }, { status: g.status, headers: { ...cors, ...(g.retryAfterSec ? { "Retry-After": String(g.retryAfterSec) } : {}) } });
  const deadline = AbortSignal.timeout(150_000);
  const signal = AbortSignal.any([req.signal, deadline]);
  const started = Date.now();
  let outcome = "completed";
  try {
    if (action === "alternative") {
      const campaign = await alternativeCampaign(input, trend, sources, existing, signal);
      return NextResponse.json({ campaign }, { headers: cors });
    }
    const r = await regenerateCreative(input, trend, sources, signal);
    return NextResponse.json(r, { headers: cors });
  } catch (e) {
    const err = deadline.aborted
      ? new EngineError("TIMEOUT", "Превышено время ожидания генерации.")
      : e instanceof EngineError ? e : new EngineError("INTERNAL", "Внутренняя ошибка генерации.");
    outcome = err.code;
    const status = { TIMEOUT: 504, RATE_LIMIT: 429, QUOTA: 429, LLM_CONFIG: 503, INTERNAL: 500 }[err.code] ?? 502;
    return NextResponse.json({ code: err.code, message: err.message }, { status, headers: cors });
  } finally {
    g.release();
    if (process.env.NODE_ENV === "production") console.info(JSON.stringify({ event: "campaign", outcome, durationMs: Date.now() - started }));
  }
}
