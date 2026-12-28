/** Bounded live search-only comparison. Queries are read unchanged from evaluation/cases.json. */
import "server-only";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { exa, tavily, type SearchAttempt, type SearchProvider } from "../lib/search";

type Scenario = { id: string; queries: { angle: string; query: string }[] };
type Plan = {
  version: number; casesSha256: string; caseIds: string[]; startDate: string; endDate: string;
  maxResults: number; retries: number; providers: string[]; maxExaReportedCostUsd: number;
};

async function main() {
  const [planPath, outputPath] = process.argv.slice(2);
  const dataRoot = resolve("data");
  if (!planPath || !outputPath || !resolve(outputPath).startsWith(dataRoot + sep))
    throw new Error("Usage: search-known-sources evaluation/<plan>.json data/<new-output>.json");
  const [planBytes, casesBytes] = await Promise.all([readFile(planPath), readFile("evaluation/cases.json")]);
  const plan = JSON.parse(planBytes.toString("utf8")) as Plan;
  const cases = JSON.parse(casesBytes.toString("utf8")) as Scenario[];
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  if (plan.version !== 1 || plan.caseIds.length !== 3 || new Set(plan.caseIds).size !== 3 ||
    plan.casesSha256 !== sha256(casesBytes) ||
    plan.maxResults !== 6 || plan.retries !== 0 || plan.maxExaReportedCostUsd !== 0.12 ||
    plan.startDate !== "2025-12-22" || plan.endDate !== "2026-12-22" ||
    JSON.stringify(plan.providers) !== JSON.stringify(["tavily", "exa"]))
    throw new Error("Plan exceeds the reviewed search budget");
  const selected = plan.caseIds.map((id) => cases.find((item) => item.id === id));
  if (selected.some((item) => !item || item.queries.length !== 3)) throw new Error("Missing or changed benchmark cases");
  if (!tavily.configured() || !exa.configured()) throw new Error("Both server-side search keys are required");
  const output = {
    kind: "live-paired-search-only", startedAt: new Date().toISOString(), completedAt: null as string | null,
    plan: { path: planPath, sha256: sha256(planBytes) }, casesSha256: sha256(casesBytes),
    conditions: plan, exaReportedCostUsd: 0, stoppedReason: null as string | null,
    runs: plan.caseIds.flatMap((caseId) => plan.providers.map((provider) => ({
      caseId, provider, status: "search_only", attempts: [] as SearchAttempt[], report: null,
    }))),
  };
  const path = resolve(outputPath);
  const save = () => writeFile(path, JSON.stringify(output, null, 2) + "\n", { mode: 0o600 });
  await writeFile(path, JSON.stringify(output, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  const providers: Record<string, SearchProvider> = { tavily, exa };
  for (const [caseIndex, scenario] of selected.entries()) {
    for (const [queryIndex, item] of scenario!.queries.entries()) {
      const order = (caseIndex + queryIndex) % 2 ? [...plan.providers].reverse() : plan.providers;
      for (const providerId of order) {
        if (providerId === "exa" && output.exaReportedCostUsd >= plan.maxExaReportedCostUsd) {
          output.stoppedReason = "EXA_COST_CAP";
          await save();
          return;
        }
        const provider = providers[providerId];
        const started = performance.now();
        let attempt: SearchAttempt;
        try {
          const response = await provider.search(item.query, {
            startDate: plan.startDate, endDate: plan.endDate, maxResults: plan.maxResults,
            retries: 0, signal: AbortSignal.timeout(20_000),
          });
          attempt = { provider: providerId, query: item.query, latencyMs: Math.round(performance.now() - started),
            error: null, ...response };
          if (providerId === "exa") {
            if (response.costUsd === null) output.stoppedReason = "EXA_COST_UNKNOWN";
            else {
              output.exaReportedCostUsd += response.costUsd;
              if (output.exaReportedCostUsd >= plan.maxExaReportedCostUsd) output.stoppedReason = "EXA_COST_CAP";
            }
          }
        } catch (error) {
          const code = error instanceof Error && "code" in error ? String(error.code) : "SEARCH_ERROR";
          attempt = { provider: providerId, query: item.query, latencyMs: Math.round(performance.now() - started),
            error: code, hits: [], costUsd: null, credits: null };
          if (providerId === "exa") output.stoppedReason = code;
        }
        output.runs.find((run) => run.caseId === scenario!.id && run.provider === providerId)!.attempts.push(attempt);
        await save();
        console.log(`${scenario!.id} ${providerId} ${queryIndex + 1}/3 ${attempt.error ?? "ok"}`);
        if (output.stoppedReason) return;
      }
    }
  }
  output.completedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ kind: output.kind, searches: output.runs.reduce((sum, run) => sum + run.attempts.length, 0),
    exaReportedCostUsd: output.exaReportedCostUsd }));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Live search diagnostic failed");
  process.exitCode = 1;
});
