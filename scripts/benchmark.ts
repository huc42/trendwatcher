import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import cases from "../evaluation/cases.json";
import { runResearch } from "../lib/engine";
import { measureRun, proportion } from "../lib/evaluation";
import { UNTRUSTED_EVIDENCE } from "../lib/evidence";
import { callJson, EngineError, hasLlmConfig, hasLlmKey, LLM_MODEL, providerName, type ModelUsage } from "../lib/llm";
import { searchWithFallback, tavily, exa, type SearchAttempt } from "../lib/search";
import { ResearchInputSchema, type Research } from "../lib/types";

const rating = z.object({
  searchRelevance: z.number().int().min(0).max(4),
  sourceQuality: z.number().int().min(0).max(4),
  groundedness: z.number().int().min(0).max(4).nullable(),
  researchCoverage: z.number().int().min(0).max(4),
  notes: z.string().max(600),
});
const expertSchema = z.array(rating.extend({ caseId: z.string(), provider: z.enum(["tavily", "exa"]) }));
type Smoke = {
  check: string;
  status: string;
  error: string | null;
  latencyMs: number;
  costUsd?: number | null;
  credits?: number | null;
  usage?: ModelUsage[];
};
const providers = [tavily, exa];

function option(name: string) {
  return process.argv.slice(2).find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
}
const flag = (name: string) => process.argv.includes(`--${name}`);
const code = (error: unknown) => error instanceof EngineError ? error.code : error instanceof Error && error.name === "TimeoutError" ? "TIMEOUT" : "INTERNAL";

function write(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}

function price(name: string) {
  const value = process.env[name]?.trim();
  if (!value) return null;
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0) throw new EngineError("BENCHMARK_CONFIG", "Некорректная цена в конфигурации.");
  return amount;
}

function requestJudge(question: string, facets: string[], attempts: SearchAttempt[], report: Research | null, onUsage: (u: ModelUsage) => void) {
  const payload = {
    question, facets,
    candidates: attempts.map(({ query, hits }) => ({
      query,
      results: hits.map((h) => ({ title: h.title.slice(0, 100), url: h.url, excerpt: h.content.slice(0, 130) })),
    })),
    reportAvailable: Boolean(report),
    evidence: report?.evidence,
    titles: report?.trends.map((t) => t.name),
    sources: report?.sources.filter((s) => s.evidenceQuote).map((s) => ({ id: s.id, quote: s.evidenceQuote, type: s.evidenceType })),
  };
  return callJson({
    instructions: `Оцени JSON-данные. ${UNTRUSTED_EVIDENCE}
Оценки 0 (нет), 1 (низко), 2 (частично), 3 (хорошо), 4 (полностью). Оцени searchRelevance (попадание в задачу и географию), sourceQuality (пригодность первоисточников), groundedness (поддерживают ли цитаты смысл выводов, null без выводов) и researchCoverage (ответ по ракурсам с доказательствами). Верни строго JSON с этими полями и пояснением notes до 600 символов. Слабый рынок с честно обозначенным дефицитом не считать выдуманным ответом.`,
    input: JSON.stringify(payload),
    maxTokens: 700,
    signal: AbortSignal.timeout(45_000),
    onUsage,
  }, (raw) => {
    const parsed = rating.parse(raw);
    const claims = report?.evidence?.findings.some((f) => f.kind !== "reported_fact");
    return { ...parsed, groundedness: claims ? parsed.groundedness : null };
  }, 0);
}

async function main() {
  const path = option("out") ?? "data/benchmark.json";
  if (existsSync(path)) {
    console.error("Файл результата уже существует. Выберите новый --out.");
    process.exitCode = 1;
    return;
  }
  const researchOnly = flag("compact");
  const maxResults = researchOnly ? 2 : 6;
  const asOf = option("as-of") ?? new Date().toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || new Date(asOf).toISOString().slice(0, 10) !== asOf) throw new Error("Invalid date");
  const selected = cases.filter((c) => !option("case") || option("case") === c.id);
  if (!selected.length) throw new Error("Unknown benchmark case");
  const expert = option("expert") ? expertSchema.parse(JSON.parse(readFileSync(option("expert")!, "utf8"))) : [];
  const pricing = {
    tavilyUsdPerCredit: price("BENCHMARK_TAVILY_USD_PER_CREDIT"),
    exaUsdPerCall: price("BENCHMARK_EXA_USD_PER_CALL"),
    llmInputUsdPerMillion: price("BENCHMARK_LLM_INPUT_USD_PER_MILLION"),
    llmOutputUsdPerMillion: price("BENCHMARK_LLM_OUTPUT_USD_PER_MILLION"),
  };
  type Metrics = ReturnType<typeof measureRun>;
  type Run = {
    caseId: string; provider: string; status: string; error: string | null; latencyMs: number;
    metrics: Metrics; attempts: SearchAttempt[]; usage: ModelUsage[]; report: Research | null;
    estimatedUsd: { search: number | null; llm: number | null; total: number | null }; reportAspects: { findings: number; possibleContradictions: number; trends: number };
    judge: z.infer<typeof rating> | null; judgeError: string | null; judgeUsage: ModelUsage[];
    expert: z.infer<typeof expertSchema>[number] | null;
  };
  const missing = [
    ...(tavily.configured() ? [] : ["TAVILY_API_KEY"]),
    ...(exa.configured() ? [] : ["EXA_API_KEY"]),
    ...(hasLlmKey() ? [] : ["LLM_API_KEY"]),
  ];
  const payload = {
    version: 1,
    dataset: "trendwatcher-increment-2-v1",
    startedAt: new Date().toISOString(),
    asOf,
    periodDays: 365,
    conditions: { providers: providers.map((p) => p.id), maxResults, researchOnly, searchRetries: 0, order: "alternating", timeoutMs: 270_000, llm: providerName(), llmModel: LLM_MODEL(), judge: flag("judge"), pricing },
    cases: selected,
    status: !flag("live") || missing.length ? "blocked" : "running",
    blockers: [...missing.map((name) => `Missing ${name}`), ...(!flag("live") ? ["Live execution is opt-in (--live)."] : [])],
    smoke: [] as Smoke[],
    runs: [] as Run[],
    comparison: [] as unknown[],
  };
  const save = () => write(path, payload);
  if (payload.status === "blocked") {
    save();
    console.log(`Benchmark blocked. See ${path}.`);
    process.exitCode = missing.length && flag("live") ? 1 : 0;
    return;
  }
  if (!hasLlmConfig() || !process.env.LLM_MODEL?.trim() || LLM_MODEL().includes(",")) {
    payload.status = "blocked";
    payload.blockers.push("Set one explicit LLM_MODEL to fix the matched benchmark LLM.");
    save();
    process.exitCode = 1;
    return;
  }

  save();
  const end = asOf;
  const start = new Date(Date.parse(end) - payload.periodDays * 864e5).toISOString().slice(0, 10);
  for (const provider of providers) {
    const started = performance.now();
    let charges: Pick<Smoke, "costUsd" | "credits"> = { costUsd: null, credits: null };
    try {
      const result = await searchWithFallback([provider], selected[0].queries[0].query, {
        startDate: start, endDate: end, maxResults: 1, retries: 0, signal: AbortSignal.timeout(20_000),
      });
      charges = { costUsd: result.costUsd, credits: result.credits };
      if (!result.hits.some((h) => h.content.trim())) throw new EngineError("NO_RESULTS", "No usable excerpt in smoke result.");
      payload.smoke.push({ check: provider.id, status: "passed", error: null, latencyMs: Math.round(performance.now() - started), ...charges });
    } catch (error) {
      payload.smoke.push({ check: provider.id, status: "failed", error: code(error), latencyMs: Math.round(performance.now() - started), ...charges });
    }
    save();
  }
  if (payload.smoke.every((check) => check.status === "passed")) {
    const started = performance.now();
    const usage: ModelUsage[] = [];
    try {
      await callJson({
        instructions: 'Return the JSON object {"ok":true}.', input: "Connection check", maxTokens: 256, signal: AbortSignal.timeout(25_000), onUsage: (entry) => usage.push(entry),
      }, (raw) => z.object({ ok: z.literal(true) }).parse(raw), 0);
      payload.smoke.push({ check: "llm", status: "passed", error: null, latencyMs: Math.round(performance.now() - started), usage });
    } catch (error) {
      payload.smoke.push({ check: "llm", status: "failed", error: code(error), latencyMs: Math.round(performance.now() - started), usage });
    }
  }
  save();
  if (payload.smoke.some((check) => check.status === "failed")) {
    payload.status = "smoke_failed";
    save();
    console.error(`Benchmark stopped after smoke. See ${path}.`);
    process.exitCode = 1;
    return;
  }

  for (const [index, scenario] of selected.entries()) {
    for (const provider of index % 2 ? [...providers].reverse() : providers) {
      const attempts: SearchAttempt[] = [];
      const usage: ModelUsage[] = [];
      const judgeUsage: ModelUsage[] = [];
      const started = performance.now();
      let report: Research | null = null;
      let error: string | null = null;
      try {
        report = await runResearch(ResearchInputSchema.parse({ ...scenario, periodDays: payload.periodDays }), () => {},
          AbortSignal.timeout(payload.conditions.timeoutMs), {
            providers: [provider], asOf, queries: scenario.queries, maxResults, researchOnly, searchRetries: 0,
            onSearch: (a) => attempts.push(a), onUsage: (u) => usage.push(u),
          });
      } catch (cause) {
        error = code(cause);
      }
      const latencyMs = Math.round(performance.now() - started);
      const metrics = measureRun(attempts, usage, report, scenario.keywords, start, end, scenario.queries.length);
      const allSearchSucceeded = metrics.searchRequestFailureRate === 0;
      const searchEstimate = metrics.searchCostUsd ?? (
        provider.id === "tavily" && metrics.searchCredits !== null && pricing.tavilyUsdPerCredit !== null
          ? metrics.searchCredits * pricing.tavilyUsdPerCredit
          : provider.id === "exa" && allSearchSucceeded && pricing.exaUsdPerCall !== null ? attempts.length * pricing.exaUsdPerCall : null
      );
      const llmEstimate = metrics.inputTokens !== null && metrics.outputTokens !== null &&
        pricing.llmInputUsdPerMillion !== null && pricing.llmOutputUsdPerMillion !== null
        ? (metrics.inputTokens * pricing.llmInputUsdPerMillion + metrics.outputTokens * pricing.llmOutputUsdPerMillion) / 1e6 : null;
      payload.runs.push({
        caseId: scenario.id, provider: provider.id, status: error === "NO_RESULTS" ? "no_results" : error ? "failed" : "completed", error, latencyMs,
        metrics, attempts, usage, report, estimatedUsd: { search: searchEstimate, llm: llmEstimate, total: searchEstimate !== null && llmEstimate !== null ? searchEstimate + llmEstimate : null },
        reportAspects: { findings: report?.evidence?.findings.length ?? 0, possibleContradictions: report?.evidence?.contradictions.length ?? 0, trends: report?.trends.length ?? 0 },
        judge: null, judgeError: null, judgeUsage,
        expert: expert.find((r) => r.caseId === scenario.id && r.provider === provider.id) ?? null,
      });
      save();
      console.log(`${scenario.id} / ${provider.id}: ${error ?? "completed"}`);
      if (error === "QUOTA" || error === "AUTH" || error === "MODEL_UNAVAILABLE") {
        payload.status = "interrupted";
        payload.blockers.push(error);
        save();
        process.exitCode = 1;
        return;
      }
    }
  }
  if (flag("judge")) {
    for (const run of payload.runs) {
      const scenario = selected.find((c) => c.id === run.caseId);
      if (!scenario || !run.report || !run.attempts.some((a) => a.hits.length)) continue;
      try {
        run.judge = await requestJudge(`${scenario.geography} · ${scenario.market} · ${scenario.question}`, scenario.queries.map((q) => q.angle), run.attempts, run.report, (u) => run.judgeUsage.push(u));
      } catch (cause) {
        run.judgeError = code(cause);
      }
      save();
      if (run.judgeError === "QUOTA" || run.judgeError === "AUTH") {
        payload.blockers.push(`judge: ${run.judgeError}`);
        break;
      }
    }
  }
  const ratedMetrics = ["searchRelevance", "sourceQuality", "groundedness", "researchCoverage"] as const;
  payload.comparison = providers.map((provider) => {
    const runs = payload.runs.filter((r) => r.provider === provider.id);
    const mean = (values: (number | null | undefined)[]) => {
      const known = values.filter((x): x is number => x != null);
      return { mean: proportion(known.reduce((sum, n) => sum + n, 0), known.length), measured: known.length };
    };
    return {
      provider: provider.id,
      cases: runs.length,
      noResults: runs.filter((r) => r.status === "no_results").length,
      completedWithoutQuotes: runs.filter((r) => r.report?.evidence?.sufficiency === "insufficient").length,
      reportsWithClaims: runs.filter((r) => r.report?.evidence?.findings.some((f) => f.kind !== "reported_fact")).length,
      queryCoverageIncludingFailures: mean(runs.map((r) => r.metrics.evidencedQueryCoverage ?? 0)),
      failureRate: proportion(runs.filter((r) => r.status === "failed").length, runs.length),
      latencyMs: mean(runs.map((r) => r.latencyMs)),
      searchCostUsd: mean(runs.map((r) => r.estimatedUsd.search)),
      searchCredits: mean(runs.map((r) => r.metrics.searchCredits)),
      estimatedTotalUsd: mean(runs.map((r) => r.estimatedUsd.total)),
      inputTokens: mean(runs.map((r) => r.metrics.inputTokens)),
      outputTokens: mean(runs.map((r) => r.metrics.outputTokens)),
      deterministic: Object.fromEntries([
        "lexicalRelevanceProxy", "classifiedPrimaryShare", "hostDiversity", "inPeriodMissingExcerptShare", "consideredQuoteYield", "knownDateShare", "freshnessWithinWindow", "groundedCitationIntegrity", "evidencedQueryCoverage", "searchRequestFailureRate",
      ].map((key) => [key, mean(runs.map((r) => r.metrics[key as keyof Metrics] as number | null))])),
      judge: Object.fromEntries(ratedMetrics.map((key) =>
        [key, mean(runs.map((r) => r.judge?.[key]))])),
      expert: Object.fromEntries(ratedMetrics.map((key) =>
        [key, mean(runs.map((r) => r.expert?.[key]))])),
    };
  });
  payload.status = "completed";
  save();
}

void main().catch((error: unknown) => {
  console.error(`Benchmark: ${code(error)}. Проверьте параметры, файл экспертных оценок и путь вывода.`);
  process.exitCode = 1;
});
