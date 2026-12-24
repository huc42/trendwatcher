import "server-only";
import { z } from "zod";
import { normalizeExcerpt } from "./evidence";
import { EngineError, fetchJson } from "./provider-http";
import type { Source } from "./types";

// Read through the provider. The app server only connects to Tavily.
export function extractableUrl(source: Source) {
  const parsed = URL.parse(source.url ?? "");
  if (source.verification !== "verified" || !parsed || parsed.protocol !== "https:" || parsed.port ||
      parsed.username || parsed.password || !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(parsed.hostname) ||
      /\.(local|internal|localhost)$/i.test(parsed.hostname)) return;
  return parsed.href;
}

export async function extractReviewPages(sources: Source[], query: string, signal?: AbortSignal, depth: "basic" | "advanced" = "basic") {
  const key = process.env.TAVILY_API_KEY?.trim();
  if (!key) throw new EngineError("NO_API_KEY", "Нет ключа Tavily.");
  if (sources.length < 1 || sources.length > 5 || !query.trim()) throw new Error("Invalid sample");
  const urls = sources.map((source) => {
    const url = extractableUrl(source);
    if (!url) throw new Error("Invalid URL");
    return url;
  });
  if (new Set(urls).size !== urls.length) throw new Error("Duplicate URL");
  const result = await fetchJson("https://api.tavily.com/extract", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      urls, query: query.slice(0, 380), chunks_per_source: 3, format: "text",
      extract_depth: depth, include_usage: true, timeout: 12,
    }),
  }, { retries: 0, service: "Tavily Extract", timeoutMs: 20_000, signal });
  const parsed = z.object({
    results: z.array(z.object({ url: z.string(), raw_content: z.string().nullish() })),
    usage: z.object({ credits: z.number().nonnegative() }).nullish(),
  }).parse(result);
  return {
    credits: parsed.usage?.credits ?? null,
    pages: urls.map((url, i) => {
      const source = sources[i];
      const item = parsed.results.find((r) => URL.parse(r.url)?.href === url);
      const content = item?.raw_content ?? "";
      const text = normalizeExcerpt(content).slice(0, 3600);
      return {
        id: source.id, url, text, searchExcerpt: source.excerpt ?? "",
        quoteFound: text && source.evidenceQuote ? text.includes(source.evidenceQuote) : null,
        publishedOnPage: explicitPublicationDate(content),
      };
    }),
  };
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December",
];
const englishDate = new RegExp(`^(${MONTHS.join("|")}) (\\d{1,2}), (\\d{4})$`, "i");

/** A visibly labelled publication date. Body dates and "last updated" are ignored. */
export function explicitPublicationDate(raw: string) {
  const dates = new Set<string>();
  const datePattern = /(?:^|\n)[ \t#*>]*(?:publish(?:ed)? date|date published|published|дата публикации)(?=[\s:*])[\s:*]*(\d{4}-\d{2}-\d{2}|[a-z]+ \d{1,2}, \d{4})(?!\d)/giu;
  for (const match of raw.slice(0, 1600).matchAll(datePattern)) {
    const text = match[1];
    const parts = text.match(englishDate);
    const date = parts
      ? `${parts[3]}-${String(MONTHS.findIndex((month) => month.toLowerCase() === parts[1].toLowerCase()) + 1).padStart(2, "0")}-${parts[2].padStart(2, "0")}`
      : text;
    if (z.iso.date().safeParse(date).success) dates.add(date);
  }
  return dates.size === 1 ? [...dates][0] : null;
}
