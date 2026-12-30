import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import cases from "../evaluation/cases.json";
import { runResearch } from "../lib/engine";
import { EngineError, hasLlmKey, LLM_MODEL, providerName, type ModelUsage } from "../lib/llm";
import type { SearchProvider } from "../lib/search";
import { ResearchInputSchema } from "../lib/types";

// Only fixed, completed compact comparisons are admissible. Never call a search API.
const artifact = z.object({
  status: z.literal("completed"),
  dataset: z.literal("trendwatcher-increment-2-v1"),
  periodDays: z.literal(365), asOf: z.string().date(),
  conditions: z.object({ maxResults: z.literal(2), researchOnly: z.literal(true), llmModel: z.string(), llm: z.string() }),
  runs: z.array(z.object({
    caseId: z.string(), provider: z.enum(["tavily", "exa"]),
    attempts: z.array(z.object({
      query: z.string(), error: z.string().nullable(), provider: z.string(),
      hits: z.array(z.object({
        title: z.string(), url: z.string(), content: z.string(), publishedDate: z.string().nullable(),
      })).max(2),
    })),
  })),
});

async function main() {
  const [path, out, ids, optIn, ...extra] = process.argv.slice(2);
  if (!path || !out || !ids || optIn !== "--live-llm" || extra.length || existsSync(out) || !hasLlmKey()) {
    throw new Error("Usage: <artifact> <new-output> <case[,case]> --live-llm");
  }
  const contents = readFileSync(path);
  const data = artifact.parse(JSON.parse(contents.toString("utf8")));
  if (data.conditions.llmModel !== LLM_MODEL() || data.conditions.llm !== providerName() || LLM_MODEL().includes(",")) {
    throw new Error("LLM mismatch");
  }
  const selected = ids.split(",");
  const plans = selected.flatMap((id) => {
    const scenario = cases.find((c) => c.id === id);
    const rows = data.runs.filter((r) => r.caseId === id);
    if (!scenario || rows.length !== 2 || new Set(rows.map((r) => r.provider)).size !== 2 || new Set(selected).size !== selected.length)
      throw new Error("Invalid pair");
    return rows.map(({ provider, attempts }) => {
      if (attempts.length !== scenario.queries.length || !scenario.queries.every(({ query }) =>
        attempts.some((a) => a.provider === provider && a.error === null && a.query === query)))
        throw new Error("Missing or failed search");
      const cache: SearchProvider = {
        id: provider, label: provider, configured: () => true,
        async search(query) {
          const hit = attempts.find((a) => a.query === query);
          if (!hit) throw new EngineError("CACHE_MISS", "Отсутствует исходная выдача.");
          return { hits: hit.hits, credits: null, costUsd: null };
        },
      };
      return { scenario, cache };
    });
  });
  const payload = {
    kind: "cached-search-live-llm", sourceSha256: createHash("sha256").update(contents).digest("hex"),
    startedAt: new Date().toISOString(), asOf: data.asOf, selected, status: "running", runs: [] as unknown[],
  };
  const save = (flag: "w" | "wx" = "w") =>
    writeFileSync(out, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600, flag });
  save("wx");
  for (const { scenario, cache } of plans) {
    const usage: ModelUsage[] = [];
    let report = null;
    let error = null;
    try {
      report = await runResearch(ResearchInputSchema.parse({ ...scenario, periodDays: data.periodDays }),
        () => {}, AbortSignal.timeout(270_000), {
          researchOnly: true, providers: [cache], queries: scenario.queries, maxResults: 2, asOf: data.asOf,
          onUsage: (u) => usage.push(u),
        });
    } catch (e) {
      error = e instanceof EngineError ? e.code : "INTERNAL";
    }
    payload.runs.push({ caseId: scenario.id, provider: cache.id, usage, report, error });
    console.log(scenario.id, cache.id, error ?? report?.stats.evidenceFunnel?.quoted);
    save();
    if (error === "AUTH" || error === "QUOTA" || error === "MODEL_UNAVAILABLE") {
      payload.status = "interrupted";
      save();
      process.exitCode = 1;
      return;
    }
  }
  payload.status = "completed";
  save();
}

void main().catch(() => {
  console.error("Проверьте исходную пару, модель, ключ, новый путь и аргументы <artifact> <new-output> <case[,case]> --live-llm");
  process.exitCode = 1;
});
