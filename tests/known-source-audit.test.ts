import { test } from "node:test";
import assert from "node:assert/strict";
import { auditKnownSources, type ArchivedRun } from "../lib/known-source-audit";

const anchors = [{ id: "known", caseId: "case", expectedUse: "answer_evidence" as const, url: "https://research.example/study" }];

test("known-source diagnostic matches a page, not another page on the same host", () => {
  const runs: ArchivedRun[] = [
    { caseId: "case", provider: "a", status: "completed", attempts: [{ query: "q", hits: [{ url: "https://research.example/other", content: "text" }] }], report: { sources: [] } },
    { caseId: "case", provider: "b", status: "completed", attempts: [{ query: "q", hits: [{ url: "https://www.research.example/study?utm_source=news", content: "A complete reported result." }] }], report: { sources: [{ id: "S1", url: "https://research.example/study", excerpt: "A complete reported result." }] } },
  ];
  const result = auditKnownSources(anchors, runs);
  assert.deepEqual(result.rows.map((row) => row.stage), ["search_miss", "quote_not_selected"]);
  assert.deepEqual(result.byProvider.map((row) => row.searchFound), [0, 1]);
  assert.deepEqual(result.byProvider.map((row) => row.answerFound), [0, 1]);
  assert.equal(result.rows[1].quoteCandidateCount, 1);
  assert.deepEqual(result.rows[1].matchedRanks, [{ query: "q", rank: 1 }]);
});

test("a failed report is distinct from a missing search result", () => {
  const runs: ArchivedRun[] = [{ caseId: "case", provider: "a", status: "failed", attempts: [{ query: "q", hits: [{ url: anchors[0].url, content: "text" }] }], report: null }];
  const result = auditKnownSources(anchors, runs);
  assert.equal(result.rows[0].stage, "report_failed");
  assert.equal(result.rows[0].reportRetained, null);
  assert.equal(result.byProvider[0].reportsUnavailable, 1);
});

test("context sources do not count as evidence that answers a measured-effect question", () => {
  const runs: ArchivedRun[] = [{ caseId: "case", provider: "a", status: "completed", attempts: [{ query: "q", hits: [{ url: anchors[0].url, content: "Survey respondents report adoption." }] }], report: { sources: [{ id: "S1", url: anchors[0].url, excerpt: "Survey respondents report adoption.", evidenceQuote: "Survey respondents report adoption." }] } }];
  const result = auditKnownSources([{ ...anchors[0], expectedUse: "context_only" }], runs);
  assert.equal(result.rows[0].stage, "quoted");
  assert.equal(result.byProvider[0].answerAnchors, 0);
  assert.equal(result.byProvider[0].answerFound, 0);
  assert.equal(result.byProvider[0].contextFound, 1);
});

test("search-only archives do not count as failed reports", () => {
  const runs: ArchivedRun[] = [{ caseId: "case", provider: "a", status: "search_only", attempts: [{ query: "q", hits: [{ url: anchors[0].url, content: "A result from the source." }] }], report: null }];
  const result = auditKnownSources(anchors, runs);
  assert.equal(result.rows[0].stage, "search_only_hit");
  assert.equal(result.byProvider[0].reportsNotRun, 1);
  assert.equal(result.byProvider[0].reportsUnavailable, 0);
});

test("failed search calls are not counted as evidence of poor recall", () => {
  const runs: ArchivedRun[] = [{ caseId: "case", provider: "a", status: "search_only", attempts: [{ query: "q", hits: [], error: "TIMEOUT" }], report: null }];
  const result = auditKnownSources(anchors, runs);
  assert.equal(result.rows[0].stage, "search_failed");
  assert.equal(result.rows[0].searchFailures, 1);
});
