import { test } from "node:test";
import assert from "node:assert/strict";
import { exactQuote, quoteCandidates, supportedWording, verifyEvidence } from "../lib/evidence";
import { consolidateObservations } from "../lib/analytics";
import { measureRun } from "../lib/evaluation";
import { EngineError } from "../lib/provider-http";
import { expandEffectSources } from "../lib/effect-extraction";
import { extractReviewPages } from "../lib/review-extraction";
import { applyEnrichment, hitsToSources } from "../lib/sanitize";
import { isRussianMarketEvidence, sourceMarketRelevance, withRussianSearchFocus } from "../lib/russia-market";
import { configuredSearchProviders, exa, searchWithFallback, tavily, type SearchProvider } from "../lib/search";
import cases from "../evaluation/cases.json";
import { ResearchInputSchema } from "../lib/types";

const opts = { startDate: "2026-01-01", endDate: "2026-12-01", maxResults: 2, retries: 0 };
const env = { ...process.env };

test("Targeted extraction is bounded, ignores unrelated URLs and preserves missing evidence", async (t) => {
  process.env.TAVILY_API_KEY = "test-key";
  t.after(() => { process.env = { ...env }; });
  const sources = hitsToSources(["first", "second"].map((name) => ({
    url: `https://${name}.example/paper`, title: name, content: "A sufficiently long exact quote.", publishedDate: null,
  })), "q", "S").map((s) => ({...s, evidenceQuote: s.excerpt}));
  const stub = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.tavily.com/extract");
    const body = JSON.parse(String(init.body));
    assert.equal(body.extract_depth, "basic");
    assert.deepEqual(body.urls, sources.map((s) => s.url));
    return Response.json({usage: {credits: 1}, results: [
      {url: sources[0].url, raw_content: sources[0].excerpt + " Additional information."},
      {url: "https://elsewhere.example/", raw_content: "not requested"},
    ]});
  });
  await assert.rejects(extractReviewPages([...sources, ...sources, ...sources], "q"));
  await assert.rejects(extractReviewPages([{...sources[0], url: "https://127.0.0.1/"}], "q"));
  await assert.rejects(extractReviewPages([{...sources[0], verification: "demo"}], "q"));
  const result = await extractReviewPages(sources, "q");
  assert.equal(stub.mock.callCount(), 1);
  assert.equal(result.credits, 1);
  assert.deepEqual(result.pages.map((p) => p.quoteFound), [true, null]);
  assert.equal(result.pages[1].text, "");
});

test("Optional Advanced extraction retries only one unread search result", async (t) => {
  process.env.TAVILY_API_KEY = "test-key";
  process.env.EFFECT_PAGE_EXTRACT_ADVANCED = "1";
  t.after(() => { process.env = { ...env }; });
  const sources = hitsToSources(["first", "second"].map((name) => ({
    url: `https://${name}.example/paper`, title: name, content: `${name} search fragment.`, publishedDate: null,
  })), "q", "S");
  const calls: { depth: string; urls: string[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ depth: body.extract_depth, urls: body.urls });
    return Response.json({ results: body.extract_depth === "basic"
      ? [{ url: sources[1].url, raw_content: "Second page content." }]
      : [{ url: sources[0].url, raw_content: "Original first page with measured results." }],
    usage: { credits: 1 } });
  });
  const result = await expandEffectSources(sources, "measured results");
  assert.deepEqual(calls, [
    { depth: "basic", urls: sources.map((source) => source.url) },
    { depth: "advanced", urls: [sources[0].url] },
  ]);
  assert.equal(result.completed, 2);
  assert.equal(result.advancedAttempted, 1);
  assert.equal(result.advancedCompleted, 1);
  assert.ok(result.sources[0].excerpt?.includes("Original first page"));
  assert.ok(result.sources[1].excerpt?.includes("Second page content"));
});

test("Advanced extraction failure keeps Basic content and search fragments", async (t) => {
  process.env.TAVILY_API_KEY = "test-key";
  process.env.EFFECT_PAGE_EXTRACT_ADVANCED = "1";
  t.after(() => { process.env = { ...env }; });
  const sources = hitsToSources(["first", "second"].map((name) => ({
    url: `https://${name}.example/paper`, title: name, content: `${name} search fragment.`, publishedDate: null,
  })), "q", "S");
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.extract_depth === "advanced") return Response.json({ error: "Unavailable" }, { status: 500 });
    return Response.json({ results: [{ url: sources[1].url, raw_content: "Second page content." }] });
  });
  const result = await expandEffectSources(sources, "measured results");
  assert.equal(result.advancedFailed, true);
  assert.equal(result.completed, 1);
  assert.equal(result.sources[0].excerpt, sources[0].excerpt);
  assert.ok(result.sources[1].excerpt?.includes("Second page content"));
});

test("Indexed extraction keeps contiguous quotes local to a single source across languages", () => {
  const first = "Аналитики оценивают объём за год в 10,5 миллиарда рублей.";
  const second = "数据分析表明不同区域的门店需要不同的商品库存。";
  const excerpt = first + " [...] " + second;
  assert.deepEqual(quoteCandidates(excerpt), [first, second]);
  assert.equal(exactQuote(excerpt, excerpt), undefined);
  const sources = hitsToSources([excerpt, first, second, first].map((content, i) => ({
    url: `https://test.example/${i}`, publishedDate: null, title: "", content,
  })), "q", "S");
  const result = applyEnrichment({ items: [
    { id: "S1", quoteIndex: 1 }, { id: "S2", quoteIndex: 1, quote: first },
    { id: "S3", quoteIndex: null, quote: second },
  ] }, sources);
  assert.deepEqual(result.sources.map((s) => s.evidenceQuote), [second, undefined, undefined, undefined]);
  assert.equal(result.unprocessed, 1);
});

test("Effect questions retain a late dated comparison and verify its selected index", () => {
  const lead = "The market overview describes retail operations. ".repeat(14);
  const comparison = "截至2026年9月，试点覆盖11个仓库。单仓组货从4—5人投入一周，变为1—2人、耗时减半。";
  const hit = { title: "Retail case", url: "https://example.org/case", content: lead + comparison,
    publishedDate: "2026-11-28" };
  const [ordinary] = hitsToSources([hit], "q", "S", "exa");
  const [effect] = hitsToSources([hit], "q", "S", "exa", true);
  assert.ok(!ordinary.excerpt?.includes(comparison));
  assert.ok(effect.excerpt?.endsWith(ordinary.excerpt!));
  assert.equal(quoteCandidates(effect.excerpt!, true)[0], comparison);
  assert.equal(applyEnrichment({ items: [{ id: effect.id, quoteIndex: 0 }] }, [effect], true).sources[0].evidenceQuote, comparison);
  const [gap] = hitsToSources([{ ...hit, content: lead + comparison.replace("。单仓", "。 … 单仓") }], "q", "S", "exa", true);
  assert.equal(gap.excerpt, ordinary.excerpt);
});

test("Search evidence excludes standalone headings, survey questions and clipped long fragments", () => {
  const excerpt = "#### 1. Model API and Token Costs# ... Benchmark data shows enterprise API costs of $80,000 annually. Q23 Do you have a governance committee? State of the stack.";
  const quotes = quoteCandidates(excerpt);
  assert.deepEqual(quotes, ["Benchmark data shows enterprise API costs of $80,000 annually.", "State of the stack."]);
  const long = "The platform's cost model includes " + "deployment and operational assumptions, ".repeat(9) + "but the comparison ends without a complete result";
  assert.deepEqual(quoteCandidates(long), []);
  const clipped = "A measured result from the same survey was published in 2026. " + "x".repeat(540);
  assert.deepEqual(quoteCandidates(clipped), ["A measured result from the same survey was published in 2026."]);
});

test("Russian market evidence can retain a number with its sample and excludes a mixed-market source", () => {
  const excerpt = "Ожидаемая оплата стажировки выросла до 30 тыс. рублей в месяц. В опросе участвовали студенты из 15 вузов России.";
  const [source] = hitsToSources([{ title: "Ожидания студентов", url: "https://example.org/study",
    content: excerpt, publishedDate: "2026-02-01" }], "q", "S");
  const result = applyEnrichment({ items: [{ id: source.id, quoteIndex: 0, geography: "Россия" }] }, [source], false, true).sources[0];
  assert.equal(result.evidenceQuote, excerpt);
  assert.equal(sourceMarketRelevance(result), "russia");
  assert.equal(sourceMarketRelevance({ ...result, geography: "Россия и Китай" }), "unconfirmed");
  assert.equal(sourceMarketRelevance({ ...result, title: "Россия", evidenceQuote: "Выборка России и Китая показала рост." }), "unconfirmed");
  const study = { ...result, evidenceType: "primary_research" as const, addedPageExcerpt: true,
    evidenceQuote: "72% респондентов предпочли практику до трёх месяцев.",
    excerpt: "72% респондентов предпочли практику до трёх месяцев. … В России провели опрос с выборкой в 200 человек." };
  assert.equal(sourceMarketRelevance(study), "russia");
  assert.equal(sourceMarketRelevance({ ...study, evidenceType: "report" }), "russia");
  assert.equal(sourceMarketRelevance({ ...study, addedPageExcerpt: false }), "unconfirmed");
});

test("Quotes must start and end on whole words, including when a valid match occurs later", () => {
  const phrase = "screened by one recruiter";
  assert.equal(exactQuote(phrase.slice(0, -1), phrase), undefined);
  assert.equal(exactQuote(phrase.slice(1), phrase), undefined);
  assert.equal(exactQuote(phrase, phrase + "s and then " + phrase + "."), phrase);
  assert.equal(exactQuote("сокращение затрат", "сокращение затратный"), undefined);
});

test("Separate metrics cannot become a single range or an absolute interpretation", () => {
  const q = ["Time to hire decreased by 30-50%.", "Time to shortlist decreased by up to 90%."];
  assert.ok(!supportedWording("Интервью на 30–90 % быстрее", q));
  assert.ok(!supportedWording("Ускорение на 9 %", q));
  assert.ok(supportedWording("Время найма уменьшилось на 30–50 %", q));
  assert.ok(!supportedWording("Агенты полностью заменили систему", ["The workflow is changing."]));
  const sources = hitsToSources(q.map((content, i) => ({
    url: `https://test.example/${i}`, publishedDate: null, title: "", content,
  })), "q", "S").map((s) => ({ ...s, evidenceQuote: s.excerpt }));
  const checked = verifyEvidence({findings: [
    {kind: "interpretation", statement: "Сроки сократились на 30–90 %", sourceIds: ["S1", "S2"]},
    {kind: "hypothesis", statement: "Проверим снижение на 15%", sourceIds: ["S1"]},
  ]}, sources, []);
  assert.deepEqual(checked.findings.map((f) => f.kind), ["reported_fact", "reported_fact", "hypothesis"]);
});

test("A sales share and station density in one sentence do not establish causality", () => {
  const quote = "According to the latest market update on regional infrastructure, the study area, where 95.9% of new sales were electric, still operates at approximately 85 vehicles per fast charging point.";
  assert.deepEqual(quoteCandidates(quote), [quote]);
  assert.ok(!supportedWording("Доля электромобилей 95,9 % приводит к плотному покрытию сети.", [quote]));
  assert.ok(supportedWording("На станцию приходится около 85 машин.", [quote]));
});

test("Reposted abstract with different title and origin hints counts as a single observation", () => {
  const content = "A sufficiently long verbatim passage from the same study appears in two archives with different titles.";
  const sources = hitsToSources(["University", "Journal"].map((title, i) => ({
    url: `https://s${i}.example/paper`, publishedDate: null, title, content,
  })), "q", "S").map((s) => ({ ...s, evidenceQuote: s.excerpt, originHint: s.title }));
  const observations = sources.map((s) => ({
    id: s.id, title: s.title, sourceIds: [s.id], primarySourceId: s.id, kind: "paper",
    note: "", independence: "confirmed" as const,
  }));
  assert.equal(consolidateObservations(observations, sources).observations.length, 1);
});

test("Exa adapter sends matched limits and normalizes partial results, absent content and billed cost", async (t) => {
  process.env.EXA_API_KEY = "test-exa";
  t.after(() => { process.env = { ...env }; });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.exa.ai/search");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer test-exa");
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body, {
      query: "Test research question", type: "auto", numResults: 2,
      startPublishedDate: "2026-01-01T00:00:00.000Z", endPublishedDate: "2026-12-01T23:59:59.999Z",
      contents: { highlights: true },
    });
    return Response.json({ costDollars: { total: 0.007 }, results: [
      { title: "Report", url: "https://a.example/report", highlights: ["The reported percentage was 22%."] },
      { title: null, url: "https://b.example/report" },
      { invalid: true },
    ] });
  });
  const result = await searchWithFallback([exa], "Test research question", opts);
  assert.deepEqual(result.hits.map((hit) => hit.content), ["The reported percentage was 22%.", ""]);
  assert.equal(result.costUsd, 0.007);
});

test("Configured order is preserved and provider failures fall back, while a genuine empty search does not", async (t) => {
  process.env.SEARCH_PROVIDERS = "exa,tavily";
  process.env.EXA_API_KEY = "test-exa";
  process.env.TAVILY_API_KEY = "test-tavily";
  t.after(() => { process.env = { ...env }; });
  assert.deepEqual(configuredSearchProviders().map((p) => p.id), ["exa", "tavily"]);
  let fail = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.includes("exa") && fail) return Response.json({}, { status: 402 });
    return Response.json({ results: [] });
  });
  const attempts: string[] = [];
  assert.equal((await searchWithFallback([exa, tavily], "q", opts, (a) => attempts.push(`${a.provider}:${a.error}`))).provider, "tavily");
  assert.deepEqual(attempts, ["exa:QUOTA", "tavily:null"]);
  fail = false;
  assert.equal((await searchWithFallback([exa, tavily], "q", opts)).provider, "exa");
  process.env.SEARCH_PROVIDERS = "brave";
  assert.throws(configuredSearchProviders, { code: "SEARCH_CONFIG" });
});

test("Fallback stops once the request is cancelled", async () => {
  const request = new AbortController();
  const provider: SearchProvider = {
    id: "stub", label: "stub", configured: () => true,
    async search() { request.abort(); throw new EngineError("TIMEOUT", "timeout"); },
  };
  await assert.rejects(searchWithFallback([provider, tavily], "q", { ...opts, signal: request.signal }), { name: "AbortError" });
});

test("Claims require validated citations and possible contradictions require two different quoted sources", () => {
  const contents = ["A benchmark measured a 10% gain.", "A matched benchmark showed no gain."];
  const sources = hitsToSources(contents.map((content, i) => ({
    url: `https://source${i}.example/a`, title: "Bench", content, publishedDate: "2026-07-01",
  })), "q", "S").map((source) => ({ ...source, evidenceQuote: source.excerpt }));
  assert.equal(exactQuote("Invented result from the source.", sources[0].excerpt!), undefined);
  const assessment = verifyEvidence({
    findings: [
      { kind: "interpretation", statement: "The experiments disagree.", sourceIds: ["S1", "S2"] },
      { kind: "hypothesis", statement: "Unsupported by the evidence", sourceIds: ["S1", "unknown"] },
      { kind: "interpretation", statement: "https://fabricated.example/", sourceIds: ["S2"] },
    ],
    contradictions: [
      { issue: "Different results", sourceIds: ["S1", "S2"] },
      { issue: "Duplicate pair", sourceIds: ["S2", "S1"] },
      { issue: "Same source", sourceIds: ["S1", "S1"] },
    ],
  }, sources, sources.map((s) => ({ id: s.id, title: "", kind: "", primarySourceId: s.id, sourceIds: [s.id], independence: "confirmed", note: "" })));
  assert.equal(assessment.sufficiency, "limited");
  assert.deepEqual(assessment.findings.map((f) => f.kind), ["reported_fact", "reported_fact", "interpretation"]);
  assert.deepEqual(assessment.contradictions.map((c) => c.sourceIds), [["S1", "S2"]]);
});

test("Benchmark cases validate and deterministic metrics preserve unknown data and deduplicate tracking URLs", () => {
  assert.equal(cases.length, 8);
  assert.ok(cases.every((entry) => ResearchInputSchema.safeParse({ ...entry, periodDays: 365 }).success));
  assert.ok(!JSON.stringify(cases).includes("Pedigree"));
  const run = measureRun([{
    provider: "tavily", query: "q", latencyMs: 200, costUsd: null, credits: 1, error: null,
    hits: [
      { url: "https://report.example/a?utm_source=abc", title: "AI evidence", publishedDate: "2026-10-17", content: "Research report" },
      { url: "https://report.example/a", title: "AI evidence", publishedDate: "2026-10-17", content: "Research report" },
      { url: "https://other.example/b", title: "Unrelated", publishedDate: null, content: "" },
    ],
  }], [{ model: "test", inputTokens: 10, outputTokens: null }], null, ["ai"], opts.startDate, opts.endDate, 1);
  assert.equal(run.uniqueUrls, 2);
  assert.equal(run.lexicalRelevanceProxy, 0.5);
  assert.equal(run.knownDateShare, 0.5);
  assert.equal(run.freshnessWithinWindow, 1);
  assert.equal(run.inputTokens, 10);
  assert.equal(run.outputTokens, null);
  assert.equal(run.searchCostUsd, null);
  assert.equal(run.searchCredits, 1);
  assert.equal(run.evidencedQueryCoverage, null);
});

test("Different reprint domains cannot establish independent corroboration from one primary publisher", () => {
  const sources = hitsToSources([
    { title: "Study A", url: "https://publisher.example/a", content: "Study A reports different data.", publishedDate: "2026-03-01" },
    { title: "Study B", url: "https://publisher.example/b", content: "Study B reports related data.", publishedDate: "2026-03-10" },
    { title: "Reprint", url: "https://reprint.example/a", content: "A reprint of the earlier study.", publishedDate: "2026-03-11" },
  ], "q", "S").map((source) => ({ ...source, evidenceQuote: source.excerpt }));
  const observations = [
    { id: "O1", title: "", kind: "", primarySourceId: "S1", sourceIds: ["S1", "S3"], independence: "confirmed" as const, note: "" },
    { id: "O2", title: "", kind: "", primarySourceId: "S2", sourceIds: ["S2"], independence: "confirmed" as const, note: "" },
  ];
  assert.equal(verifyEvidence({}, sources, observations).sufficiency, "limited");
  const distinctPrimaryPublishers = sources.map((source) =>
    source.id === "S2" ? { ...source, url: "https://other.example/b" } : source);
  const jointFinding = { findings: [{ kind: "interpretation", statement: "Два исследования приводят данные по теме.", sourceIds: ["S1", "S2"] }] };
  assert.equal(verifyEvidence({}, distinctPrimaryPublishers, observations).sufficiency, "limited");
  assert.equal(verifyEvidence(jointFinding, distinctPrimaryPublishers, observations).sufficiency, "corroborated");
  assert.equal(verifyEvidence(jointFinding, sources, observations).sufficiency, "limited");
});

test("Russian survey keeps a unique exact answer instead of sample size and normalizes geography aliases", () => {
  const method = "В России провели опрос с выборкой в 200 человек.";
  const answer = "Среди них 52% респондентов предпочитают самовывоз из магазина.";
  const [base] = hitsToSources([{ title: "Опрос покупателей", url: "https://shop.example/survey",
    content: method + " … " + answer, publishedDate: "2026-02-01" }], "q", "S");
  const source = { ...base, addedPageExcerpt: true };
  const enrich = (excerpt: string, index: number | null) => applyEnrichment({ items: [{
    id: source.id, quoteIndex: index, geography: "Russia", evidenceType: "report",
  }] }, [{ ...source, excerpt }], false, true).sources[0];
  const result = enrich(source.excerpt!, 1);
  assert.equal(result.geography, "Россия");
  assert.equal(result.evidenceQuote, answer);
  assert.equal(enrich(source.excerpt!, null).evidenceQuote, undefined);
  const two = source.excerpt + " … 27% респондентов предпочитают доставку на дом.";
  assert.equal(enrich(two, quoteCandidates(two, false, true).indexOf(method)).evidenceQuote, method);
});

test("Regional volumes can support a finding while starting tender prices cannot", () => {
  const title = "Поставка моющих средств в Новосибирской области";
  const quote = "Прачечная закупила 300 литров средства для стирки.";
  const [base] = hitsToSources([{ title, url: "https://trade.example/lot", content: quote, publishedDate: "2026-03-01" }], "q", "S");
  const source = { ...base, evidenceQuote: quote, geography: "Россия", marketRelevance: "russia" as const };
  assert.equal(sourceMarketRelevance(source), "russia");
  assert.ok(isRussianMarketEvidence(source));
  assert.ok(!isRussianMarketEvidence({ ...source, title: "Прогнозы цен на стиральный порошок в России" }));
  assert.ok(!isRussianMarketEvidence({ ...source, title: "Стиральный порошок: 5 лучших брендов" }));
  assert.ok(!isRussianMarketEvidence({ ...source, evidenceQuote: "Краткий пересказ от РИА ИИ - в России закупили 300 литров средства." }));
  assert.ok(!isRussianMarketEvidence({ ...source, evidenceQuote: "Начальная цена договора составляет 250 тыс. рублей." }));
  assert.ok(!isRussianMarketEvidence({ ...source, evidenceQuote: "Поставщик предлагает канистры по 5 литров." }));
  assert.equal(sourceMarketRelevance({ ...source, evidenceQuote: "Объём поставок из России и Китая достиг 300 литров." }), "unconfirmed");
  assert.equal(withRussianSearchFocus("закупка Новосибирск"), "закупка Новосибирск");
});
