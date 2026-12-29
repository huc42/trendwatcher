import "server-only";
import { extractableUrl, extractReviewPages } from "./review-extraction";
import { hasRussianGeography, needsSampleGeography } from "./russia-market";
import { demandExcerptPriority } from "./demand-evidence";
import type { Source } from "./types";

/** One Basic request; optional one-URL Advanced retry for a page Basic could not read. */
export async function expandEffectSources(sources: Source[], question: string, signal?: AbortSignal, russianMarket = false, focus: "effect" | "demand" = "effect") {
  const candidates = sources.map((source) => ({
    source,
    url: extractableUrl(source),
    studyHint: russianMarket && /(?:провели|провел[аи]?|проведён|охвативш).{0,80}(?:исследован|опрос|компани|респондент)/iu.test(source.excerpt ?? ""),
    metricHint: /\d\s*%|\d\s*(?:hours?|days?|minutes?|час|минут|дн)/iu.test(source.excerpt ?? ""),
  })).sort((a, b) => focus === "demand"
    ? demandExcerptPriority(b.source) - demandExcerptPriority(a.source)
    : Number(b.studyHint) - Number(a.studyHint) || Number(b.metricHint) - Number(a.metricHint));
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
    let advancedAttempted = 0;
    let advancedCompleted = 0;
    let advancedFailed = false;
    const missing = result.pages.find((page) => !page.text);
    if (focus === "effect" && missing && process.env.EFFECT_PAGE_EXTRACT_ADVANCED === "1") {
      const source = selected.find((item) => item.id === missing.id)!;
      advancedAttempted = 1;
      try {
        const retry = await extractReviewPages([source], question, signal, "advanced");
        const page = retry.pages[0];
        if (page?.text) {
          pages.set(page.id, page);
          advancedCompleted = 1;
        }
      } catch {
        signal?.throwIfAborted();
        advancedFailed = true;
      }
    }
    // One opt-in follow-up on an already retrieved study. A publisher name alone
    // cannot establish where respondents live. Keep the two passages separate.
    const sample = focus === "effect" && russianMarket && process.env.RUSSIA_SAMPLE_EXTRACT === "1"
      ? selected.find((s) => {
        const text = pages.get(s.id)?.text.slice(0, 1500);
        return text && !hasRussianGeography(s.title) && needsSampleGeography(text + " … " + (s.excerpt ?? ""));
      }) : undefined;
    let sampleExcerpt: string | undefined;
    if (sample) {
      try {
        const query = "География выборки, сравнение регионов и федеральных округов России, данные респондентов по округам";
        const detail = await extractReviewPages([sample], query, signal);
        const passage = detail.pages[0]?.text.slice(0, 600).split(/(?<=[.!?])\s+/u)
          .find((sentence) => hasRussianGeography(sentence) && /регион|округ|выборк|респондент/iu.test(sentence) && /[.!]$/u.test(sentence));
        sampleExcerpt = passage;
      } catch {
        signal?.throwIfAborted();
      }
    }
    return {
      sampleAttempted: !!sample, sampleFound: !!sampleExcerpt,
      credits: result.credits,
      completed: pages.size,
      attempted: selected.length,
      error: false,
      advancedAttempted, advancedCompleted, advancedFailed,
      sources: sources.map((source) => {
        const page = pages.get(source.id);
        if (!page) return source;
        const added = page.text.slice(0, 1500);
        const excerpt = source.excerpt ?? "";
        return {
          ...source,
          publishedOnPage: page.publishedOnPage ?? undefined,
          addedPageExcerpt: true,
          ...(sample?.id === source.id && sampleExcerpt ? { sampleExcerpt } : {}),
          // Keep the search fragment and put an explicit boundary between fragments.
          excerpt: excerpt && excerpt !== added
            ? russianMarket ? `${added} … ${excerpt}` : `${excerpt} … ${added}`
            : added,
        };
      }),
    };
  } catch {
    signal?.throwIfAborted();
    return { sources, completed: 0, attempted: selected.length, error: true };
  }
}
