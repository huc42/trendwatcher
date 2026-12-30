/**
 * Validation layer between raw LLM output and the app's data model.
 * Guarantees: no invented URLs (only URLs present in actual search results are accepted),
 * all cross-references (trend → observation → source) point at existing ids, scores clamped 0–100.
 */
import { z } from "zod";
import { datedComparisonPassage, exactQuote, normalizeExcerpt, quoteCandidates, surveyAnswer, supportedWording, verifyEvidence } from "./evidence";
import { hasStudySample, normalizeMarketName } from "./russia-market";
import { capEvidenceScore, consolidateObservations, splitObservations } from "./analytics";
import {
  CampaignConceptSchema,
  EVIDENCE_TYPES,
  ProductOpportunitySchema,
  type CampaignConcept,
  type Observation,
  type ProductOpportunity,
  type Source,
  type Trend,
} from "./types";

const str = (d = "") => z.preprocess((v) => (v == null ? d : String(v)), z.string());
const strArr = z.preprocess(
  (v) => (Array.isArray(v) ? v.map(String) : typeof v === "string" && v ? [v] : []),
  z.array(z.string()),
);
const num = z.preprocess((v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : 0;
}, z.number());

/* ---------- Search ---------- */

export function normalizeDate(d: string | null): string | null {
  if (!d) return null;
  const iso = d.match(/^(\d{4}-\d{2}-\d{2})(?:T|\s|$)/)?.[1];
  if (/^\d{4}/.test(d)) {
    if (!iso || Number(iso.slice(0, 4)) < 1990 || Number(iso.slice(0, 4)) > 2100) return null;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) || !date.toISOString().startsWith(iso) ? null : iso;
  }
  const t = Date.parse(d); // e.g. RFC 2822 "Mon, 10 Nov 2025 12:00:00 GMT" from news search
  if (Number.isNaN(t)) return null;
  const y = new Date(t).getUTCFullYear();
  return y < 1990 || y > 2100 ? null : new Date(t).toISOString().slice(0, 10);
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
};

/**
 * Converts raw search-API hits into Sources. URLs and dates come ONLY from the search API;
 * the model later adds summaries and classification but can never introduce a URL or a date.
 */
export function hitsToSources(hits: { title: string; url: string; content: string; publishedDate: string | null }[], query: string, idPrefix: string, searchProvider?: string, measuredEffect = false): Source[] {
  const out: Source[] = [];
  hits.forEach((h, i) => {
    let url: string;
    try {
      const parsed = new URL(h.url);
      if (parsed.username || parsed.password) return;
      url = parsed.toString();
    } catch {
      return;
    }
    if (!/^https?:/.test(url)) return;
    // Pages of search/data vendors describe the tool, not the market.
    if (/(^|\.)(tavily\.com|google\.com|bing\.com)$/.test(new URL(url).hostname)) return;
    const text = normalizeExcerpt(h.content);
    const lead = text.slice(0, 600);
    const comparison = measuredEffect && text.length > lead.length ? datedComparisonPassage(text.slice(0, 6000)) : undefined;
    const excerpt = comparison && !lead.includes(comparison) ? `${comparison} … ${lead}` : lead;
    out.push({
      id: `${idPrefix}${i + 1}`,
      title: h.title.slice(0, 140) || hostOf(url),
      url,
      sourceName: hostOf(url),
      publishedAt: normalizeDate(h.publishedDate),
      geography: null,
      summary: excerpt || "Краткое содержание недоступно.",
      excerpt,
      searchProvider,
      signal: "",
      evidenceType: "other",
      originHint: null,
      verification: "verified",
      query,
    });
  });
  return out;
}

const RawEnrich = z.object({
  id: str(),
  relevant: z.preprocess((v) => v !== false && v !== "false", z.boolean()),
  sourceName: str(),
  summary: str(),
  signal: str(),
  quote: z.string().nullish().catch(null),
  quoteIndex: z.number().int().nonnegative().nullable().optional().catch(null),
  evidenceType: z.preprocess((v) => String(v ?? "other"), z.enum(EVIDENCE_TYPES).catch("other")),
  originHint: z.preprocess((v) => (v == null || v === "" || v === "null" ? null : String(v)), z.string().nullable()),
  geography: z.preprocess((v) => (v == null || v === "" || v === "null" ? null : String(v)), z.string().nullable()),
});

/** Applies the model's per-source enrichment; unknown ids are ignored, irrelevant sources dropped. */
export function applyEnrichment(raw: unknown, sources: Source[], measuredEffect = false, russianMarket = false) {
  const arr = Array.isArray((raw as { items?: unknown[] })?.items) ? (raw as { items: unknown[] }).items : Array.isArray(raw) ? raw : [];
  const byId = new Map<string, z.infer<typeof RawEnrich>>();
  for (const item of arr) {
    const p = RawEnrich.safeParse(item);
    if (p.success && p.data.id) byId.set(p.data.id, p.data);
  }
  let irrelevant = 0;
  const kept: Source[] = [];
  for (const s of sources) {
    const e = byId.get(s.id);
    if (e && !e.relevant) {
      irrelevant++;
      continue;
    }
    const geography = russianMarket ? normalizeMarketName(e?.geography) : e?.geography;
    const candidates = e && e.quoteIndex != null ? quoteCandidates(s.excerpt ?? "", measuredEffect, russianMarket) : [];
    let quote = e?.quoteIndex === undefined ? exactQuote(e?.quote ?? "", s.excerpt ?? "")
      : e.quoteIndex === null ? undefined : candidates[e.quoteIndex];
    // Do not turn a sample size into the finding. Only substitute one exact answer
    // in the same relevant study, never override abstention or an impact query.
    if (russianMarket && !measuredEffect && s.addedPageExcerpt && quote && e && geography === "Россия" &&
        ["report", "primary_research", "company_announcement"].includes(e.evidenceType) &&
        hasStudySample(quote) && !quote.includes("%")) {
      const answers = candidates.filter(surveyAnswer);
      if (answers.length === 1) quote = answers[0];
    }
    kept.push(
      e
        ? {
            ...s,
            sourceName: e.sourceName.slice(0, 120) || s.sourceName,
            summary: russianMarket && quote ? quote : e.summary.slice(0, 450) || s.summary,
            evidenceQuote: quote,
            signal: e.signal.slice(0, 150) || "Описание сигнала недоступно.",
            evidenceType: e.evidenceType,
            originHint: e.originHint?.slice(0, 120) ?? null,
            geography: geography?.slice(0, 100) ?? null,
          }
        : { ...s, signal: "Описание сигнала недоступно (модель не обработала публикацию)." },
    );
  }
  const missed = sources.filter((s) => !byId.has(s.id));
  return { sources: kept, irrelevant, unprocessed: missed.length, missed };
}

/* ---------- Analysis (clustering + scoring) ---------- */

const RawScore = z.preprocess(
  (v) => (typeof v === "number" ? { value: v } : v ?? {}),
  z.object({ value: num, rationale: str("Обоснование не предоставлено.") }),
);
const RawAnalysis = z.object({
  title: str(),
  executiveSummary: str(),
  limitations: strArr,
  observations: z.array(
    z.object({
      id: str(),
      title: str(),
      kind: str("Наблюдение"),
      primarySourceId: z.preprocess((v) => (v == null ? null : String(v)), z.string().nullable()),
      sourceIds: strArr,
      independence: z.preprocess((v) => (v === "confirmed" ? "confirmed" : "unconfirmed"), z.enum(["confirmed", "unconfirmed"])),
      note: str(),
    }),
  ),
  trends: z.array(
    z.object({
      name: str(),
      category: str("Без категории"),
      shortDescription: str(),
      opportunity: str(),
      productOpportunity: ProductOpportunitySchema.nullish().catch(null),
      overview: z.preprocess((v) => v ?? {}, z.object({
        description: str(),
        whatChanges: str(),
        whyNow: str(),
        consumerNeeds: strArr,
        whyForBrand: str(),
        limitations: strArr,
      })),
      observationIds: strArr,
      scores: z.preprocess((v) => v ?? {}, z.object({
        relevance: RawScore,
        evidence: RawScore,
        recency: RawScore,
        product: RawScore,
        advertising: RawScore,
      })),
    }),
  ),
});

export function sanitizeAnalysis(raw: unknown, sources: Source[]) {
  const p = RawAnalysis.parse(raw);
  const srcIds = new Set(sources.map((s) => s.id));
  // 1. observations: keep only known source ids
  const seenObs = new Set<string>();
  let observations: Observation[] = [];
  p.observations.forEach((o, i) => {
    const sourceIds = [...new Set(o.sourceIds.filter((id) => srcIds.has(id)))];
    if (!sourceIds.length) return;
    let id = o.id || `O${i + 1}`;
    if (seenObs.has(id)) id = `${id}_${i}`;
    seenObs.add(id);
    const primary = o.primarySourceId && sourceIds.includes(o.primarySourceId) ? o.primarySourceId : sourceIds[0];
    observations.push({
      id,
      title: o.title || "Наблюдение без названия",
      kind: o.kind,
      primarySourceId: primary,
      sourceIds: [primary, ...sourceIds.filter((s) => s !== primary)],
      independence: o.independence,
      note: o.note,
    });
  });
  // 2a. split topic-level groups (different origins ≠ reprints)
  const split = splitObservations(observations, sources);
  // 2b. deterministic merge of observations that point at the same original event
  const { observations: merged, remap: mergeMap } = consolidateObservations(split.observations, sources);
  const remap = { get: (id: string) => (split.remap.get(id) ?? [id]).map((x) => mergeMap.get(x) ?? x) };
  observations = merged;
  const obsIds = new Set(observations.map((o) => o.id));

  // 3. trends: remap and validate observation ids; programmatic evidence cap
  const trends: Omit<Trend, "campaigns">[] = [];
  let rejected = 0;
  p.trends.forEach((t, i) => {
    const ids = [...new Set(t.observationIds.flatMap((id) => remap.get(id)).filter((id) => obsIds.has(id)))];
    if (!ids.length || !t.name) return;
    const linked = new Set(observations.filter((o) => ids.includes(o.id)).flatMap((o) => o.sourceIds));
    const quotes = sources.filter((s) => linked.has(s.id) && s.evidenceQuote).map((s) => s.evidenceQuote!);
    if (!supportedWording(t.name + " " + t.shortDescription, quotes)) {
      rejected++;
      return;
    }
    const independent = observations.filter((o) => ids.includes(o.id) && o.independence === "confirmed").length;
    const cap = capEvidenceScore(t.scores.evidence.value, independent);
    trends.push({
      id: `T${i + 1}`,
      name: t.name,
      category: t.category,
      shortDescription: t.shortDescription,
      opportunity: t.opportunity,
      productOpportunity: t.productOpportunity ?? null,
      overview: t.overview,
      observationIds: ids,
      scores: {
        ...t.scores,
        evidence: cap.capped
          ? {
              value: cap.value,
              rationale: `${t.scores.evidence.rationale} [Скорректировано программно: при ${independent} независим. набл. оценка ограничена ${cap.value}.]`,
            }
          : t.scores.evidence,
      },
    });
  });
  return {
    evidence: verifyEvidence(raw, sources, observations),
    title: p.title,
    executiveSummary: p.executiveSummary,
    limitations: [...p.limitations, ...(rejected ? [`Исключено трендов с неподтверждёнными числами или обобщениями: ${rejected}.`] : [])],
    observations,
    trends,
  };
}

/* ---------- Creative (product hypothesis + campaign) ---------- */

const loose = <T extends z.ZodRawShape>(shape: T) => z.object(shape);
const RawProduct = loose({
  insight: str(), problem: str(), solution: str(), audience: str(), hypothesis: str(),
  quickTest: str(), successMetric: str(), risks: strArr,
});
const RawCampaign = loose({
  name: str(), insight: str(), tension: str(), bigIdea: str(), keyMessage: str(), slogan: str(),
  audience: str(), toneOfVoice: str(),
  channels: z.array(z.preprocess((v) => (typeof v === "string" ? { channel: v, role: "" } : v), loose({ channel: str(), role: str() }))).catch([]),
  creatives: z.array(loose({ format: str(), title: str(), description: str() })).catch([]),
  socialPost: str(), videoConcept: str(), abTest: str(), kpis: strArr,
  evidenceLinks: z.array(loose({ claim: str(), sourceIds: strArr })).catch([]),
});

export function sanitizeCampaign(raw: unknown, allowedSourceIds: string[], id: string): CampaignConcept {
  const c = RawCampaign.parse(raw);
  const allowed = new Set(allowedSourceIds);
  return CampaignConceptSchema.parse({
    ...c,
    id,
    creatives: c.creatives.slice(0, 3),
    evidenceLinks: c.evidenceLinks
      .map((l) => ({ claim: l.claim, sourceIds: l.sourceIds.filter((s) => allowed.has(s)) }))
      .filter((l) => l.claim && l.sourceIds.length > 0),
  });
}

const RawOverview = z.object({ description: str(), whatChanges: str(), whyNow: str(), consumerNeeds: strArr, whyForBrand: str(), limitations: strArr });

export function sanitizeCreative(
  raw: unknown,
  allowedSourceIds: string[],
  campaignId: string,
): { overview: Trend["overview"] | null; productOpportunity: ProductOpportunity; campaign: CampaignConcept } {
  const r = (raw ?? {}) as { overview?: unknown; productOpportunity?: unknown; campaign?: unknown };
  const ov = r.overview ? RawOverview.safeParse(r.overview) : null;
  return {
    overview: ov?.success && ov.data.description ? ov.data : null,
    productOpportunity: ProductOpportunitySchema.parse(RawProduct.parse(r.productOpportunity ?? {})),
    campaign: sanitizeCampaign(r.campaign ?? {}, allowedSourceIds, campaignId),
  };
}
