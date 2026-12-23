import { test } from "node:test";
import assert from "node:assert/strict";
import { asksAboutMeasuredEffect, measuredEffectSummary, reviewEffects } from "../lib/effect";
import { verifyEvidence } from "../lib/evidence";
import { researchToMarkdown } from "../lib/export";
import { buildDemoResearch } from "../lib/demo";
import { hitsToSources } from "../lib/sanitize";
import { ResearchSchema } from "../lib/types";

const question = "Какие этапы найма уже автоматизируют AI-агенты в Европе и где измерили эффект?";
const window = { from: "2026-09-24", to: "2026-12-23" };
const survey = {
  sourceId: "survey", stage: "candidate screening", geography: "UK and Ireland",
  metric: "candidate screening", result: "37% said AI had made candidate screening between 26% and 50% faster",
  period: null, method: "survey", provenance: "secondary",
};

// Small test excerpts based on the reviewed report. The timing examples below are synthetic.
const quotes = [
  ["guide", "https://www.tavus.io/blog/hiring-process-automation",
    "This article focuses on four recurring manual steps: scheduling, screening, status updates, and first-round interviews."],
  ["survey", "https://n8nlab.io/news/ai-agents-recruitment-fees-pressure",
    "In a 2026 Bullhorn survey of nearly 300 recruitment professionals in the UK and Ireland, 37% said AI had made candidate screening between 26% and 50% faster."],
  ["operator", "https://example.org/historical",
    "In February 2026, the UK operator recorded 15% time savings in recruiting processes."],
  ["current", "https://example.org/current",
    "From 2026-10-01 to 2026-10-25 in Norway, interview scheduling took 18% less time per candidate."],
  ["comparator", "https://example.org/comparison",
    "The same October trial in Norway found no change in time spent on interview scheduling."],
] as const;
const sources = quotes.map(([id, url, content]) => ({
  ...hitsToSources([{ title: id, url, content, publishedDate: "2026-12-14" }], id, "S")[0],
  id, evidenceQuote: content,
}));
const operator = {
  sourceId: "operator", stage: "recruiting processes", geography: "UK", metric: "time savings",
  result: "15% time savings", period: "February 2026", method: "operator_report", provenance: "primary",
};
const current = {
  sourceId: "current", stage: "interview scheduling", geography: "Norway", metric: "time per candidate",
  result: "18% less time per candidate", period: "2026-10-01 to 2026-10-25", method: "experiment", provenance: "primary",
};

test("A recent search date and a vendor guide cannot establish the date or scope of a measured effect", () => {
  assert.ok(asksAboutMeasuredEffect(question));
  assert.ok(asksAboutMeasuredEffect("Where was the impact measured?"));
  assert.ok(asksAboutMeasuredEffect("Where did teams measure the impact of automation?"));
  assert.equal(asksAboutMeasuredEffect("Как устроен рынок ATS?"), false);
  const review = reviewEffects([
    { ...survey, geography: "Europe" },
    { ...survey, sourceId: "guide", stage: "scheduling", metric: "scheduling" },
    { ...survey, period: "2026-12-14" }, // injected search date cannot establish observation period
    operator, operator,
  ], sources, window);
  assert.deepEqual(review.measurements.map((m) => [m.sourceId, m.period, m.scope]), [
    ["operator", "February 2026", "historical"], ["survey", null, "uncertain"],
  ]);
  assert.match(measuredEffectSummary(review), /не найдено измерений эффекта/);
});

test("Measurement must be literal and the complete observation period must fit within the requested window", () => {
  const review = reviewEffects([
    { ...current, result: "8% less time per candidate" },
    { ...current, metric: "time to hire" },
    { ...current, period: "2026-10-01 to 2026-10-25" },
  ], sources, window);
  assert.equal(review.measurements.length, 1);
  assert.equal(review.measurements[0].scope, "in_window");
  assert.match(measuredEffectSummary(review), /1 \[current\]/);
  assert.equal(reviewEffects([current], sources, { ...window, from: "2026-10-15" }).measurements[0].scope, "uncertain");
});

test("Missing measurements are filtered from contradictions while an actual disagreement remains", () => {
  const evidence = verifyEvidence({ contradictions: [
    { issue: "отсутствие измерения эффекта по разным этапам", sourceIds: ["guide", "survey"] },
    { issue: "Оценки времени на назначение интервью расходятся", sourceIds: ["current", "comparator"] },
  ] }, sources, []);
  assert.equal(evidence.contradictions.length, 1);
  assert.deepEqual(evidence.contradictions[0].sourceIds, ["current", "comparator"]);
});

test("Old reports still load and Markdown distinguishes a dated search hit from a historical measurement", () => {
  const prior = buildDemoResearch();
  assert.ok(ResearchSchema.safeParse(prior).success);
  const effectReview = reviewEffects([operator], sources, window);
  const report = ResearchSchema.parse({
    ...prior, mode: "live", sources,
    evidence: { sufficiency: "limited", findings: [], contradictions: [], effectReview },
  });
  const md = researchToMarkdown(report);
  assert.match(md, /Исторический контекст/);
  assert.match(md, /February 2026/);
  assert.match(md, /дата в выдаче/);
  assert.match(md, /Запросы с цитатами/);
  assert.match(md, /\[operator\]\(<https:\/\/example\.org\/historical>\)/);
});
