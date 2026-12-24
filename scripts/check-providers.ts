import { z } from "zod";
import { callJson, EngineError } from "../lib/llm";
import { searchWithFallback, searchProviders } from "../lib/search";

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
  const selected = process.argv.slice(2);
  const providers = selected.length ? searchProviders.filter((p) => selected.includes(p.id)) : searchProviders;
  if (selected.some((id) => !searchProviders.some((p) => p.id === id))) throw new EngineError("SEARCH_CONFIG", "Укажите tavily и/или exa.");
  for (const provider of providers) {
    await check(provider.label, async () => {
      const { hits } = await searchWithFallback([provider], "Japan electric bicycle market", {
        startDate: start.toISOString().slice(0, 10),
        endDate: end.toISOString().slice(0, 10),
        maxResults: 1,
        retries: 0,
        signal: AbortSignal.timeout(20_000),
      });
      if (!hits.some((hit) => hit.content.trim())) throw new EngineError("NO_RESULTS", "На контрольный запрос не найдено публикаций с фрагментами.");
    });
  }
  await check("LLM", () => callJson({
    instructions: 'Return a JSON object with the boolean field "ok" set to true.',
    input: "Run the connection check.",
    maxTokens: 256,
    signal: AbortSignal.timeout(25_000),
  }, (raw) => z.object({ ok: z.literal(true) }).parse(raw), 0));
}

void main().catch(() => {
  console.error("Используйте npm run check:providers -- tavily exa.");
  process.exitCode = 1;
});
