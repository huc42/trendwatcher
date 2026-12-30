import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareReview, reviewMarkdown, reviewTemplate, summarizeReview } from "../lib/benchmark-review";

const [artifact, outputDir, ratings, ...unexpected] = process.argv.slice(2);
if (!artifact || !outputDir || unexpected.length) {
  console.error("Usage: npm run benchmark:review -- <benchmark.json> <output-dir> [completed-ratings.json]");
  process.exitCode = 1;
} else {
  try {
    const packet = prepareReview(readFileSync(artifact, "utf8"));
    const outputs = ratings
      ? { "review-summary.json": JSON.stringify(summarizeReview(packet, JSON.parse(readFileSync(ratings, "utf8"))), null, 2) + "\n" }
      : { "review.md": reviewMarkdown(packet), "ratings.template.json": JSON.stringify(reviewTemplate(packet), null, 2) + "\n" };
    mkdirSync(outputDir, { recursive: true, mode: 0o700 });
    for (const [file, contents] of Object.entries(outputs)) {
      writeFileSync(join(outputDir, file), contents, { flag: "wx", mode: 0o600 });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Benchmark review failed.");
    process.exitCode = 1;
  }
}
