import "server-only";
import { extractableUrl, extractReviewPages } from "./review-extraction";
import type { Source } from "./types";

/** At most one Basic extraction request per research, only from the search result set. */
export async function expandEffectSources(sources: Source[], question: string, signal?: AbortSignal) {
  const candidates = sources.map((source) => ({
    source,
    url: extractableUrl(source),
    metricHint: /\d\s*%|\d\s*(?:hours?|days?|minutes?|час|минут|дн)/iu.test(source.excerpt ?? ""),
  })).sort((a, b) => Number(b.metricHint) - Number(a.metricHint));
  const hosts = new Set<string>();
  const selected: Source[] = [];
  for (const { source, url } of candidates) {
    if (!url) continue;
    const host = new URL(url).hostname.replace(/^www\./, "");
    if (hosts.has(host)) continue;
    hosts.add(host);
    selected.push(source);
    if (selected.length >= 3) break;
  }
  if (!selected.length) return { sources, completed: 0, attempted: 0, error: false };
  try {
    const result = await extractReviewPages(selected, question, signal);
    const pages = new Map(result.pages.filter((page) => page.text).map((page) => [page.id, page]));
    return {
      completed: pages.size,
      attempted: selected.length,
      error: false,
      sources: sources.map((source) => {
        const page = pages.get(source.id);
        if (!page) return source;
        const added = page.text.slice(0, 1500);
        const excerpt = source.excerpt ?? "";
        return {
          ...source,
          publishedOnPage: page.publishedOnPage ?? undefined,
          addedPageExcerpt: true,
          // Keep the search fragment and put an explicit boundary between fragments.
          excerpt: excerpt && excerpt !== added ? `${excerpt} … ${added}` : added,
        };
      }),
    };
  } catch {
    signal?.throwIfAborted();
    return { sources, completed: 0, attempted: selected.length, error: true };
  }
}
