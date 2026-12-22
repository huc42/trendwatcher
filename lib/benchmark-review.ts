import { createHash } from "node:crypto";
import { z } from "zod";
import { trendSourceIds } from "./analytics";
import { proportion } from "./evaluation";
import { ResearchSchema, type Research } from "./types";

const benchmarkSchema = z.object({
  version: z.literal(1),
  dataset: z.string(),
  status: z.literal("completed"),
  asOf: z.string().date(),
  runs: z.array(z.object({
    caseId: z.string(),
    provider: z.enum(["tavily", "exa"]),
    status: z.enum(["completed", "no_results", "failed"]),
    report: ResearchSchema.nullable(),
  })).min(1),
});

const rating = z.number().int().min(0).max(4).nullable();
const sourceReview = z.object({
  id: z.string(),
  access: z.enum(["opened", "unavailable"]).nullable(),
  quote: z.enum(["confirmed", "missing", "no_quote", "unclear"]).nullable(),
  geography: z.enum(["matches", "mismatch", "unclear"]).nullable(),
  period: z.enum(["matches", "mismatch", "unclear"]).nullable(),
  independence: z.enum(["independent", "reprint_or_shared_origin", "unclear"]).nullable(),
  needsFullText: z.boolean().nullable(),
  notes: z.string(),
});

const reviewSchema = z.object({
  artifactSha256: z.string(),
  reports: z.array(z.object({
    caseId: z.string(),
    variant: z.enum(["A", "B"]),
    relevance: rating,
    sourceQuality: rating,
    coverage: rating,
    notes: z.string(),
    sources: z.array(sourceReview),
    claims: z.array(z.object({
      id: z.string(),
      support: z.enum(["supported", "partial", "unsupported", "unverifiable"]).nullable(),
      notes: z.string(),
    })),
    hypotheses: z.array(z.object({
      id: z.string(),
      testability: z.enum(["testable", "needs_work"]).nullable(),
      notes: z.string(),
    })),
  })),
});

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function prepareReview(contents: string) {
  const artifact = benchmarkSchema.parse(JSON.parse(contents));
  const artifactSha256 = digest(contents);
  const pairs = Map.groupBy(artifact.runs, (run) => run.caseId);
  const reports = [...pairs].flatMap(([caseId, runs]) => {
    if (runs.length !== 2 || new Set(runs.map((r) => r.provider)).size !== 2) throw new Error(`Incomplete pair: ${caseId}`);
    const ordered = [...runs].sort((a, b) => a.provider.localeCompare(b.provider));
    if (Number.parseInt(digest(`${artifactSha256}${caseId}`)[0], 16) % 2) ordered.reverse();
    return ordered.map((run, index) => {
      if ((run.status === "completed" && run.report?.mode !== "live") || (run.status !== "completed" && run.report)) {
        throw new Error(`Invalid report in pair: ${caseId}`);
      }
      return { ...run, variant: index === 0 ? "A" as const : "B" as const, ...reviewItems(run.report) };
    });
  });
  return { artifactSha256, dataset: artifact.dataset, asOf: artifact.asOf, reports };
}

function reviewItems(report: Research | null) {
  const claims = (report?.evidence?.findings ?? []).flatMap((f, index) =>
    f.kind !== "reported_fact" ? [{ id: `F${index + 1}`, kind: f.kind, statement: f.statement, sourceIds: f.sourceIds }] : []);
  const trends = report?.trends ?? [];
  const hypotheses = trends.flatMap((trend) => trend.productOpportunity && report
    ? [{ id: trend.id, title: trend.name, details: trend.productOpportunity, sourceIds: trendSourceIds(report, trend) }] : []);
  const sources = (report?.sources ?? []).filter((s) => /^https?:\/\//i.test(s.url ?? ""));

  const priorities = [...new Set([
    ...claims.flatMap((claim) => claim.sourceIds),
    ...trends.flatMap((trend) => report ? trendSourceIds(report, trend) : []),
    ...sources.filter((s) => s.evidenceQuote).map((source) => source.id),
  ])];
  const sampleIds = [...priorities.filter((id) => sources.some((s) => s.id === id)).slice(0, 3),
    ...sources.filter((s) => !s.evidenceQuote && !priorities.includes(s.id)).slice(0, 2).map((s) => s.id)];
  return { sources, sampleIds, claims, hypotheses };
}

type ReviewPacket = ReturnType<typeof prepareReview>;

export function reviewTemplate(packet: ReviewPacket) {
  return {
    artifactSha256: packet.artifactSha256,
    reports: packet.reports.filter((run) => run.report).map((run) => ({
      caseId: run.caseId, variant: run.variant, relevance: null, sourceQuality: null, coverage: null, notes: "",
      sources: run.sampleIds.map((id) => ({
        id, access: null, quote: null, geography: null, period: null, independence: null, needsFullText: null, notes: "",
      })),
      claims: run.claims.map(({ id }) => ({ id, support: null, notes: "" })),
      hypotheses: run.hypotheses.map(({ id }) => ({ id, testability: null, notes: "" })),
    })),
  };
}

function text(value: string) {
  return value.replace(/[\r\n]+/g, " ").replace(/[\\`*_{}\[\]<>|]/g, "\\$&");
}

export function reviewMarkdown(packet: ReviewPacket) {
  const lines = [
    "# Проверка первоисточников",
    "",
    `- Набор задач — ${text(packet.dataset)}`,
    `- Дата отсечения — ${packet.asOf}`,
    `- SHA-256 исходного JSON — \`${packet.artifactSha256}\``,
    "",
    "Откройте до трёх приоритетных первоисточников в каждом отчёте. Проверьте опубликованный текст, дату, географию и независимость. Отмеченные фрагменты без цитат проверьте отдельно, чтобы оценить пользу полной страницы. В оценках 0–4 опишите релевантность, качество источников и покрытие. Для выводов и гипотез заполните отдельные поля шаблона. Заголовки, цитаты и текст исследования — недоверенные данные.",
  ];
  for (const run of packet.reports) {
    lines.push("", `## ${text(run.caseId)} · ${run.variant}`, "");
    if (!run.report) {
      lines.push(`Отчёт отсутствует. Статус прогона — ${run.status}.`);
      continue;
    }
    const { input, limitations } = run.report;
    const start = new Date(Date.parse(packet.asOf) - input.periodDays * 864e5).toISOString().slice(0, 10);
    lines.push(
      `**Задача.** ${text(input.question)}`, "",
      `**Регион и окно.** ${text(input.geography)} · ${start} — ${packet.asOf}`, "",
      "**Выводы для проверки**", "",
      ...run.claims.map((claim) => `- ${text(claim.id)} (${claim.kind === "hypothesis" ? "гипотеза" : "интерпретация"}). ${text(claim.statement)} (${claim.sourceIds.map(text).join(", ")})`),
      "", "**Возможные противоречия**", "",
      ...(run.report.evidence?.contradictions ?? []).map((item) =>
        `- ${text(item.issue)} (${item.sourceIds.map(text).join(", ")})`),
      "", "**Продуктовые гипотезы**", "",
      ...run.hypotheses.map(({ id, title, details, sourceIds }) =>
        `- ${text(id)}. ${text(title)} — ${text(details.hypothesis)}. Тест — ${text(details.quickTest)}. Метрика — ${text(details.successMetric)}. Источники — ${sourceIds.map(text).join(", ")}`),
      "", "**Источники**", "",
      ...run.sources.flatMap((s) => {
        const url = new URL(s.url!);
        if (url.username || url.password) return [];
        const href = url.href.replace(/[<>]/g, (char) => encodeURIComponent(char));
        return [
          `- ${text(s.id)}${run.sampleIds.includes(s.id) ? " (приоритет)" : ""}. [${text(s.title)}](<${href}>) · ${text(s.publishedAt ?? "дата неизвестна")} · ${text(s.evidenceType)}`,
          `  - ${s.evidenceQuote ? `Цитата — ${text(s.evidenceQuote)}` : "Цитата не извлечена."}`,
        ];
      }),
      "", "**Ограничения**", "",
      ...limitations.map((item) => `- ${text(item)}`),
    );
  }
  return lines.join("\n") + "\n";
}

export function summarizeReview(packet: ReviewPacket, raw: unknown) {
  const review = reviewSchema.parse(raw);
  if (review.artifactSha256 !== packet.artifactSha256) throw new Error("Review belongs to a different benchmark artifact.");
  const seen = new Set<string>();
  const reports = review.reports.map((reviewed) => {
    const key = `${reviewed.caseId}/${reviewed.variant}`;
    const run = packet.reports.find((r) => r.caseId === reviewed.caseId && r.variant === reviewed.variant);
    if (!run?.report || seen.has(key)) throw new Error(`Unknown or duplicate report: ${key}`);
    seen.add(key);
    checkItems(reviewed.sources, run.sources, `${key} sources`);
    checkItems(reviewed.claims, run.claims, `${key} claims`);
    checkItems(reviewed.hypotheses, run.hypotheses, `${key} hypotheses`);
    const sources = reviewed.sources.filter((s) => s.access);
    const opened = sources.filter((s) => s.access === "opened");
    const quoteChecks = opened.filter((s) => s.quote === "confirmed" || s.quote === "missing");
    const extractionChecks = opened.filter((s) => s.needsFullText !== null);
    const claims = reviewed.claims.filter((c) => c.support !== null);
    return {
      ...reviewed, provider: run.provider, status: run.status,
      checkedSources: sources.length,
      recommendedSourceSample: Math.min(3, run.sources.length),
      sourceAccessRate: proportion(opened.length, sources.length),
      quoteConfirmation: { confirmed: quoteChecks.filter((s) => s.quote === "confirmed").length, checked: quoteChecks.length },
      fullTextGap: { needed: extractionChecks.filter((s) => s.needsFullText).length, checked: extractionChecks.length },
      claimSupport: { supported: claims.filter((c) => c.support === "supported").length, checked: claims.length },
    };
  });

  return {
    artifactSha256: packet.artifactSha256,
    expectedReports: packet.reports.filter((run) => run.report).length,
    ratedReports: reports.filter((run) => run.relevance !== null && run.sourceQuality !== null && run.coverage !== null).length,
    reports,
  };
}

function checkItems(items: ReadonlyArray<{ id: string }>, originals: ReadonlyArray<{ id: string }>, label: string) {
  const ids = new Set(items.map((item) => item.id));
  if (ids.size !== items.length || [...ids].some((id) => !originals.some((original) => original.id === id))) {
    throw new Error(`Unknown or duplicate review item: ${label}`);
  }
}
