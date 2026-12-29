import type { EffectEvidence, Research, Source } from "./types";
import { fmtDate } from "./analytics";
import { isRussianMarketEvidence } from "./russia-market";
import { demandComparison } from "./demand-evidence";
import { asksForProductionOpportunities, isProductionContext } from "./product-discovery";

const effectScope: Record<EffectEvidence["scope"], string> = {
  in_window: "Период измерения в окне",
  historical: "Исторический контекст",
  uncertain: "Принадлежность к окну не установлена",
};
const effectMethod: Record<EffectEvidence["method"], string> = {
  survey: "Ответы участников опроса",
  operator_report: "Сообщение компании о своём результате",
  experiment: "Эксперимент",
  observational: "Наблюдательные данные",
};
const effectProvenance: Record<EffectEvidence["provenance"], string> = {
  primary: "Материал заявлен как первичный",
  secondary: "Пересказ",
  unknown: "Происхождение данных не установлено",
};

export function effectQualifiers(item: EffectEvidence) {
  return [effectScope[item.scope], effectMethod[item.method], effectProvenance[item.provenance]].join(" · ");
}

export function searchDateLabel(source: Source) {
  if (!source.publishedAt) return "дата не указана";
  const label = source.verification === "demo" ? "дата демо-материала" : "дата в выдаче";
  return `${label} ${fmtDate(source.publishedAt)}`;
}

export function sourceDateLabel(source: Source) {
  if (!source.publishedOnPage) return searchDateLabel(source);
  return [
    source.publishedAt && searchDateLabel(source),
    `дата в тексте страницы ${fmtDate(source.publishedOnPage)}`,
  ].filter(Boolean).join(" · ");
}

export function publicSourceUrl(value: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export function evidenceSummary(report: Research) {
  const production = asksForProductionOpportunities(report.input);
  const sources = report.sources.filter((s) => s.evidenceQuote &&
    (!s.marketRelevance || isRussianMarketEvidence(s)) && (!production || !isProductionContext(report.input, s)));
  const claims = report.evidence?.findings.filter((f) => f.kind !== "reported_fact") ?? [];
  const covered = new Set(sources.map((s) => s.query).filter(Boolean));
  const angles = report.searchQueries.filter((q) => q.scope !== "international" && covered.has(q.query)).length;
  const label = !sources.length ? "Нет цитат для анализа"
    : report.productTests?.length && sources.length === 1 ? "Одно наблюдение для проверки гипотезы"
    : !claims.length ? "Есть цитаты без аналитических выводов"
    : report.evidence?.sufficiency === "corroborated" ? "Несколько независимых наблюдений"
    : "Ограниченная доказательная база";
  return { claims, quoted: sources.length, angles, label };
}

export const SOURCE_MARKET_LABEL = {
  russia: "Данные о России",
  international: "Международный контекст",
  unconfirmed: "География не подтверждена",
};

export function sourceMatches(source: Source, filter: string) {
  const target = filter.trim().toLowerCase();
  return !target || [source.id, source.title, source.sourceName, publicSourceUrl(source.url), source.evidenceQuote,
    source.excerpt, source.geography, source.query].some((value) => value?.toLowerCase().includes(target));
}


export function followUpDescription(followUp: NonNullable<Research["stats"]["followUp"]>) {
  const compared = `Публикации с датированным сравнением спроса · до ${followUp.comparisonsBefore}, после ${followUp.comparisonsAfter}.`;
  return [
    `Запросов · ${followUp.queries}. Новых публикаций в выдаче · ${followUp.newSources}. Страниц прочитано · ${followUp.pagesRead} из ${followUp.pagesAttempted}.`,
    compared,
    ...(followUp.queries === 0 && followUp.pagesAttempted === 0
      ? ["Дополнительный план не дал новых запросов или страниц для чтения."] : []),
  ];
}

export function demandLeads(report: Research) {
  if (!report.stats.followUp || report.trends.length) return [];
  const facts = new Set(report.evidence?.findings.filter(f => f.kind === "reported_fact").flatMap(f => f.sourceIds));
  const seen = new Set<string>();
  return report.sources.flatMap(source => {
    const comparison = facts.has(source.id) && demandComparison(source);
    if (!comparison) return [];
    const fingerprint = comparison.fingerprint ?? source.evidenceQuote!;
    if (seen.has(fingerprint)) return [];
    seen.add(fingerprint);
    const qualifiers = [
      comparison.channel ? `Один канал продаж · ${comparison.channel}` : null,
      comparison.publisher ? `Автор данных указан в публикации · ${comparison.publisher}` : null,
      comparison.unit === "money" ? "Изменение в деньгах" : !comparison.unit ? "Единица измерения не указана в цитате" : null,
    ].filter(Boolean);
    return [{ source, qualifiers, priority: Number(!!comparison.channel) * 2 + Number(!!comparison.unit && comparison.unit !== "money") }];
  }).sort((a, b) => b.priority - a.priority).slice(0, 3);
}
