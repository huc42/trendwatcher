/**
 * Engine tests with MOCKED providers (Tavily search + OpenAI-compatible chat completions).
 * No network, no keys. These do not prove that live search works — see README "Тесты".
 */
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { POST as postCampaign } from "../app/api/campaign/route";
import { POST as postResearch } from "../app/api/research/route";
import { GET as getStatus } from "../app/api/status/route";
import { callJson } from "../lib/llm";
import { productTestsFrom } from "../lib/product-test";
import { researchToMarkdown } from "../lib/export";
import { expandEffectSources } from "../lib/effect-extraction";
import { corroboratedDemandTrend, demandComparison, evidenceCoverage, sourceDemandQuery } from "../lib/demand-evidence";
import { asksForCrossIndustrySearch, isProductionContext } from "../lib/product-discovery";
import { hitsToSources } from "../lib/sanitize";
import { sourceMarketRelevance } from "../lib/russia-market";
import { analyzeEvidence, planQueries, runResearch } from "../lib/engine";
import { researchKpis, trendEvidence } from "../lib/analytics";
import { acquireResearch, corsHeaders } from "../lib/guard";
import { ResearchSchema, type ResearchEvent, type ResearchInput } from "../lib/types";

const input: ResearchInput = {
  market: "Urban mobility", brand: "Aoba Cycles", brandDescription: "", geography: "Japan", periodDays: 90,
  question: "Как меняется спрос на компактные электровелосипеды?", audience: "",
};

type Mode = "ok" | "empty" | "searchFail" | "auth" | "quotaThenFallback" | "noTrends" | "badSearch" | "badAnalysis" | "noExcerpt" | "badQuote";
let mode: Mode = "ok";
let searchCalls = 0;
const modelsUsed: string[] = [];
const prompts: string[] = [];
const searchWindows: { start_date: string; end_date: string; include_published_date: boolean }[] = [];
const recent = new Date(Date.now() - 20 * 864e5).toISOString().slice(0, 10);
const old = "2019-01-01";

const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  ({ ok: status < 400, status, headers: new Headers(headers), json: async () => data }) as unknown as Response;
const chat = (obj: unknown) => json({ choices: [{ message: { content: JSON.stringify(obj) } }] });

function installFetch() {
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (url.includes("tavily")) {
      searchCalls++;
      searchWindows.push(body);
      if (mode === "badSearch") return json({ results: null });
      if (mode === "auth") return json({ detail: { error: "Unauthorized" } }, 401);
      if (mode === "searchFail") return json({ error: "boom" }, 500);
      if (mode === "empty") return json({ results: [] });
      const i = searchCalls;
      return json({
        results: [
          { title: "Survey: bikes replace car trips", url: "https://research.org/survey?utm_source=feed", content: mode === "noExcerpt" ? "" : "Mobility Survey 2026 finds more commuter trips by bike.", published_date: recent, score: 0.9 },
          { title: `Outlet ${i} covers the mobility survey`, url: `https://outlet${i}.com/news`, content: mode === "noExcerpt" ? "" : "According to Mobility Survey 2026, commuters are switching.", published_date: recent, score: 0.8 },
          { title: `Brand ${i} launches a compact bicycle`, url: `https://brand${i}.com/press`, content: mode === "noExcerpt" ? "" : `Brand ${i} launched a compact e-bike this year.`, published_date: null, score: 0.7 },
          { title: "Ancient article", url: `https://old${i}.com/x`, content: "old", published_date: old, score: 0.5 },
        ],
      });
    }
    // chat completions
    modelsUsed.push(body.model);
    if (mode === "auth") return json({ error: { message: "invalid key" } }, 401);
    if (mode === "quotaThenFallback" && body.model === "model-a") return json({ error: { message: "Rate limit reached: tokens per day (TPD)" } }, 429);
    const sys: string = body.messages[0].content;
    const user: string = body.messages[1].content;
    prompts.push(user);
    if (user.includes("Сформируй ровно 6")) return chat({ queries: Array.from({ length: 6 }, (_, k) => ({ angle: `A${k}`, query: `q${k}` })) });
    if (sys.includes("Работаешь только с переданными фрагментами")) {
      const ids = JSON.parse(user.split("Публикации:\n")[1].split("\n\n")[0]) as { id: string; title: string; passages: unknown[] }[];
      return chat({
        items: ids.map(({ id, title, passages }) => ({
          id, quoteIndex: mode === "badQuote" ? passages.length : 0, relevant: true, sourceName: "Src", summary: `Summary of ${title}`, signal: "signal",
          evidenceType: /survey/i.test(title) && !/Outlet/.test(title) ? "primary_research" : /launch/i.test(title) ? "company_announcement" : "news",
          originHint: /survey/i.test(title) ? "Mobility Survey 2026" : `Launch ${id}`, geography: "Япония",
        })),
      });
    }
    if (user.includes("Сгруппируй публикации")) {
      if (mode === "badAnalysis") return chat({ title: "Incomplete response" });
      const items = JSON.parse(user.split("Публикации (используй только эти ID):\n")[1].split("\n\n")[0]) as { id: string; origin: string }[];
      const study = items.filter((item) => /survey/i.test(item.origin)).map((item) => item.id);
      const launch = items.filter((item) => /launch/i.test(item.origin)).map((item) => item.id);
      const observations = [
        ...study.map((s, k) => ({ id: `OS${k}`, title: "study", kind: "survey", primarySourceId: s, sourceIds: [s], independence: "confirmed" })),
        ...launch.map((s, k) => ({ id: `OL${k}`, title: "launch", kind: "launch", primarySourceId: s, sourceIds: [s], independence: "confirmed" })),
      ];
      const sc = { value: 90, rationale: "r" };
      const trends = mode === "noTrends" ? [] : [
        { name: "Humanization", category: "Культура", shortDescription: "d", opportunity: "o", overview: { description: "d", whatChanges: "w", whyNow: "n", consumerNeeds: ["c"], whyForBrand: "b", limitations: ["l"] }, observationIds: observations.filter((o) => o.id.startsWith("OS")).map((o) => o.id), scores: { relevance: sc, evidence: sc, recency: sc, product: sc, advertising: sc } },
        { name: "Launches", category: "Продукт", shortDescription: "d", opportunity: "o", overview: {}, observationIds: observations.filter((o) => o.id.startsWith("OL")).map((o) => o.id), scores: { relevance: sc, evidence: sc, recency: sc, product: sc, advertising: sc } },
      ];
      return chat({ title: "T", executiveSummary: "E", limitations: ["L"], observations, trends });
    }
    const firstId = user.match(/"id":"(S\d+_\d+)"/)?.[1] ?? "none";
    return chat({
      productOpportunity: { insight: "i", problem: "p", solution: "s", audience: "a", hypothesis: "h", quickTest: "q", successMetric: "m", risks: ["r"] },
      campaign: { name: "C", insight: "i", tension: "t", bigIdea: "b", keyMessage: "k", slogan: "s", audience: "a", toneOfVoice: "t", channels: [{ channel: "TV", role: "r" }], creatives: [{ format: "f", title: "t", description: "d" }], socialPost: "p", videoConcept: "v", abTest: "ab", kpis: ["k"], evidenceLinks: [{ claim: "c", sourceIds: [firstId, "FAKE"] }] },
    });
  };
}

beforeEach(() => {
  process.env.LLM_API_KEY = "test-llm";
  process.env.TAVILY_API_KEY = "test-search";
  process.env.LLM_MODEL = "model-a,model-b";
  delete process.env.LLM_BASE_URL;
  delete process.env.SEARCH_PROVIDERS;
  delete process.env.EXA_API_KEY;
  process.env.ALLOWED_ORIGINS = "https://huc42.github.io";
  delete process.env.RESEARCH_PER_IP_PER_HOUR;
  delete process.env.MAX_CONCURRENT_RESEARCH;
  delete process.env.LIVE_ACCESS_TOKEN;
  delete process.env.EFFECT_PAGE_EXTRACT;
  mode = "ok";
  prompts.length = 0;
  searchWindows.length = 0;
  searchCalls = 0;
  modelsUsed.length = 0;
  installFetch();
});

test("Research-only reports retain inline product tests without generating campaigns", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const response = await original(url, init);
    if (!String(init?.body).includes("Сгруппируй публикации")) return response;
    const analysis = JSON.parse((await response.json()).choices[0].message.content);
    analysis.trends[0].productOpportunity = {
      insight: "case", problem: "friction", solution: "tool", audience: "user", hypothesis: "trial",
      quickTest: "two groups", successMetric: "conversion", risks: [],
    };
    return chat(analysis);
  };
  const result = await runResearch(input, () => {}, undefined, {
    researchOnly: true, queries: [{ angle: "usage", query: "q" }], maxResults: 2,
  });
  assert.equal(result.trends[0].productOpportunity?.hypothesis, "trial");
  assert.equal(result.trends[0].campaigns.length, 0);
  assert.equal(prompts.length, 2);
  assert.ok(ResearchSchema.safeParse(result).success);
});

test("Happy path: dedup, period filter, reprint merge, campaigns linked to real sources", async () => {
  mode = "ok";
  const events: ResearchEvent[] = [];
  const r = await runResearch(input, (e) => events.push(e));
  assert.ok(ResearchSchema.safeParse(r).success);
  assert.equal(r.mode, "live");
  assert.equal(r.stats.duplicateUrls, 5, "same study URL (with utm) from 6 searches → 5 duplicates");
  assert.ok(r.sources.every((s) => !s.url!.includes("old")), "publications older than the period are filtered out");
  assert.equal(r.sources.length, 13); // 1 study + 6 outlets + 6 launches
  const human = r.trends.find((t) => t.name === "Humanization")!;
  const ev = trendEvidence(r, human);
  assert.equal(ev.publications, 7);
  assert.equal(ev.independent, 1, "7 publications about one survey = 1 independent observation");
  assert.equal(ev.reprints, 6);
  assert.ok(ev.isWeakSignal);
  assert.equal(human.scores.evidence.value, 40, "evidence capped for single observation");
  assert.equal(researchKpis(r).independent, 7);
  for (const t of r.trends) {
    assert.ok(t.productOpportunity);
    assert.ok(t.campaigns[0].evidenceLinks.every((l) => l.sourceIds.every((id) => r.sources.some((s) => s.id === id))));
  }
  const done = events.filter((e) => e.type === "stage" && e.status === "done").map((e) => (e as { stage: string }).stage);
  assert.deepEqual(done, ["plan", "search", "extract", "cluster", "score", "creative", "report"]);
});

test("A free-form question flows through planning and analysis without a default brand or market", async () => {
  const task = { ...input, market: "", brand: "", geography: "" };
  const report = await runResearch(task, () => {});
  assert.equal(searchCalls, 6);
  assert.ok(prompts[0].includes(task.question));
  assert.match(prompts[0], /Используй географию из вопроса/);
  assert.doesNotMatch(prompts.join(" "), /Pedigree|Aoba Cycles|Urban mobility/);
  assert.deepEqual(report.input, task);
  assert.ok(ResearchSchema.safeParse(report).success);
});

test("Search planning removes word-order duplicates and preserves distinct local queries and operators", async (t) => {
  const queries = [
    { angle: "Спрос", query: "Norge  elbil hurtiglading 2026" },
    { angle: "Повтор", query: "2026 Hurtiglading elbil Norge?" },
    { angle: "Регион", query: "Norge elbil hurtiglading 2026 fylker" },
    { angle: "Мощность", query: "ladestasjoner effekt kapasitetsbegrensninger Norge" },
    { angle: "Первичный документ", query: "site:ssb.no elbil lading Norge" },
    { angle: "Отчёт оператора", query: "site:nve.no elbil lading Norge" },
  ];
  const mock = t.mock.method(globalThis, "fetch", async () => chat({ queries }));
  const task = { ...input, brand: "", geography: "Норвегия", question: "Где в Норвегии растёт сеть зарядок?" };
  const plan = await planQueries(task, {}, "2026-12-23");
  assert.deepEqual(plan, queries.filter((q) => q.angle !== "Повтор").map((q) => ({ ...q, query: q.query.replace(/\s+/gu, " ") })));
  assert.equal(mock.mock.callCount(), 1);
  const trade = [
    { angle: "Экспорт Норвегии", query: "electric vehicle trade from Norway to Sweden" },
    { angle: "Экспорт Швеции", query: "electric vehicle trade from Sweden to Norway" },
  ];
  mock.mock.mockImplementation(async () => chat({ queries: trade }));
  assert.deepEqual(await planQueries(task, {}, "2026-12-23"), trade);
});

test("Search planning removes API date filters from search text and requests local language", async (t) => {
  const queries = [
    { angle: "Спрос", query: "中国 零售 AI 2026 12 23" },
    { angle: "Операции", query: "中国 门店 2026-06-26..2026-12-23" },
    { angle: "Цены", query: "корма Россия 2026 12 2026 6" },
    { angle: "Эффект", query: "中国 零售 2026..12" },
    { angle: "Период", query: "корма Россия 2026 последние 180 дней .. дата сегодня" },
  ];
  const mock = t.mock.method(globalThis, "fetch", async () => chat({ queries }));
  const china = { ...input, brand: "", geography: "Китай", question: "Как меняется применение AI в рознице Китая?" };
  const plan = await planQueries(china, {}, "2026-12-23");
  assert.deepEqual(plan.map((q) => q.query), ["中国 零售 AI 2026", "中国 门店 2026", "корма Россия 2026", "中国 零售 2026"]);
  const body = JSON.parse(String(mock.mock.calls[0].arguments[1]?.body));
  assert.match(body.messages[1].content, /первые 2 query пиши по-китайски/);
  assert.doesNotMatch(body.messages[1].content, /2026-12-23/);
});

test("A request for measured outcomes reports the evidence gap after a successful search", async () => {
  const task = { ...input, question: "Где измерили эффект новых решений для городской мобильности?" };
  const report = await runResearch(task, () => {}, undefined, {
    queries: [{ angle: "Мобильность", query: "q" }], asOf: new Date().toISOString().slice(0, 10),
  });
  assert.ok(report.sources.some((source) => source.evidenceQuote));
  assert.deepEqual(report.evidence?.effectReview?.measurements, []);
  assert.equal(report.trends.length, 0);
  assert.ok(report.evidence?.findings.every((finding) => finding.kind === "reported_fact"));
  assert.ok(report.sources.every((source) => source.summary === (source.excerpt ?? "") &&
    source.signal === "Измеренный эффект в заданном периоде не подтверждён."));
  assert.notEqual(report.evidence?.sufficiency, "corroborated");
  assert.match(report.executiveSummary, /не найдено измерений эффекта/);
  assert.ok(ResearchSchema.safeParse(report).success);
  assert.ok(prompts.some((prompt) => prompt.includes("В effects верни")));
});

test("An explicitly dated older page survives as context but cannot support current findings", async () => {
  process.env.EFFECT_PAGE_EXTRACT = "1";
  mode = "noTrends";
  const baseFetch = globalThis.fetch;
  let extractCalls = 0;
  globalThis.fetch = async (endpoint, req) => {
    if (String(endpoint).endsWith("/extract")) {
      extractCalls++;
      const { urls } = JSON.parse(String(req?.body)) as { urls: string[] };
      assert.ok(urls.length <= 3);
      return Response.json({ results: [
        { url: urls[0], raw_content: "Published date\n2020-03-03\nMobility Survey 2026 finds more commuter trips by bike." },
        { url: "https://unrelated.example/page", raw_content: "Published date\n2020-01-01" },
      ], usage: { credits: 1 } });
    }
    return baseFetch(endpoint, req);
  };
  const task = { ...input, question: "Где измерили эффект новых решений для городской мобильности?" };
  const report = await runResearch(task, () => {}, undefined, {
    queries: [{ angle: "Мобильность", query: "q" }], maxResults: 3,
  });
  assert.equal(extractCalls, 1);
  const older = report.sources.find((source) => source.publishedOnPage === "2020-03-03");
  assert.ok(older);
  assert.ok(older.excerpt?.includes(" … "));
  assert.ok(report.sources.some((source) => !source.publishedOnPage));
  assert.ok(!report.evidence?.findings.some((f) => f.sourceIds.includes(older.id)));
  assert.ok(report.limitations.some((limit) => limit.includes("1 из 3")));
});

test("Two different requests produce independent research ids and inputs", async () => {
  mode = "ok";
  const a = await runResearch(input, () => {});
  const b = await runResearch({ ...input, brand: "CeraVe", market: "Skincare" }, () => {});
  assert.notEqual(a.id, b.id);
  assert.equal(b.input.brand, "CeraVe");
  const plan = prompts[0];
  for (const field of [input.brand, input.market, input.geography, input.question]) assert.ok(plan.includes(field));
  assert.ok(!plan.includes("Pedigree"));
  const start = new Date(Date.now() - input.periodDays * 864e5).toISOString().slice(0, 10);
  const end = new Date().toISOString().slice(0, 10);
  assert.equal(searchWindows.length, 12);
  for (const window of searchWindows) {
    assert.equal(window.start_date, start);
    assert.equal(window.end_date, end);
    assert.equal(window.include_published_date, true);
  }
});

test("Not enough evidence → honest empty result (no trends), not an error and not demo data", async () => {
  mode = "noTrends";
  const r = await runResearch(input, () => {});
  assert.equal(r.trends.length, 0);
  assert.equal(r.mode, "live");
  assert.ok(r.sources.length > 0);
});

test("JSON validation failure at the provider obeys the bounded JSON retry budget", async () => {
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? json({ error: { code: "json_validate_failed", message: "provider output" } }, 400)
    : chat({ ok: true });
  assert.deepEqual(await callJson({ instructions: "JSON", input: "" }, (data) => data), { ok: true });
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(callJson({ instructions: "JSON", input: "" }, (data) => data, 0), { code: "BAD_JSON" });
  assert.equal(calls, 1);
});

test("Daily quota on first model → falls back to next model", async () => {
  mode = "quotaThenFallback";
  const r = await runResearch(input, () => {});
  assert.ok(r.trends.length > 0);
  assert.ok(modelsUsed.includes("model-b"));
});

test("No results → NO_RESULTS", async () => {
  mode = "empty";
  await assert.rejects(runResearch(input, () => {}), (e: { code: string }) => e.code === "NO_RESULTS");
});

test("Search service failing → SEARCH_FAILED", async () => {
  mode = "searchFail";
  await assert.rejects(runResearch(input, () => {}), (e: { code: string }) => e.code === "SEARCH_FAILED");
});

test("Invalid key → AUTH", async () => {
  mode = "auth";
  await assert.rejects(runResearch(input, () => {}), (e: { code: string }) => e.code === "AUTH");
});

test("Missing keys → NO_API_KEY", async () => {
  delete process.env.LLM_API_KEY;
  await assert.rejects(runResearch(input, () => {}), (e: { code: string }) => e.code === "NO_API_KEY");
});

test("Guard: per-IP hourly limit, concurrency and CORS allow-list", () => {
  process.env.RESEARCH_PER_IP_PER_HOUR = "2";
  process.env.MAX_CONCURRENT_RESEARCH = "5";
  const a = acquireResearch("1.1.1.1");
  const b = acquireResearch("1.1.1.1");
  const c = acquireResearch("1.1.1.1");
  assert.ok(a.ok && b.ok);
  assert.ok(!c.ok && c.code === "RATE_LIMIT");
  if (a.ok) a.release();
  if (b.ok) b.release();
  process.env.MAX_CONCURRENT_RESEARCH = "1";
  const d = acquireResearch("2.2.2.2");
  const e = acquireResearch("3.3.3.3");
  assert.ok(d.ok && !e.ok && e.code === "BUSY");
  if (d.ok) d.release();
  const ok = corsHeaders(new Request("https://x", { headers: { origin: "https://huc42.github.io" } }));
  const bad = corsHeaders(new Request("https://x", { headers: { origin: "https://evil.example" } }));
  assert.equal(ok["Access-Control-Allow-Origin"], "https://huc42.github.io");
  assert.equal(bad["Access-Control-Allow-Origin"], undefined);
});

test("Malformed Tavily response is distinct from an empty search", async () => {
  mode = "badSearch";
  await assert.rejects(runResearch(input, () => {}), { code: "BAD_SEARCH_RESPONSE" });
});

test("An incomplete model response cannot pass as an evidence report", async () => {
  mode = "badAnalysis";
  await assert.rejects(runResearch(input, () => {}), { code: "BAD_JSON" });
});

test("OpenAI Chat Completions uses the configured model and endpoint", async () => {
  process.env.LLM_MODEL = "gpt-4o-mini";
  process.env.LLM_BASE_URL = "https://api.openai.com/v1/";
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    const body = JSON.parse(String(init?.body));
    assert.equal(url, "https://api.openai.com/v1/chat/completions");
    assert.equal(body.model, "gpt-4o-mini");
    assert.equal(body.max_completion_tokens, 2048);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.response_format.type, "json_object");
    return chat({ ok: true });
  };
  assert.deepEqual(await callJson({ instructions: "Return JSON", input: "Check", maxTokens: 2048 }, (data) => data), { ok: true });
  assert.equal(calls, 1);
});

test("An unavailable model is skipped in favor of a configured fallback", async () => {
  const attempted: string[] = [];
  globalThis.fetch = async (_url, init) => {
    const { model } = JSON.parse(String(init?.body));
    attempted.push(model);
    if (attempted.length === 1) return json({ error: { code: "model_decommissioned" } }, 400);
    return chat({ model });
  };
  const result = await callJson({ instructions: "Return JSON", input: "Check" }, (data) => data);
  assert.equal(attempted.length, 2);
  assert.notEqual(attempted[0], attempted[1]);
  assert.deepEqual(result, { model: attempted[1] });
});

test("A provider HTTP error cannot leak text echoed by the provider", async () => {
  globalThis.fetch = async () => json({ error: { message: "provider echoed test-llm" } }, 400);
  await assert.rejects(callJson({ instructions: "Return JSON", input: "Check" }, (data) => data), (e: Error & { code?: string }) => {
    assert.equal(e.code, "API_ERROR");
    assert.ok(!e.message.includes("test-llm"));
    return true;
  });
});

test("LLM timeout applies while reading the response body", async () => {
  const keepAlive = setInterval(() => {}, 1_000);
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    calls++;
    return {
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    } as Response;
  };
  try {
    await assert.rejects(callJson({ instructions: "", input: "", timeoutMs: 10 }, (data) => data), { code: "TIMEOUT" });
    assert.equal(calls, 2);
  } finally {
    clearInterval(keepAlive);
  }
});

const researchRequest = () => new Request("http://localhost/api/research", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });

test("Status checks configuration without spending provider quota, and missing keys return HTTP 503", async () => {
  const checked = await getStatus(new Request("http://localhost/api/status")).json();
  assert.equal(checked.available, true);
  assert.equal(checked.providerCheck, "not_checked");
  assert.equal(modelsUsed.length, 0);
  assert.equal(searchCalls, 0);

  delete process.env.TAVILY_API_KEY;
  const response = await postResearch(researchRequest());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "NO_API_KEY");
});

test("Research route streams a terminal result for a non-demo request", async () => {
  const original = globalThis.fetch;
  const reports = [
    { title: "Трудоустройство выпускников в России", url: "https://research.org/russia",
      content: "В России доля выпускников с предложением работы составила 32% в выборке исследования.", published_date: recent },
    { title: "Career navigation in France", url: "https://research.org/france",
      content: "A French trial enrolled young applicants in a career navigation program.", published_date: recent },
    { title: "Рынок первой работы", url: "https://other.ru/article",
      content: "Выпускники всё чаще пользуются карьерными сервисами для поиска вакансий.", published_date: recent },
  ];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    const prompt = body.messages?.[1]?.content ?? "";
    if (prompt.includes('scope="russia"')) return chat({ queries: [
      { angle: "Спрос", query: "статистика первой работы", scope: "russia" },
      { angle: "Барьеры", query: "барьеры поиска стажировки в России", scope: "russia" },
      { angle: "Вакансии", query: "динамика вакансий для начинающих специалистов", scope: "russia" },
      { angle: "Ошибка языка", query: "graduate job search in China", scope: "russia" },
      { angle: "Сопоставление", query: "youth career navigation trial France", scope: "international" },
      { angle: "Лишний ракурс", query: "career experiments Korea", scope: "international" },
    ] });
    if (String(url).includes("tavily")) {
      searchWindows.push(body);
      return json({ results: reports });
    }
    if (prompt.includes("Публикации:\n")) {
      const items = JSON.parse(prompt.split("Публикации:\n")[1].split("\n\n")[0]);
      return chat({ items: items.map(({ id, title }: { id: string; title: string }) => ({
        id, relevant: true, quoteIndex: 0,
        geography: title === reports[1].title ? "Франция" : "Россия",
      })) });
    }
    if (body.messages[0].content.includes("проектируешь продуктовые эксперименты")) {
      prompts.push(prompt);
      const { publication } = JSON.parse(prompt);
      const idea = { solution: "Показать условия стажировки", hypothesis: "Прозрачные условия помогают начать отклик",
        segment: "Выпускники", action: "Пользователь откликнулся на стажировку", days: 14,
        guardrail: "отозван отклик", basis: publication.quote };
      return chat({ productTests: [{ ...idea, sourceId: "S1_2" }, { ...idea, sourceId: publication.id }] });
    }
    return original(url, init);
  };
  const response = await postResearch(researchRequest());
  assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
  const result = events.at(-1);
  assert.equal(result.type, "result");
  assert.equal(result.research.mode, "live");
  const report = ResearchSchema.parse(result.research);
  assert.deepEqual(report.input, { ...input, geography: "Россия" });
  assert.equal(searchWindows.length, 4);
  assert.equal(report.searchQueries.filter((q) => q.scope === "international").length, 1);
  assert.ok(report.searchQueries.filter((q) => q.scope === "russia").every((q) => /росси/iu.test(q.query)));
  assert.deepEqual(report.sources.map((s) => s.marketRelevance), ["russia", "international", "unconfirmed"]);
  const localId = report.sources[0].id;
  assert.ok(report.evidence?.findings.length);
  assert.ok(report.evidence.findings.every((f) => f.sourceIds.every((id) => id === localId)));
  assert.deepEqual(report.productTests?.map((t) => t.sourceIds), [[localId]]);
  assert.equal(report.trends.length, 0);
  assert.equal(prompts.filter((p) => p.includes("Сгруппируй публикации")).length, 0);
  assert.match(prompts.at(-1)!, /Трудоустройство выпускников в России/);
  assert.doesNotMatch(prompts.at(-1)!, /Career navigation in France|Рынок первой работы/);
  assert.match(report.productTests![0].quickTest, /Контрольная группа.*14 дней/);
  assert.match(report.productTests![0].hypothesis, /откликнулся/);
  assert.match(report.productTests![0].successMetric, /всех назначенных/);
  const md = researchToMarkdown(report).split("## Что проверить в продукте")[1].split("## Выводы")[0];
  assert.ok(md.includes(reports[0].content) && md.includes(reports[0].url) && md.includes("отозван отклик"));
});

test("Canceling the response releases the research concurrency slot", async () => {
  process.env.MAX_CONCURRENT_RESEARCH = "1";
  let requestStarted!: () => void;
  const started = new Promise<void>((resolve) => { requestStarted = resolve; });
  globalThis.fetch = async (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    requestStarted();
  });
  const response = await postResearch(researchRequest());
  await started;
  await response.body?.cancel();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const slot = acquireResearch("cancellation-test");
  assert.ok(slot.ok);
  if (slot.ok) slot.release();
});

test("Campaign generation requires evidence before calling the model", async () => {
  const research = await runResearch(input, () => {});
  const before = modelsUsed.length;
  const response = await postCampaign(new Request("http://localhost/api/campaign", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "regenerate", input, trend: research.trends[0], sources: [] }),
  }));
  assert.equal(response.status, 422);
  assert.equal((await response.json()).code, "INSUFFICIENT_EVIDENCE");
  assert.equal(modelsUsed.length, before);
});

test("Unavailable content produces a weak report with no trends or generated facts", async () => {
  mode = "noExcerpt";
  const report = await runResearch({ ...input, brand: "" }, () => {});
  assert.equal(report.input.brand, "");
  assert.equal(report.evidence?.sufficiency, "insufficient");
  assert.equal(report.sources.length, 13);
  assert.equal(report.stats.missingContent, 13);
  assert.deepEqual(report.stats.evidenceFunnel, {
    inPeriod: 13, missingExcerpt: 13, considered: 0, irrelevant: 0, quoted: 0,
  });
  assert.deepEqual(report.trends, []);
  assert.equal(modelsUsed.length, 1, "only the planner used the model");
});

test("Invented quotes cannot become evidence or feed trend generation", async () => {
  mode = "badQuote";
  const report = await runResearch(input, () => {});
  assert.equal(report.evidence?.sufficiency, "insufficient");
  assert.deepEqual(report.evidence?.findings, []);
  assert.deepEqual(report.trends, []);
  assert.ok(report.sources.every((s) => !s.evidenceQuote));
});


test("Groq smoke respects an explicit low completion token limit", async () => {
  globalThis.fetch = async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).max_tokens, 256);
    return chat({ ok: true });
  };
  assert.deepEqual(await callJson({ instructions: "Return JSON", input: "Smoke", maxTokens: 256 }, (raw) => raw, 0), { ok: true });
});

test("Russian product tests require a dated exact observation, a comparable action and a verifiable citation", async () => {
  const quote = "В России 62% опрошенных предпочитают самовывоз из магазина.";
  const [base] = hitsToSources([{ title: "Опрос покупателей", url: "https://shop.example/survey", content: quote,
    publishedDate: recent }], "q", "S");
  const source = { ...base, evidenceQuote: quote, marketRelevance: "russia" as const };
  const draft = { sourceId: source.id, basis: "предпочитают самовывоз из магазина", segment: "покупатели",
    solution: "Показать ближайший пункт выдачи", hypothesis: "Покупателям будет проще оформить заказ",
    action: "покупатель оформил заказ", days: 21, guardrail: "покупатель отменил заказ" };
  const raw = { productTests: [draft] };
  assert.match(productTestsFrom(raw, [source])[0].quickTest, /21 день/);
  for (const change of [{ sourceId: "fake" }, { basis: "Предпочитают доставку курьером" }, { days: 0 },
    { action: "Пользователь кликнул по кнопке" }, { action: "Пользователь выбрал фильтр" }, { solution: "Проверить https://example.org" },
    { solution: "Конверсия выросла на 20%" }, { guardrail: "отказ" }]) {
    assert.deepEqual(productTestsFrom({ productTests: [{ ...draft, ...change }] }, [source]), []);
  }
  for (const change of [{ publishedAt: null }, { marketRelevance: "international" as const },
    { excerpt: "Другая публикация" }, { verification: "demo" as const }]) {
    assert.deepEqual(productTestsFrom(raw, [{ ...source, ...change }]), []);
  }
  let calls = 0;
  globalThis.fetch = async () => { calls++; return json({}, 401); };
  const date = new Date().toISOString().slice(0, 10);
  const old = await analyzeEvidence(input, [{ ...source, publishedOnPage: "2020-01-01" }], {}, date, true, true);
  assert.equal(old.evidence.findings.length, 0);
  assert.equal(calls, 0);
  const failed = await analyzeEvidence(input, [source], {}, date, true, true);
  assert.equal(calls, 1);
  assert.deepEqual(failed.productTests, []);
  assert.equal(failed.evidence.findings[0].statement, quote);
  assert.match(failed.limitations.join(" "), /гипотезу от модели/);
});

test("Russian study geography uses one optional same-page lookup, never the organisation name", async () => {
  const [source] = hitsToSources([{ title: "Исследование покупателей", url: "https://shop.example/survey",
    content: "Проект «Россия сегодня» провёл опрос. В нём участвовали 500 респондентов.", publishedDate: recent }], "q", "S");
  const quote = "В исследовании 62% опрошенных выбрали самовывоз из магазина.";
  const text = "В проекте «Россия сегодня» провели опрос с выборкой в 500 человек. " + quote;
  const region = "В Уральском федеральном округе респонденты предпочли доставку.";
  let calls = 0;
  globalThis.fetch = async (_, init) => {
    const { urls, query } = JSON.parse(String(init?.body));
    calls++;
    assert.deepEqual(urls, [source.url]);
    return Response.json({ results: [{ url: source.url, raw_content: query === "q" ? text : region }] });
  };
  const check = (item: typeof source) => sourceMarketRelevance({ ...item, evidenceType: "report", evidenceQuote: quote, geography: "Россия" });
  const saved = process.env.RUSSIA_SAMPLE_EXTRACT;
  try {
    process.env.RUSSIA_SAMPLE_EXTRACT = "0";
    const original = await expandEffectSources([source], "q", undefined, true);
    assert.equal(check(original.sources[0]), "unconfirmed");
    assert.equal(calls, 1);
    process.env.RUSSIA_SAMPLE_EXTRACT = "1";
    const expanded = await expandEffectSources([source], "q", undefined, true);
    assert.equal(calls, 3);
    assert.equal(check(expanded.sources[0]), "russia");
    assert.equal(expanded.sources[0].sampleExcerpt, region);
    assert.ok(!expanded.sources[0].excerpt?.includes(region));
  } finally {
    if (saved === undefined) delete process.env.RUSSIA_SAMPLE_EXTRACT;
    else process.env.RUSSIA_SAMPLE_EXTRACT = saved;
  }
});

test("A product goal overrides a proxy click and strict time bounds stay strict", () => {
  const quote = "Среди участников опроса 54% предпочитают занятия длительностью менее трёх часов.";
  const [base] = hitsToSources([{ title: "Опрос в Москве", url: "https://shop.example/survey", content: quote,
    publishedDate: recent }], "q", "S");
  const source = { ...base, evidenceQuote: quote, marketRelevance: "russia" as const };
  const draft = { sourceId: source.id, basis: "Участников опроса 54% предпочитают занятия", segment: "студенты",
    solution: "Добавить фильтр «< 3 часа»", hypothesis: "Будет проще выбрать короткое занятие",
    action: "пользователь применил фильтр", days: 14, guardrail: "отмена записи" };
  const check = (solution: string) => productTestsFrom({ productTests: [{ ...draft, solution }] }, [source], "студент записался на занятие");
  const [test] = check(draft.solution);
  assert.match(test.hypothesis, /студент записался на занятие/);
  assert.doesNotMatch(test.hypothesis, /фильтр/);
  assert.match(test.solution, /менее трёх часов/);
  for (const bound of ["≤ три часа", "не более трёх часов", "до трех часов", "< 4 часа", "< 3 месяца", "<script>"]) {
    assert.deepEqual(check("Добавить фильтр " + bound), []);
  }
});

test("Russian research retains search excerpts and prior citations after a model failure", async () => {
  const mock = globalThis.fetch;
  const task = { ...input, question: "Какие направления производства стоит проверить в Новосибирске?" };
  const provider = {
    id: "archive", label: "Archive", configured: () => true,
    search: async () => ({
      hits: Array.from({ length: 10 }, (_, index) => ({
        title: `Поставка в Новосибирске, документ ${index}`,
        url: `https://test.example/purchase/${index}`, publishedDate: recent,
        content: "В Новосибирске закупили 300 литров моющего средства для прачечной.",
      })),
      costUsd: null, credits: null,
    }),
  };
  for (const failAt of ["second classification", "analysis"]) {
    let chunks = 0;
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(String(init?.body));
      const prompt = body.messages[1].content;
      if (prompt.includes("Публикации:\n")) {
        chunks++;
        if (failAt === "second classification" && chunks >= 2) {
          return json({ error: "daily quota" }, 402);
        }
        const list = JSON.parse(prompt.split("Публикации:\n")[1].split("\n\n")[0]);
        return chat({ items: list.map(({ id }: { id: string }) => ({
          id, quoteIndex: 0, geography: "Россия", evidenceType: "report",
        })) });
      }
      if (prompt.includes("Сгруппируй публикации")) return json({ error: "daily quota" }, 402);
      return mock(url, init);
    };
    const report = await runResearch(task, () => {}, undefined, {
      providers: [provider], queries: [{ angle: "Спрос", query: "Поставка Новосибирск" }], maxResults: 10,
      researchOnly: true, russianMarket: true,
    });
    assert.equal(report.sources.length, 10);
    assert.equal(report.evidence?.findings.length, failAt === "analysis" ? 10 : 8);
    assert.ok(report.sources.every((source) => source.excerpt));
    assert.deepEqual(report.trends, []);
    assert.deepEqual(report.productTests, []);
    assert.match(report.executiveSummary, /не завершила анализ/);
    assert.match(researchToMarkdown(report), /частичным отчётом/);
  }
});

test("A B2B demand pilot uses buyer offers and orders instead of an A/B test", () => {
  const quote = "В Новосибирске закупили 300 литров моющего средства для прачечной.";
  const [base] = hitsToSources([{ title: "Закупка в Новосибирске", url: "https://trade.example/purchase", content: quote,
    publishedDate: recent }], "q", "S");
  const source = { ...base, evidenceQuote: quote, marketRelevance: "russia" as const };
  const proposal = { sourceId: source.id, basis: quote, segment: "промышленные прачечные", method: "demand_pilot",
    solution: "Предложить жидкое моющее средство с доставкой", days: 14, guardrail: "отмена заказа" };
  const [pilot] = productTestsFrom({ productTests: [proposal] }, [source], "прачечная разместила оплаченный пробный заказ");
  assert.match(pilot.hypothesis, /оплаченный пробный заказ/);
  assert.match(pilot.quickTest, /предложение с объёмом, ценой и сроком/);
  assert.doesNotMatch(pilot.quickTest, /Контрольная группа/);
  assert.match(pilot.successMetric, /среди тех, кто получил предложение/);
});

test("Two observations from one publisher cannot establish a Russian trend", async () => {
  const mock = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const prompt = JSON.parse(String(init?.body)).messages[1].content;
    if (prompt.includes("Публикации:\n")) return chat({ items: ["S1_1", "S1_2"].map((id) => ({
      id, quoteIndex: 0, geography: "Россия", originHint: id, evidenceType: "report",
    })) });
    if (prompt.includes("Сгруппируй публикации")) return chat({
      title: "Спрос", observations: ["S1_1", "S1_2"].map((id, i) => ({
        id: `O${i}`, primarySourceId: id, sourceIds: [id], independence: "confirmed",
      })),
      trends: [{ name: "Изменение спроса", observationIds: ["O0", "O1"] }],
    });
    return mock(url, init);
  };
  const task = { ...input, question: "Как меняется спрос на поставку товаров в Новосибирске?" };
  const clauses = ["На поставку в Новосибирске поступило 20 заявок, на 10% больше год к году.",
    "В другом сегменте Новосибирска поступило 40 заявок на поставку."];
  for (const [secondHost, trendCount] of [["www.example.org", 0], ["independent.example", 1]] as const) {
    const provider = {
      id: "archive", label: "Archive", configured: () => true,
      search: async () => ({
        hits: clauses.map((content, i) => ({
          title: `Новосибирск. Отчёт о спросе ${i}`,
          url: `https://${i ? secondHost : "example.org"}/${i}`, content, publishedDate: recent,
        })),
        costUsd: null, credits: null,
      }),
    };
    const report = await runResearch(task, () => {}, undefined, {
      providers: [provider], queries: [{ angle: "Спрос", query: "Поставка Новосибирск" }],
      researchOnly: true, russianMarket: true,
    });
    assert.equal(report.observations.length, 2);
    assert.equal(report.trends.length, trendCount);
  }
});

test("Explicit procurement questions reserve two searches for purchases and let API dates filter results", async () => {
  const planned = [
    { angle: "Прачечные", query: 'Новосибирск закупка жидкое средство для прачечной "2025"', scope: "russia" },
    { angle: "Кухни", query: "тендер Новосибирск ополаскиватель профессиональных посудомоечных машин 2026", scope: "russia" },
    { angle: "Сроки", query: "логистика профессиональной химии Новосибирск", scope: "russia" },
  ];
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return chat({ queries: attempts === 1 ? [
      ...planned.slice(1),
      { angle: "Импорт", query: "Россия импорт бытовой химии Китай", scope: "russia" },
    ] : planned });
  };
  const task = { ...input, question: "Найди примеры реальных закупок для оценки спроса на профессиональную химию в Новосибирске." };
  const queries = await planQueries(task, {}, "2026-12-29", true);
  assert.equal(attempts, 2);
  assert.equal(queries.length, 3);
  assert.ok(queries.every((query) => query.query.includes("Новосибирск")));
  assert.ok(queries.every((query) => !/202[56]/.test(query.query)));
});

test("Russian procurement report surfaces a purchase lead and leaves unrelated costs out of demand analysis", async () => {
  const task = { ...input, question: "Найди закупки моющих средств в Новосибирске и оцени спрос." };
  const tender = "Цена контракта: 318 980,00 рублей.";
  const docs = [
    { title: "Тендер на поставку порошка для прачечной в Новосибирске", url: "https://trade.example/lot/3150",
      content: tender, publishedDate: recent },
    { title: "Сколько стоит открытие цеха в Новосибирске", url: "https://seller.example/cost",
      content: "Для мини-цеха минимально подтверждаемая смета начинается от 164 000 рублей.", publishedDate: recent },
  ];
  globalThis.fetch = async (_, init) => {
    const { messages } = JSON.parse(String(init?.body));
    if (messages[1].content.includes("Публикации:\n")) return chat({ items: docs.map((_, i) => ({
      id: `S1_${i+1}`, quoteIndex: 0, geography: "Россия", evidenceType: "report",
    })) });
    assert.ok(!messages[1].content.includes("164 000"));
    return chat({ productTests: [] });
  };
  const report = await runResearch(task, () => {}, undefined, {
    providers: [{id:"archive", label:"Archive", configured:()=>true, search:async()=>({hits:docs, costUsd:null, credits:null})}],
    queries: [{angle: "Закупки",query:"Новосибирск закупка порошка"}], russianMarket:true, researchOnly:true,
  });
  assert.equal(report.sources.length, 2);
  assert.equal(report.trends.length, 0);
  assert.match(report.executiveSummary, /Найдены карточки закупок/);
  const md = researchToMarkdown(report).split("## Что проверить")[0];
  assert.match(md, /## Найденные закупки/);
  assert.match(md, /trade\.example\/lot\/3150/);
  assert.ok(!report.evidence?.findings.some(f=>f.statement.includes("164 000")));
});

test("A better duplicate listing survives a null model quote without becoming trend evidence", async () => {
  const title = "Тендер на поставку порошка для прачечной в Новосибирске";
  const subject = "Предмет контракта: Поставка порошка стирального для прачечной";
  const lookup = (query: string) => query === "q1" ? "Обеспечение контракта: 5000 рублей." : subject + " [...] Дата публикации";
  globalThis.fetch = async (_, init) => {
    const prompt = JSON.parse(String(init?.body)).messages[1].content;
    const items = JSON.parse(prompt.split("Публикации:\n")[1].split("\n\n")[0]);
    return chat({ items: items.map(({ id }: { id: string }) => ({ id, relevant: false, quoteIndex: null })) });
  };
  const report = await runResearch({ ...input, question: "Найди примеры реальных закупок порошка в Новосибирске." }, () => {}, undefined, {
    providers: [{id:"archive", label:"Archive", configured:()=>true, search:async (query)=>({
      hits:[{title,url:"https://trade.example/lot/3150",content:lookup(query),publishedDate:recent}],costUsd:null,credits:null,
    })}],
    queries: [{angle:"Справка",query:"q1"}, {angle:"Закупки",query:"q2"}], russianMarket:true, researchOnly:true,
  });
  assert.equal(report.stats.duplicateUrls, 1);
  assert.equal(report.sources.length, 1);
  assert.equal(report.sources[0].query, "q2");
  assert.match(report.executiveSummary, /Найдены карточки закупок/);
  assert.match(researchToMarkdown(report), /Предмет контракта: Поставка порошка/);
  assert.doesNotMatch(researchToMarkdown(report), /5000 рублей/);
  assert.equal(report.trends.length, 0);
  assert.equal(report.evidence?.findings.length, 0);
});

test("A plant with idle capacity gets demand trends before secondary procurement checks", async () => {
  const request = {
    ...input,
    geography: "Россия",
    question: "Завод в Новосибирске простаивает. Какие тренды спроса помогут создать новую продукцию? Найди и примеры закупок.",
    brandDescription: "Производим кондиционер для стирки и незамерзайку.",
  };
  const draft = [
    { angle: "Тренд А", query: "Россия динамика продаж жидких моющих средств профессиональные прачечные 2023 2024", scope: "russia" },
    { angle: "Тренд Б", query: "Россия объём продаж средств для посудомоечных машин год к году", scope: "russia" },
    { angle: "Тренд В", query: "Россия средства для бесконтактных автомоек", scope: "russia", intent: "market_movement" },
    { angle: "Импорт", query: "Россия стоимость импортного концентрата с доставкой крупным покупателям", scope: "russia" },
    { angle: "Проверка", query: "Новосибирск закупка моющих средств прачечные", scope: "russia" },
  ];
  let count = 0;
  globalThis.fetch = async (_, init) => {
    const prompt = JSON.parse(String(init?.body)).messages[1].content;
    assert.match(prompt, /Отделяй рынок сбыта от места производства/);
    assert.doesNotMatch(prompt, /Первые два российских запроса посвяти конкретным закупкам/);
    count++;
    return chat({ queries: count === 1 ? [
      ...draft.slice(0, 2), draft[3], draft[4],
      { angle: "Второй тендер", query: "Новосибирск закупка средств для посуды", scope: "russia" },
    ] : draft });
  };
  const queries = await planQueries(request, {}, "2026-12-29", true);
  assert.equal(count, 2);
  assert.equal(queries.filter(q=>q.query.includes("Новосибирск")).length, 1);
  assert.ok(queries.slice(0, 3).every(q=>q.query.includes("Россия")));
  assert.match(queries[2].query, /динамика продаж/);
  assert.ok(queries.every(q=>!("intent" in q)));
  assert.doesNotMatch(queries[0].query, /202[34]/);
});

test("Product discovery reclassifies a bounded number of omitted publications without inventing evidence", async () => {
  const calls: string[][] = [];
  globalThis.fetch = async (_, init) => {
    const prompt = JSON.parse(String(init?.body)).messages[1].content;
    const items = JSON.parse(prompt.split("Публикации:\n")[1].split("\n\n")[0]) as {id: string}[];
    const ids = items.map(s=>s.id);
    calls.push(ids);
    // The first pass acknowledges just one source. The retry acknowledges all four.
    return chat({ items: (calls.length === 1 ? ids.slice(0, 1) : ids).map(id => ({
      id, relevant: true, quoteIndex: null, geography: "Россия",
    })) });
  };
  const task = { ...input, question: "Завод простаивает. Какие новые категории выделить для загрузки производства?" };
  const report = await runResearch(task, () => {}, undefined, {
    providers: [{
      id: "archive", label: "Archive", configured: () => true,
      search: async () => ({
        hits: Array.from({ length: 6 }, (_, index) => ({
          title: `Публикация о спросе в России ${index}`, url: `https://test.example/p/${index}`,
          content: "Издание приводит общий обзор рынка и рекомендации поставщика.", publishedDate: recent,
        })), costUsd: null, credits: null,
      }),
    }],
    queries: [{ angle: "Продажи", query: "Россия динамика продаж" }],
    russianMarket: true, researchOnly: true, followUp: false,
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0].slice(1, 5));
  assert.equal(report.sources.length, 6);
  assert.equal(report.evidence?.findings.length, 0);
  assert.match(report.limitations.join(" "), /ранее пропущенные публикации \(4\)/);
  assert.match(report.limitations.join(" "), /пропустила публикаций при извлечении: 1/);
});

test("Production discovery follows a weak pass once and checks page excerpts without inventing a trend", async () => {
  const task = { ...input, question: "Завод простаивает. Какие новые товары показывает динамика спроса в России?" };
  const initial = { title: "Бытовая химия в России", url: "https://trade.example/market", publishedDate: recent,
    content: "Обзор отрасли перечисляет основные виды бытовых средств." };
  const missing = { title: "Средства для мытья посуды в России", url: "https://stats.example/dishcare", publishedDate: recent,
    content: "Публикация описывает измерения объёма продаж жидких моющих средств." };
  const literal = "В России продажи средств для мытья посуды выросли с 120 тонн в 2025 году до 140 тонн в 2026 году.";
  const marketSignal = "На Wildberries продажи чистящих средств от плесени в России выросли на 48% по сравнению с 2025 годом.";
  const secondary = { title: "Торговля в России", url: "https://trade.example/marketplace", publishedDate: recent,
    content: `По данным Sellmonitor, продажи бытовой химии на Wildberries изменились за год. ${marketSignal}` };
  let planned = 0;
  let read = 0;
  const queries: string[] = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body));
    if (String(url).endsWith("/extract")) {
      read++;
      assert.ok(body.urls.length <= 3);
      assert.equal(body.extract_depth, "basic");
      return json({ results: [{ url: missing.url, raw_content: literal }], usage: { credits: 1 } });
    }
    const prompt = body.messages[1].content;
    if (body.messages[0].content.includes("Составь до трёх новых запросов")) {
      planned++;
      return chat({ queries: [
        { angle: "Дубль", query: "Россия динамика продаж моющих средств" },
        { angle: "Тоннаж", query: "Россия средства для мытья посуды динамика продаж в тоннах" },
      ] });
    }
    if (prompt.includes("Публикации:\n")) {
      const items = JSON.parse(prompt.split("Публикации:\n")[1].split("\n\n")[0]);
      return chat({ items: items.map(({ id, passages }: {id: string, passages: {index: number, text: string}[]}) => ({
        id, relevant: true, quoteIndex: passages.find(p=>p.text===literal || p.text===marketSignal)?.index ?? null,
        evidenceType: "report", geography: "Россия",
      })) });
    }
    return chat({ productTests: [] });
  };
  const report = ResearchSchema.parse(await runResearch(task, () => {}, undefined, {
    providers: [{id:"tavily",label:"Tavily",configured:()=>true,search: async (query, opts) => {
      queries.push(query);
      if (queries.length > 1) assert.ok(opts.maxResults <= 3 && opts.retries === 0);
      const hits = queries.length === 1 ? [initial, secondary] : query.includes("Sellmonitor") ? [] : [initial, missing];
      return {hits, costUsd:null, credits:1};
    }}],
    queries: [{ angle: "Категория", query: "Россия динамика продаж моющих средств", scope: "russia" }],
    asOf: new Date().toISOString().slice(0, 10), russianMarket: true, researchOnly: true,
  }));
  assert.equal(queries.length, 3);
  assert.match(queries[1], /Sellmonitor чистящих средств/);
  assert.equal(planned, 1);
  assert.equal(read, 1);
  assert.equal(report.stats.duplicateUrls, 1);
  assert.equal(report.stats.followUp?.queries, 2);
  assert.equal(report.stats.followUp?.comparisonsBefore, 1);
  assert.equal(report.stats.followUp?.comparisonsAfter, 2);
  assert.equal(report.stats.followUp?.pagesRead, 1);
  assert.equal(report.stats.followUp?.newSources, 1);
  assert.ok(report.sources.some(source => source.evidenceQuote === literal));
  assert.equal(report.trends.length, 0);
  assert.match(researchToMarkdown(report), /Дополнительный поиск/);
  assert.match(researchToMarkdown(report), /Сигналы для проверки/);
  assert.match(researchToMarkdown(report), /Один канал продаж · Wildberries/);
});

test("Production discovery skips follow-up for comparable physical sales from different publishers", async () => {
  const task = { ...input, question: "Завод простаивает. Какие новые продукты выбрать по данным о спросе в России?" };
  let searches = 0;
  const literal = [
    "В России продажи моющих средств увеличились с 120 тонн в 2025 году до 140 тонн в 2026 году.",
    "В России продажи моющих средств выросли со 125 тонн в 2025 году до 142 тонн в 2026 году.",
  ];
  globalThis.fetch = async (_, init) => {
    const prompt = JSON.parse(String(init?.body)).messages[1].content;
    if (prompt.includes("Публикации:\n")) {
      const items = JSON.parse(prompt.split("Публикации:\n")[1].split("\n\n")[0]);
      return chat({items:items.map(({id}: {id:string})=>({id, relevant:true, quoteIndex:0, geography:"Россия", evidenceType:"report"}))});
    }
    assert.ok(prompt.includes("Сгруппируй публикации"));
    return chat({observations:[],trends:[]});
  };
  const report = await runResearch(task, () => {}, undefined, {
    providers: [{id:"archive",label:"Archive",configured:()=>true,search:async () => {
      searches++;
      return {hits:literal.map((content, i) => ({
        title:"Продажи моющих средств в России",url:`https://test${i}.example/a`,publishedDate:recent,content,
      })),costUsd:null,credits:null};
    }}],
    queries: [{angle:"Продажи",query:"Россия динамика продаж"}], russianMarket:true,researchOnly:true,
  });
  assert.equal(searches, 1);
  assert.equal(report.stats.followUp, undefined);
});

test("Industrial trend checks keep equipment, services, sales value and chemical demand separate", () => {
  const claims = [
    "В 2021-2025 гг продажи коммерческих стиральных и сушильных машин в России увеличились на 25%: с 7,1 до 8,9 тыс штук.",
    "За 2025 год объем рынка химчисток и прачечных в России составил 23,9 млрд руб., что на 6% больше, чем в 2024 году.",
    "За 2021-2025 гг продажи средств для мытья посуды в России сократились на 19%: с 768 до 624 тыс тонн.",
    "За 2021-2025 гг продажи средств для мытья посуды в России сократились с 20 до 18 млрд рублей.",
    "В 2021-2025 гг продажи средств для мытья посуды в России сократились с 770 до 630 тыс тонн.",
    "В 2022-2025 гг продажи средств для мытья посуды в России сократились с 750 до 650 тыс тонн.",
  ];
  const sources = hitsToSources(claims.map((content, i) => ({
    url: `https://test${i}.example/a`, title: "Обзор продаж в России", publishedDate: recent, content,
  })), "Россия продажи", "S1").map((source, i) => ({
    ...source, evidenceQuote: claims[i], marketRelevance: "russia" as const, evidenceType: "report" as const,
  }));
  assert.equal(evidenceCoverage(sources.slice(0, 4)).comparable, false);
  assert.equal(corroboratedDemandTrend([sources[0], sources[1]]), false);
  assert.equal(corroboratedDemandTrend([sources[2], sources[3]]), false);
  assert.equal(corroboratedDemandTrend([sources[2], sources[5]]), false);
  assert.equal(corroboratedDemandTrend([sources[2], sources[4]]), true);
  const factory = { ...input, question: "Новую продукцию какого типа выбрать для простаивающего завода бытовой химии?" };
  assert.equal(isProductionContext(factory, sources[0]), true);
  assert.equal(isProductionContext(factory, sources[1]), true);
  assert.equal(isProductionContext(factory, sources[2]), false);
  assert.equal(isProductionContext(input, sources[0]), false);
  const broad = {
    ...factory,
    question: "Завод простаивает. Какие новые товары любой категории можно производить в Новосибирске?",
    market: "Бытовая химия",
    brandDescription: "Сейчас завод выпускает кондиционер для стирки и незамерзайку.",
  };
  assert.equal(asksForCrossIndustrySearch(broad), true);
  assert.equal(isProductionContext(broad, sources[0]), false);
  assert.equal(asksForCrossIndustrySearch(factory), false);
});

test("A marketplace percentage guides a source query without proving nationwide physical demand", () => {
  const quote = "На Wildberries продажи чистящих средств от плесени в России выросли на 48% по сравнению с 2025 годом.";
  const [hit] = hitsToSources([{ url: "https://trade.example/market", title: "Торговля в России", publishedDate: recent, content: quote }], "рынок", "S1");
  const source = { ...hit, evidenceQuote: quote, marketRelevance: "russia" as const };
  assert.equal(demandComparison(source)?.channel, "Wildberries");
  assert.equal(demandComparison(source)?.unit, null);
  assert.equal(demandComparison(source)?.key, null);
  assert.match(sourceDemandQuery([source])?.query ?? "", /Wildberries чистящих средств от плесени/);
  const attributed = {
    ...source, excerpt: `Первые итоги. По данным Sellmonitor, продажи бытовой химии на Wildberries и Ozon сильно изменились. ${quote}`,
  };
  assert.equal(demandComparison(attributed)?.publisher, "Sellmonitor");
  assert.match(sourceDemandQuery([attributed])?.query ?? "", /Sellmonitor чистящих средств от плесени/);
  assert.equal(demandComparison({ ...attributed, excerpt: attributed.excerpt.replace(". На Wildberries", ". … На Wildberries") })?.publisher, null);
});

test("A named report reprinted by two publishers cannot skip the follow-up", () => {
  const quotes = [
    "По данным Ромир, продажи чистящих средств в России выросли с 120 тонн в 2025 году до 140 тонн в 2026 году.",
    "По данным Ромир, в России продажи чистящих средств увеличились с 120 тонн в 2025 году до 140 тонн в 2026 году.",
  ];
  const sources = quotes.map((quote, i) => ({
    ...hitsToSources([{ url: `https://test${i}.example/a`, title: "Продажи в России", publishedDate: recent, content: quote }], "рынок", "S1")[0],
    evidenceQuote: quote, marketRelevance: "russia" as const,
  }));
  assert.ok(sources.every(source => demandComparison(source)?.key));
  assert.equal(evidenceCoverage(sources).comparable, false);
  assert.match(sourceDemandQuery(sources)?.query ?? "", /Ромир чистящих средств/);
});
