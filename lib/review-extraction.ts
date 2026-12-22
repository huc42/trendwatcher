import "server-only";
import { z } from "zod";
import { normalizeExcerpt } from "./evidence";
import { EngineError, fetchJson } from "./provider-http";
import type { Source } from "./types";

// Operator-selected pages only. Never fetch third-party URLs on the app server.
export async function extractReviewPages(sources: Source[], query: string) {
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key) throw new EngineError("NO_API_KEY", "Нет ключа Tavily.");
  if (sources.length < 1 || sources.length > 5 || !query.trim()) throw new Error("Invalid sample");
  const urls = sources.map(({ url, verification }) => {
    const parsed = URL.parse(url ?? "");
    if (verification !== "verified" || !parsed || parsed.protocol !== "https:" || parsed.port ||
        parsed.username || parsed.password || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(parsed.hostname) ||
        /\.(local|internal|localhost)$/i.test(parsed.hostname)) throw new Error("Invalid URL");
    return parsed.href;
  });
  if (new Set(urls).size !== urls.length) throw new Error("Duplicate URL");
  const result = await fetchJson("https://api.tavily.com/extract", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      urls, query: query.slice(0, 380), chunks_per_source: 3, format: "text",
      extract_depth: "basic", include_usage: true, timeout: 12,
    }),
  }, { retries: 0, service: "Tavily Extract", timeoutMs: 20_000 });
  const parsed = z.object({
    results: z.array(z.object({ url: z.string(), raw_content: z.string().nullish() })),
    usage: z.object({ credits: z.number().nonnegative() }).nullish(),
  }).parse(result);
  return {
    credits: parsed.usage?.credits ?? null,
    pages: urls.map((url, i) => {
      const source = sources[i];
      const item = parsed.results.find((r) => URL.parse(r.url)?.href === url);
      const text = normalizeExcerpt(item?.raw_content ?? "").slice(0, 3600);
      return {
        id: source.id, url, text, searchExcerpt: source.excerpt ?? "",
        quoteFound: text && source.evidenceQuote ? text.includes(source.evidenceQuote) : null,
      };
    }),
  };
}
