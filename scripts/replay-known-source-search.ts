/** One bounded LLM report from a completed, frozen search-only diagnostic. No search API calls. */
import "server-only";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";
import cases from "../evaluation/cases.json";
import { runResearch } from "../lib/engine";
import { EngineError, hasLlmConfig, hasLlmKey, LLM_MODEL, type ModelUsage } from "../lib/llm";
import type { SearchProvider } from "../lib/search";
import { ResearchInputSchema } from "../lib/types";

const hit = z.object({ title: z.string(), url: z.string().url(), content: z.string(), publishedDate: z.string().nullable() });
const archiveSchema = z.object({
  kind: z.literal("live-paired-search-only"), completedAt: z.string().datetime(), stoppedReason: z.null(),
  plan: z.object({ sha256: z.string().length(64) }), casesSha256: z.string().length(64),
  conditions: z.object({ version: z.literal(1), casesSha256: z.string().length(64),
    caseIds: z.array(z.string()), providers: z.tuple([z.literal("tavily"), z.literal("exa")]),
    startDate: z.string().date(), endDate: z.string().date(), maxResults: z.literal(6), retries: z.literal(0),
  }).passthrough(),
  runs: z.array(z.object({ caseId: z.string(), provider: z.enum(["tavily", "exa"]),
    attempts: z.array(z.object({ query: z.string(), error: z.null(), hits: z.array(hit).max(6),
      costUsd: z.number().nullable(), credits: z.number().nullable() })),
  })),
});

async function main() {
  const [archivePath, outPath, caseId, providerId, optIn, ...extra] = process.argv.slice(2);
  const dataRoot = resolve("data");
  if (!archivePath || !outPath || !resolve(outPath).startsWith(dataRoot + sep) ||
      !caseId || !["tavily", "exa"].includes(providerId) || optIn !== "--live-llm" || extra.length)
    throw new Error("Usage: <search-archive> data/<new-output>.json <case-id> <tavily|exa> --live-llm");
  if (!hasLlmKey() || !hasLlmConfig() || !process.env.LLM_MODEL?.trim() || LLM_MODEL().includes(","))
    throw new Error("One explicit server-side LLM model and key are required");
  const [bytes, planBytes, casesBytes] = await Promise.all([
    readFile(archivePath), readFile("evaluation/known-source-live-plan.json"), readFile("evaluation/cases.json"),
  ]);
  const sha256 = (value: Buffer) => createHash("sha256").update(value).digest("hex");
  const rawArchive = JSON.parse(bytes.toString("utf8"));
  const archive = archiveSchema.parse(rawArchive);
  if (archive.plan.sha256 !== sha256(planBytes) || archive.casesSha256 !== sha256(casesBytes) ||
      archive.conditions.casesSha256 !== archive.casesSha256 ||
      JSON.stringify(rawArchive.conditions) !== JSON.stringify(JSON.parse(planBytes.toString("utf8"))))
    throw new Error("Search plan or case dataset mismatch");
  const scenario = cases.find((item) => item.id === caseId);
  const matching = archive.runs.filter((run) => run.caseId === caseId && run.provider === providerId);
  if (!scenario || !archive.conditions.caseIds.includes(caseId) || matching.length !== 1 ||
      matching[0].attempts.length !== scenario.queries.length ||
      !scenario.queries.every(({ query }, index) => matching[0].attempts[index].query === query))
    throw new Error("Incomplete or changed search archive for the selected case");
  const attempts = matching[0].attempts;
  const cache: SearchProvider = {
    id: providerId, label: `${providerId} archive`, configured: () => true,
    async search(query) {
      const attempt = attempts.find((item) => item.query === query);
      if (!attempt) throw new EngineError("CACHE_MISS", "Поисковый запрос отсутствует в архиве.");
      return { hits: attempt.hits, credits: attempt.credits, costUsd: attempt.costUsd };
    },
  };
  const usage: ModelUsage[] = [];
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
  const output = {
    kind: "cached-search-single-report", sourceSha256: sha256(bytes), startedAt: new Date().toISOString(),
    completedAt: null as string | null, caseId, provider: providerId, model: LLM_MODEL(),
    asOf: archive.conditions.endDate, maxTotalReportedTokens: 30_000,
    searchCostUsd: attempts.reduce((sum, item) => sum + (item.costUsd ?? 0), 0),
    usage, error: null as string | null, report: null as Awaited<ReturnType<typeof runResearch>> | null,
  };
  const path = resolve(outPath);
  const save = () => writeFile(path, JSON.stringify(output, null, 2) + "\n", { mode: 0o600 });
  await writeFile(path, JSON.stringify(output, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  try {
    output.report = await runResearch(ResearchInputSchema.parse({ ...scenario, periodDays: 365 }), () => {}, signal, {
      researchOnly: true, providers: [cache], queries: scenario.queries, maxResults: 6, searchRetries: 0,
      asOf: archive.conditions.endDate,
      onUsage: (entry) => {
        usage.push(entry);
        const total = usage.reduce((sum, item) => sum + (item.inputTokens ?? 0) + (item.outputTokens ?? 0), 0);
        if (total >= output.maxTotalReportedTokens) controller.abort("LLM_TOKEN_CAP");
      },
    });
  } catch (error) {
    output.error = controller.signal.aborted ? "LLM_TOKEN_CAP"
      : error instanceof EngineError ? error.code : error instanceof Error ? error.name : "INTERNAL";
  }
  output.completedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ kind: output.kind, caseId, provider: providerId, error: output.error,
    quoted: output.report?.stats.evidenceFunnel?.quoted ?? null, llmCalls: usage.length,
    reportedTokens: usage.reduce((sum, item) => sum + (item.inputTokens ?? 0) + (item.outputTokens ?? 0), 0) }));
  if (output.error) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Cached report failed");
  process.exitCode = 1;
});
