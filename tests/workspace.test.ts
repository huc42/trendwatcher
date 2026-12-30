import { test } from "node:test";
import assert from "node:assert/strict";
import { buildDemoResearch } from "../lib/demo";
import { researchToMarkdown } from "../lib/export";
import { evidenceSummary, publicSourceUrl, sourceMatches } from "../lib/report";
import { ResearchInputSchema, researchTopic, type Research } from "../lib/types";
import { reviseHref } from "../lib/routes";
import { store } from "../lib/store";

const question = "Какие барьеры у городского проката в Риге?";
const task = ResearchInputSchema.parse({ question });

test("Free-form input retains a useful title and bounds all optional filters", () => {
  assert.equal(task.periodDays, 180);
  assert.equal(researchTopic(task), question);
  assert.equal(researchTopic({ ...task, market: "Прокат" }), "Прокат");
  assert.equal(ResearchInputSchema.safeParse({ question: "  " }).success, false);
  assert.equal(ResearchInputSchema.safeParse({ question, market: "x".repeat(201) }).success, false);
  assert.equal(ResearchInputSchema.safeParse({ question, periodDays: 999 }).success, false);
  assert.equal(reviseHref("a&b"), "/new?from=a%26b");
});

function fixture(): Research {
  const sample = buildDemoResearch();
  const pub = { ...sample.sources[0], id: "S1", url: "https://example.org/study", title: "Test", query: "bikes",
    evidenceQuote: "Data for Riga", excerpt: "Data for Riga and other cities." };
  return {
    ...sample, input: task, title: question, executiveSummary: "Нет данных для анализа",
    searchQueries: [{ angle: "Спрос", query: "bikes" }, { angle: "Цена", query: "price" }],
    limitations: ["Не установлена дата публикации."], trends: [], observations: [],
    sources: [pub, { ...pub, id: "S2", url: "javascript:alert(1)", evidenceQuote: undefined, title: "<img> [link](bad)" }],
    evidence: { sufficiency: "limited", findings: [
      { kind: "reported_fact", statement: pub.evidenceQuote, sourceIds: ["S1"] },
      { kind: "hypothesis", statement: "Нужно проверить спрос", sourceIds: ["S1"] },
    ], contradictions: [] },
  };
}

test("Report separates analysis from quotes, counts angles once and searches context", () => {
  const r = fixture();
  const { claims, quoted, angles } = evidenceSummary(r);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].kind, "hypothesis");
  assert.equal(quoted, 1);
  assert.equal(angles, 1);
  for (const q of ["S1", " example.ORG ", "other cities", "Riga", "bikes"]) assert.ok(sourceMatches(r.sources[0], q));
  assert.equal(sourceMatches(r.sources[0], "no match"), false);
});

test("Markdown retains sparse reports, quotes, links and limits without activating untrusted markup", () => {
  const md = researchToMarkdown(fixture());
  assert.match(md, /ДЕМОНСТРАЦИОННОЕ/);
  assert.match(md, /Не установлена дата/);
  assert.match(md, /Нужно проверить спрос \[S1\]\(<https:\/\/example.org\/study>\)/);
  assert.match(md, /> Data for Riga/);
  assert.match(md, /Без подтверждающей цитаты/);
  assert.doesNotMatch(md, /Бренд|javascript:|<img>|\[link\]\(bad\)/);
  assert.equal(publicSourceUrl("https://user:pass@example.com/"), null);
  assert.equal(publicSourceUrl("data:text/html,test"), null);
  assert.equal(publicSourceUrl(null), null);
});

test("A failed history write preserves the report in this tab, and retry persists it once", (t) => {
  let blocked = true;
  let stored: string | null = null;
  const storage = {
    getItem: () => stored,
    setItem: (_: string, value: string) => {
      if (blocked) throw new Error("Quota exceeded");
      stored = value;
    },
  };
  for (const [name, value] of [["window", new EventTarget()], ["localStorage", storage]] as const) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  const r = fixture();
  assert.equal(store.save(r), false);
  assert.ok(store.temporary(r.id));
  assert.equal(store.get(r.id)?.title, question);
  blocked = false;
  assert.ok(store.save(r));
  assert.equal(store.temporary(r.id), false);
  assert.equal(store.all().length, 1);
  blocked = true;
  assert.equal(store.remove(r.id), false);
  assert.equal(store.get(r.id)?.title, question);
  blocked = false;
  assert.ok(store.remove(r.id));
  assert.equal(store.all().length, 0);
});
