import type { Research, Source } from "./types";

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
  const sources = report.sources.filter((s) => s.evidenceQuote);
  const claims = report.evidence?.findings.filter((f) => f.kind !== "reported_fact") ?? [];
  const covered = new Set(sources.map((s) => s.query).filter(Boolean));
  const angles = report.searchQueries.filter((q) => covered.has(q.query)).length;
  const label = !sources.length ? "Нет цитат для анализа"
    : !claims.length ? "Есть цитаты без аналитических выводов"
    : report.evidence?.sufficiency === "corroborated" ? "Несколько независимых наблюдений"
    : "Ограниченная доказательная база";
  return { claims, quoted: sources.length, angles, label };
}

export function sourceMatches(source: Source, filter: string) {
  const target = filter.trim().toLowerCase();
  return !target || [source.id, source.title, source.sourceName, publicSourceUrl(source.url), source.evidenceQuote,
    source.excerpt, source.geography, source.query].some((value) => value?.toLowerCase().includes(target));
}
