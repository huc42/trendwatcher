import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { prepareReview } from "../lib/benchmark-review";
import { EngineError } from "../lib/provider-http";
import { extractReviewPages } from "../lib/review-extraction";

async function main() {
  const [artifact, output, caseId, ids, optIn, ...extra] = process.argv.slice(2);
  if (!output || existsSync(output) || !caseId || !ids || optIn !== "--live" || extra.length)
    throw new Error("Invalid arguments");
  const packet = prepareReview(readFileSync(artifact, "utf8"));
  const selection = ids.split(",");
  const sources = selection.map((ref) => {
    const [variant, id, ...rest] = ref.split("/");
    const run = packet.reports.find((r) => r.caseId === caseId && r.variant === variant);
    const source = run?.sources.find((s) => s.id === id);
    if (!source || rest.length) throw new Error("Unknown source");
    return { ...source, id: ref };
  });
  const query = packet.reports.find((r) => r.caseId === caseId && r.report)?.report?.input.question;
  if (!query) throw new Error("Unknown case");
  const start = performance.now();
  const result = await extractReviewPages(sources, query);
  const out = { artifactSha256: packet.artifactSha256, caseId, query, latencyMs: Math.round(performance.now() - start), ...result };
  writeFileSync(output, JSON.stringify(out, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  console.log(`Извлечено страниц: ${out.pages.filter((p) => p.text).length} из ${sources.length}`);
}

void main().catch((e) => {
  console.error(e instanceof EngineError ? e.code : "Проверьте аргументы <artifact> <new-output> <case> A/S1_1,B/S2_1 --live и формат ответа.");
  process.exitCode = 1;
});
