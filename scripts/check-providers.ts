import { z } from "zod";
import { callJson, EngineError, webSearch } from "../lib/llm";

async function check(name: string, probe: () => Promise<unknown>) {
  try {
    await probe();
    console.log(`${name}: OK`);
  } catch (error) {
    console.error(`${name}: ${error instanceof EngineError ? `${error.code} — ${error.message}` : "Не удалось выполнить проверку."}`);
    process.exitCode = 1;
  }
}

async function main() {
  const end = new Date();
  const start = new Date(end.getTime() - 365 * 864e5);
  await Promise.all([
    check("Tavily", async () => {
      const hits = await webSearch("Japan electric bicycle market", {
        startDate: start.toISOString().slice(0, 10),
        endDate: end.toISOString().slice(0, 10),
        maxResults: 1,
        signal: AbortSignal.timeout(35_000),
      });
      if (!hits.length) throw new EngineError("NO_RESULTS", "На контрольный запрос не найдено публикаций.");
    }),
    check("LLM", () => callJson({
      instructions: 'Return a JSON object with the boolean field "ok" set to true.',
      input: "Run the connection check.",
      maxTokens: 256,
      signal: AbortSignal.timeout(35_000),
    }, (raw) => z.object({ ok: z.literal(true) }).parse(raw), 0)),
  ]);
}

void main();
