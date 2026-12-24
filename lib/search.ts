import "server-only";
import { z } from "zod";
import { EngineError, fetchJson, limiter } from "./provider-http";

export interface SearchHit {
  title: string;
  url: string;
  content: string;
  publishedDate: string | null;
}

export type SearchOptions = {
  startDate: string;
  endDate: string;
  maxResults: number;
  signal?: AbortSignal;
  retries?: number;
};

export type SearchResponse = {
  hits: SearchHit[];
  costUsd: number | null;
  credits: number | null;
};

export interface SearchProvider {
  id: string;
  label: string;
  configured(): boolean;
  search(query: string, options: SearchOptions): Promise<SearchResponse>;
}

export type SearchAttempt = {
  provider: string;
  query: string;
  latencyMs: number;
  error: string | null;
  hits: SearchHit[];
  costUsd: number | null;
  credits: number | null;
};

const key = (name: string) => process.env[name]?.trim();
const hit = z.object({ title: z.string().nullish(), url: z.string().min(1) });
const resultList = <T extends z.ZodTypeAny>(item: T) => z.array(item.nullable().catch(null));
const searchTimeout = { timeoutMs: 15_000 };

export const tavily: SearchProvider = {
  id: "tavily",
  label: "Tavily",
  configured: () => !!key("TAVILY_API_KEY"),
  async search(query, options) {
    const raw = await fetchJson("https://api.tavily.com/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key("TAVILY_API_KEY")}` },
      body: JSON.stringify({
        query: query.slice(0, 380),
        topic: "general",
        search_depth: "basic",
        auto_parameters: false,
        max_results: options.maxResults,
        start_date: options.startDate,
        end_date: options.endDate,
        include_published_date: true,
        include_answer: false,
        include_raw_content: false,
        include_images: false,
      }),
    }, { ...searchTimeout, retries: options.retries ?? 1, signal: options.signal, service: "Tavily" });
    const parsed = z.object({
      results: resultList(hit.extend({ content: z.string().nullish(), published_date: z.string().nullish() })),
      usage: z.object({ credits: z.number().nonnegative().optional() }).nullish(),
    }).safeParse(raw);
    if (!parsed.success) throw new EngineError("BAD_SEARCH_RESPONSE", "Tavily вернул некорректный ответ.");
    const hits = parsed.data.results.flatMap((r) => r ? [{ title: r.title || "", url: r.url, content: r.content ?? "", publishedDate: r.published_date ?? null }] : []);
    if (!hits.length && parsed.data.results.length) throw new EngineError("BAD_SEARCH_RESPONSE", "Tavily вернул некорректные результаты поиска.");
    return { hits, costUsd: null, credits: parsed.data.usage?.credits ?? 1 };
  },
};

export const exa: SearchProvider = {
  id: "exa",
  label: "Exa",
  configured: () => !!key("EXA_API_KEY"),
  async search(query, options) {
    const raw = await fetchJson("https://api.exa.ai/search", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key("EXA_API_KEY")}` },
      body: JSON.stringify({
        query: query.slice(0, 380),
        type: "auto",
        numResults: options.maxResults,
        startPublishedDate: `${options.startDate}T00:00:00.000Z`,
        endPublishedDate: `${options.endDate}T23:59:59.999Z`,
        contents: { highlights: true },
      }),
    }, { ...searchTimeout, retries: options.retries ?? 1, signal: options.signal, service: "Exa" });
    const parsed = z.object({
      results: resultList(hit.extend({ highlights: z.array(z.string()).nullish(), publishedDate: z.string().nullish() })),
      costDollars: z.object({ total: z.number().nonnegative().optional() }).nullish(),
    }).safeParse(raw);
    if (!parsed.success) throw new EngineError("BAD_SEARCH_RESPONSE", "Exa вернул некорректный ответ.");
    const hits = parsed.data.results.flatMap((r) => r ? [{ title: r.title || "", url: r.url, content: r.highlights?.join(" ") ?? "", publishedDate: r.publishedDate ?? null }] : []);
    if (!hits.length && parsed.data.results.length) throw new EngineError("BAD_SEARCH_RESPONSE", "Exa вернул некорректные результаты поиска.");
    return { hits, costUsd: parsed.data.costDollars?.total ?? null, credits: null };
  },
};

export const searchProviders: readonly SearchProvider[] = [tavily, exa];

export function configuredSearchProviders() {
  const order = process.env.SEARCH_PROVIDERS?.trim() || "tavily";
  const ids = [...new Set(order.toLowerCase().split(",").map((id) => id.trim()).filter(Boolean))];
  const providers = ids.map((id) => searchProviders.find((p) => p.id === id));
  if (providers.some((p) => !p) || !providers.length)
    throw new EngineError("SEARCH_CONFIG", "Проверьте порядок и названия провайдеров в SEARCH_PROVIDERS.");
  return providers.filter((p): p is SearchProvider => !!p?.configured());
}

const searchSlot = limiter(3);

export async function searchWithFallback(
  providers: readonly SearchProvider[],
  query: string,
  options: SearchOptions,
  onAttempt?: (attempt: SearchAttempt) => void,
) {
  let failure: EngineError | undefined;
  for (const provider of providers) {
    const start = performance.now();
    try {
      options.signal?.throwIfAborted();
      if (!provider.configured()) throw new EngineError("NO_API_KEY", `Отсутствует ключ ${provider.label}.`);
      const result = await searchSlot(() => provider.search(query, options));
      result.hits = result.hits.slice(0, options.maxResults);
      onAttempt?.({ provider: provider.id, query, latencyMs: Math.round(performance.now() - start), error: null, ...result });
      return { provider: provider.id, ...result };
    } catch (error) {
      options.signal?.throwIfAborted();
      if (!(error instanceof EngineError)) throw error;
      failure = error;
      onAttempt?.({ provider: provider.id, query, latencyMs: Math.round(performance.now() - start), error: error.code, hits: [], costUsd: null, credits: null });
    }
  }
  throw failure ?? new EngineError("NO_API_KEY", "Нет настроенных поисковых провайдеров.");
}
