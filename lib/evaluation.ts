import { normalizeUrl } from "./analytics";
import { exactQuote } from "./evidence";
import { normalizeDate } from "./sanitize";
import type { ModelUsage } from "./llm";
import type { SearchAttempt } from "./search";
import type { Research } from "./types";

export const proportion = (count: number, total: number) => total ? count / total : null;
const primaryTypes = new Set(["primary_research", "company_announcement", "report"]);
const completeSum = (values: (number | null)[]) =>
  values.length && values.every((value) => value !== null) ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;

export function measureRun(
  attempts: SearchAttempt[], usage: ModelUsage[], report: Research | null,
  keywords: string[], startDate: string, endDate: string, queryCount: number,
) {
  const validHits = attempts.flatMap(({ hits }) => hits.filter((h) => /^https?:\/\//i.test(h.url) && URL.canParse(h.url)));
  const unique = [...new Map(validHits.map((h) => [normalizeUrl(h.url), h])).values()];
  const dated = unique.map((h) => normalizeDate(h.publishedDate)).filter((date): date is string => !!date);
  const domains = new Set(unique.map((h) => new URL(h.url).hostname.replace(/^(www\.|m\.|amp\.)/, "")));
  const supported = report?.sources.filter((s) => s.evidenceQuote) ?? [];
  const covered = new Set(supported.map((s) => s.query).filter(Boolean));
  const sources = new Map((report?.sources ?? []).map((s) => [s.id, s]));
  const findings = report?.evidence?.findings ?? [];
  const linked = findings.filter((f) => f.sourceIds.length && f.sourceIds.every((id) => {
    const source = sources.get(id);
    return source?.url && source.evidenceQuote && exactQuote(source.evidenceQuote, source.excerpt ?? "") &&
      (f.kind !== "reported_fact" || f.statement === source.evidenceQuote);
  }));
  const funnel = report?.stats.evidenceFunnel;
  return {
    lexicalRelevanceProxy: proportion(unique.filter((h) => {
      const text = `${h.title} ${h.content}`.toLowerCase();
      return keywords.some((term) => text.includes(term.toLowerCase()));
    }).length, unique.length),
    classifiedPrimaryShare: proportion(supported.filter((s) => primaryTypes.has(s.evidenceType)).length, supported.length),
    sourcesWithExcerpt: proportion(unique.filter((hit) => hit.content.trim()).length, unique.length),
    inPeriodMissingExcerptShare: funnel ? proportion(funnel.missingExcerpt, funnel.inPeriod) : null,
    consideredQuoteYield: funnel ? proportion(funnel.quoted, funnel.considered) : null,
    uniqueUrls: unique.length,
    uniqueHosts: domains.size,
    hostDiversity: proportion(domains.size, unique.length),
    knownDateShare: proportion(dated.length, unique.length),
    freshnessWithinWindow: proportion(dated.filter((date) => date >= startDate && date <= endDate).length, dated.length),
    groundedCitationIntegrity: proportion(linked.length, findings.length),
    evidencedQueryCoverage: report ? proportion(covered.size, queryCount) : null,
    searchRequestFailureRate: proportion(attempts.filter((a) => a.error).length, attempts.length),
    searchLatencyMs: attempts.map((a) => a.latencyMs),
    searchCostUsd: completeSum(attempts.map((a) => a.costUsd)),
    searchCredits: completeSum(attempts.map((a) => a.credits)),
    llmCallsWithResponse: usage.length,
    inputTokens: completeSum(usage.map((u) => u.inputTokens)),
    outputTokens: completeSum(usage.map((u) => u.outputTokens)),
  };
}
