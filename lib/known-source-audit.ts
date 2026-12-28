import { normalizeUrl } from "./analytics";
import { quoteCandidates } from "./evidence";

export type KnownSource = {
  id: string;
  caseId: string;
  expectedUse: "answer_evidence" | "context_only";
  url: string;
  aliases?: string[];
};

type Hit = { url: string; content?: string };
type ReportSource = { id: string; url?: string | null; excerpt?: string | null; evidenceQuote?: string | null };
export type ArchivedRun = {
  caseId: string;
  provider: string;
  status: string;
  attempts: { query: string; hits: Hit[]; error?: string | null }[];
  report: { sources: ReportSource[] } | null;
};

/** Exact normalized URL (plus explicit aliases), never host or keyword matching. */
export function auditKnownSources(anchors: KnownSource[], runs: ArchivedRun[]) {
  if (!anchors.length || new Set(anchors.map((a) => a.id)).size !== anchors.length)
    throw new Error("Expected unique known-source IDs");
  if (anchors.some((a) => !a.caseId || !["answer_evidence", "context_only"].includes(a.expectedUse) ||
    [a.url, ...(a.aliases ?? [])].some((value) => !/^https?:\/\//i.test(value) || !URL.canParse(value))))
    throw new Error("Invalid known-source fixture");
  const providers = [...new Set(runs.map((r) => r.provider))].sort();
  const rows = providers.flatMap((provider) => anchors.map((anchor) => {
    const candidates = runs.filter((r) => r.caseId === anchor.caseId && r.provider === provider);
    if (candidates.length !== 1) throw new Error(`Expected one run for ${anchor.caseId}/${provider}`);
    const run = candidates[0];
    const keys = new Set([anchor.url, ...(anchor.aliases ?? [])].map(normalizeUrl));
    const matched = run.attempts.flatMap((attempt) => attempt.hits.map((hit, index) => ({ ...hit, query: attempt.query, rank: index + 1 })))
      .filter((hit) => keys.has(normalizeUrl(hit.url)));
    const inReport = run.report?.sources.find((source) => source.url && keys.has(normalizeUrl(source.url))) ?? null;
    const candidateCount = inReport?.excerpt ? quoteCandidates(inReport.excerpt).length : null;
    const searchFailures = run.attempts.filter((attempt) => !!attempt.error).length;
    const stage = !matched.length && searchFailures === run.attempts.length ? "search_failed"
      : !matched.length ? "search_miss"
      : run.status === "search_only" ? "search_only_hit"
      : !run.report ? "report_failed"
      : !inReport ? "post_search_drop"
      : !inReport.excerpt ? "no_report_excerpt"
      : !inReport.evidenceQuote ? candidateCount ? "quote_not_selected" : "no_quote_candidate"
      : "quoted";
    return {
      caseId: anchor.caseId, provider, anchorId: anchor.id, expectedUse: anchor.expectedUse, runStatus: run.status,
      searchFailures, searchAttempts: run.attempts.length,
      searchFound: matched.length > 0, searchTextAvailable: matched.some((hit) => !!hit.content?.trim()),
      matchedUrls: [...new Set(matched.map((hit) => hit.url))],
      matchedQueries: [...new Set(matched.map((hit) => hit.query))],
      matchedRanks: matched.map((hit) => ({ query: hit.query, rank: hit.rank })),
      reportPresent: !!run.report, reportRetained: run.report ? !!inReport : null,
      quoteCandidateCount: candidateCount, quoted: inReport ? !!inReport.evidenceQuote : null,
      stage,
    };
  }));
  return {
    rows,
    byProvider: providers.map((provider) => {
      const subset = rows.filter((row) => row.provider === provider);
      return {
        provider, anchors: subset.length, searchFound: subset.filter((row) => row.searchFound).length,
        answerAnchors: subset.filter((row) => row.expectedUse === "answer_evidence").length,
        answerFound: subset.filter((row) => row.expectedUse === "answer_evidence" && row.searchFound).length,
        contextAnchors: subset.filter((row) => row.expectedUse === "context_only").length,
        contextFound: subset.filter((row) => row.expectedUse === "context_only" && row.searchFound).length,
        reportRetained: subset.filter((row) => row.reportRetained === true).length,
        quoted: subset.filter((row) => row.quoted === true).length,
        reportsUnavailable: subset.filter((row) => !row.reportPresent && row.runStatus !== "search_only").length,
        reportsNotRun: subset.filter((row) => row.runStatus === "search_only").length,
      };
    }),
  };
}
