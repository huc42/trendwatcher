/** Offline diagnostic on an archived live benchmark. No API calls or model judging. */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { auditKnownSources, type ArchivedRun, type KnownSource } from "../lib/known-source-audit";

async function main() {
  const [benchmarkPath, fixturePath, outputPath, caseArg] = process.argv.slice(2);
  const caseId = caseArg?.startsWith("--case=") ? caseArg.slice(7) : null;
  const dataRoot = resolve("data");
  if (!benchmarkPath || !fixturePath || !outputPath || !resolve(outputPath).startsWith(dataRoot + sep) ||
    (caseArg && !caseId))
    throw new Error("Usage: audit-known-sources <artifact.json> <known-sources.json> data/<new-output>.json [--case=id]");
  const [benchmarkBytes, fixtureBytes] = await Promise.all([readFile(benchmarkPath), readFile(fixturePath)]);
  const benchmark = JSON.parse(benchmarkBytes.toString("utf8")) as {
    startedAt?: string; asOf?: string; conditions?: unknown; runs?: ArchivedRun[];
    provider?: string; attempts?: ArchivedRun["attempts"]; report?: ArchivedRun["report"]; error?: string | null;
    maxResults?: number; pageExtraction?: boolean;
    cases?: { id: string; searches: ArchivedRun["attempts"] }[];
  };
  const fixture = JSON.parse(fixtureBytes.toString("utf8")) as { version?: number; anchors?: KnownSource[] };
  const anchors = caseId ? fixture.anchors?.filter((anchor) => anchor.caseId === caseId) : fixture.anchors;
  const searchOnlyCase = caseId && benchmark.cases?.find((item) => item.id === caseId);
  const runs = benchmark.runs ?? (caseId && benchmark.provider && benchmark.attempts && "report" in benchmark
    ? [{ caseId, provider: benchmark.provider, status: benchmark.error ? "failed" : "completed",
      attempts: benchmark.attempts, report: benchmark.report ?? null }]
    : searchOnlyCase && benchmark.provider ? [{ caseId: searchOnlyCase.id, provider: benchmark.provider,
      status: "search_only", attempts: searchOnlyCase.searches, report: null }]
    : null);
  if (fixture.version !== 1 || !Array.isArray(anchors) || !anchors.length || !Array.isArray(runs) ||
    runs.some((run) => !run.caseId || !run.provider || !Array.isArray(run.attempts) ||
      run.attempts.some((attempt) => !Array.isArray(attempt.hits))))
    throw new Error("Invalid fixture or archived benchmark");
  const selectedRuns = caseId ? runs.filter((run) => run.caseId === caseId) : runs;
  const result = auditKnownSources(anchors, selectedRuns);
  const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
  const output = {
    kind: "offline-known-source-diagnostic", generatedAt: new Date().toISOString(),
    benchmark: { path: benchmarkPath, sha256: sha256(benchmarkBytes), startedAt: benchmark.startedAt,
      asOf: benchmark.asOf, conditions: benchmark.conditions ?? { provider: benchmark.provider,
        maxResults: benchmark.maxResults, pageExtraction: benchmark.pageExtraction } },
    fixture: { path: fixturePath, sha256: sha256(fixtureBytes), version: fixture.version, caseId },
    ...result,
  };
  await writeFile(resolve(outputPath), JSON.stringify(output, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(JSON.stringify({ kind: output.kind, byProvider: output.byProvider, rows: output.rows.map(({ anchorId, provider, stage }) => ({ anchorId, provider, stage })) }));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Known-source audit failed");
  process.exitCode = 1;
});
