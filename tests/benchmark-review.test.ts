import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareReview, reviewMarkdown, reviewTemplate, summarizeReview } from "../lib/benchmark-review";
import { ResearchSchema } from "../lib/types";
import { hitsToSources } from "../lib/sanitize";

const [source] = hitsToSources([{
  title: "Evidence [fixture]", url: "https://primary.example/study", publishedDate: "2026-04-04",
  content: "This benchmark source is a test fixture.",
}], "ATS", "S");

const report = ResearchSchema.parse({
  id: "fixture", createdAt: "2026-12-01", mode: "live", model: "fixture, provider metadata",
  input: { market: "HRTech", geography: "EU", question: "Which ATS workflow changed?", periodDays: 365 },
  title: "Fixture", executiveSummary: "", searchQueries: [],
  sources: [{ ...source, evidenceQuote: source.excerpt }], trends: [], observations: [], limitations: [],
  stats: { rawResults: 1, duplicateUrls: 0, unverifiedDropped: 0 },
  evidence: { sufficiency: "limited", findings: [
    { kind: "interpretation", statement: "A fixture interpretation.", sourceIds: ["S1"] },
  ], contradictions: [] },
});

function benchmark() {
  return JSON.stringify({
    version: 1, dataset: "fixture", status: "completed", asOf: "2026-12-01",
    runs: ["tavily", "exa"].map((provider) => ({ caseId: "hrtech", provider, status: "completed", report })),
  });
}

test("Offline review renders paired blind variants with traceable sources and stable identifiers", () => {
  const input = benchmark();
  const packet = prepareReview(input);
  const markdown = reviewMarkdown(packet);
  assert.equal(reviewMarkdown(prepareReview(input)), markdown);
  assert.doesNotMatch(markdown, /tavily|exa\b|provider metadata/i);
  assert.match(markdown, /https:\/\/primary\.example\/study/);
  assert.match(markdown, /A fixture interpretation/);
  const template = reviewTemplate(packet);
  assert.deepEqual(template.reports.map((r) => r.variant), ["A", "B"]);
  assert.deepEqual(template.reports.map((r) => r.sources.map((s) => s.id)), [["S1"], ["S1"]]);
});

test("Research hypotheses are sampled alongside interpretations and labelled separately", () => {
  const packet = prepareReview(benchmark().replaceAll('"interpretation"', '"hypothesis"'));
  assert.equal(reviewTemplate(packet).reports[0].claims[0].id, "F1");
  assert.match(reviewMarkdown(packet), /F1 \(гипотеза\)/);
});

test("Attached ratings retain quote and claim outcomes and reject a different artifact or source", () => {
  const input = benchmark();
  const packet = prepareReview(input);
  const template = reviewTemplate(packet);
  const entry = template.reports[0];
  const ratings = { ...template, reports: [{
    ...entry, relevance: 3, sourceQuality: 4, coverage: 2,
    sources: [{ ...entry.sources[0], access: "opened", quote: "confirmed", needsFullText: false }],
    claims: [{ ...entry.claims[0], support: "partial" }],
  }, template.reports[1]] };
  const reviewed = summarizeReview(packet, ratings);
  assert.equal(reviewed.ratedReports, 1);
  assert.deepEqual(reviewed.reports[0].quoteConfirmation, { confirmed: 1, checked: 1 });
  assert.deepEqual(reviewed.reports[0].fullTextGap, { needed: 0, checked: 1 });
  assert.deepEqual(reviewed.reports[0].claimSupport, { supported: 0, checked: 1 });
  assert.throws(() => summarizeReview(prepareReview(input + "\n"), ratings), /different benchmark artifact/);
  assert.throws(() => summarizeReview(packet, {
    ...template, reports: [{ ...entry, sources: [{ ...entry.sources[0], id: "unknown" }] }],
  }), /Unknown or duplicate review item/);
});

test("Offline review rejects a blocked benchmark or synthetic demo report", () => {
  const run = JSON.parse(benchmark());
  assert.throws(() => prepareReview(JSON.stringify({ ...run, status: "blocked", runs: [] })));
  run.runs[0].report.mode = "demo";
  assert.throws(() => prepareReview(JSON.stringify(run)), /Invalid report/);
});
