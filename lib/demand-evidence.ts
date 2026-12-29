import type { Source } from "./types";
import { isRussianMarketEvidence } from "./russia-market";

const demand = /продаж|спрос|потреблен|отгруз|закупил|купил|заказ[аов]/iu;
const year = /(?<!\d)(?:19|20)\d{2}(?!\d)/gu;
const datedPrior = /год к году|за год|годом ранее|прошл\p{L}* год|по сравнению с (?:тем же|прошл|предыдущ|аналогичн|(?:19|20)\d{2})/iu;
const up = /вырос|увелич|поднял|рост\p{L}*|(?:на \d[\d,.]*\s*% )больше/iu;
const down = /снизил|сократил|уменьшил|упал|падени|снижен|(?:на \d[\d,.]*\s*% )меньше/iu;
const endpoints = /(?<!\p{L})с\s+(\d[\d,.]*)(?:\s+\p{L}+\.?)?\s+до\s+(\d[\d,.]*)/iu;

function demandChannel(quote: string) {
  const named = quote.match(/(?:[Нн]а (?:маркетплейсе|площадке)|[Вв] (?:сети|магазинах))\s+[«"]?([\p{Lu}][\p{L}\p{N}-]{2,30})(?=[»"\s,.:;]|$)/u)?.[1]
    ?? quote.match(/[Нн]а\s+[«"]?([A-Z][A-Za-z0-9-]{2,30}|Вайлдберриз|Озон|Яндекс Маркете)(?=[»"\s,.:;]|$)/u)?.[1];
  if (named) return named;
  return quote.match(/на маркетплейсах|в интернет-магазинах|в розничных сетях|в крупных сетях|в офлайн-рознице|в оптовом канале/iu)?.[0] ?? null;
}

function namedPublisher(quote: string) {
  const cited = quote.match(/(?:[Пп]о данным|[Пп]о статистике|[Сс]огласно (?:данным|аналитике)|подготовленн\p{L}*|опубликованн\p{L}*)\s+[«"]?([\p{Lu}][\p{L}\p{N}-]{2,30})(?=[»",.:;]|$)/u)?.[1];
  return cited && !/^(?:Анализ|Отч[её]т|Обзор|Исследован)\p{L}*$/iu.test(cited) ? cited : null;
}

function comparisonPublisher(source: Source, quote: string, channel: string | null) {
  const direct = namedPublisher(quote);
  if (direct || !channel || !source.excerpt) return direct;
  const index = source.excerpt.indexOf(quote);
  if (index <= 0) return null;
  // Use only the preceding complete sentence in the same provider fragment.
  const before = source.excerpt.slice(Math.max(0, index - 260), index).trim();
  const previous = before.match(/(?<![\p{L}\p{N}])((?:[Пп]о данным|[Пп]о статистике|[Сс]огласно (?:данным|аналитике)) [^.?!…]+\.)$/u)?.[1];
  if (!previous || !demand.test(previous) || !previous.toLowerCase().includes(channel.toLowerCase())) return null;
  return namedPublisher(previous);
}

export function demandComparison(source: Source) {
  const quote = source.evidenceQuote ?? "";
  if (!isRussianMarketEvidence(source) || !demand.test(quote) || up.test(quote) === down.test(quote)) return null;
  const years = [...new Set(quote.match(year))].sort();
  const values = quote.match(endpoints);
  if (years.length !== 2 && !(years.length === 1 && (datedPrior.test(quote) || values))) return null;
  // Count an isolated comparison even when its object or units cannot be paired.
  // Never borrow a unit or product from a title or from the model's paraphrase.
  const object = quote.match(/(?:продаж\p{L}*|спрос\p{L}*|потреблен\p{L}*|отгруз\p{L}*)\s+(?:на\s+)?(.+?)(?=\s+(?:в\s+России|(?:в|за|с)\s+\d|вырос|увелич|снизил|сократил|уменьшил|упал|составил|поднял)|[;:.]|$)/iu)?.[1];
  const product = (object?.toLowerCase().match(/\p{L}{4,}/gu) ?? [])
    .map(word => word.replace(/(?:иями|ами|ями|ыми|ими|ого|его|ых|их|ую|ая|ые|ый|ое|ах|ях|ов|ев|ей|ом|ем|ия|ий|а|ы|и|у|е)$/u, ""))
    .sort().join(" ");
  const units = [...new Set(quote.match(/\d[\d,.]*(?:\s+(?:тыс\.?|млн\.?|млрд\.?))?\s*(?:тонн\p{L}*|кг(?!\p{L})|литр\p{L}*|штук\p{L}*|упаков\p{L}*|руб\p{L}*)/giu)
    ?.map(unit => {
      if (/тонн|кг/iu.test(unit)) return "weight";
      if (/литр/iu.test(unit)) return "volume";
      if (/руб/iu.test(unit)) return "money";
      return /упаков/iu.test(unit) ? "packages" : "items";
    }))];
  const subperiod = /(?:январ|феврал|март|апрел|\d\s+ма[йяе]|июн|июл|август|сентябр|октябр|ноябр|декабр|квартал|полугоди|месяц)/iu.test(quote);
  const period = years.length === 2 ? years.join("-") : null;
  const channel = demandChannel(quote);
  const unit = units.length === 1 ? units[0] : null;
  return {
    object: object?.trim() ?? null,
    channel,
    publisher: comparisonPublisher(source, quote, channel),
    unit,
    fingerprint: product && unit && values ? [product, channel, years.join("-"), unit, values[1], values[2]].join("|") : null,
    key: product && period && !subperiod && !channel && unit && unit !== "money"
      ? [product, period, unit, up.test(quote) ? "up" : "down"].join("|")
      : null,
  };
}

/** Reuse only a named author or marketplace and the measured category from a literal quote. */
export function sourceDemandQuery(sources: Source[]) {
  for (const source of sources) {
    const comparison = demandComparison(source);
    if (!comparison?.object) continue;
    const name = comparison.publisher ?? comparison.channel;
    if (!name || !/^[\p{Lu}][\p{L}\p{N}-]{2,30}$/u.test(name)) continue;
    const category = comparison.object.match(/[\p{L}\p{N}]+/gu)?.slice(0, 12).join(" ");
    if (!category || category.length < 8) continue;
    return {
      angle: `Проверка данных источника ${name}`,
      query: `Россия ${name} ${category} статистика продаж физический объём`,
      scope: "russia" as const,
    };
  }
}

export function isDatedDemandComparison(source: Source) {
  return demandComparison(source) !== null;
}

/** Prioritize excerpts likely to explain demand and periods when selecting a few pages to read. */
export function demandExcerptPriority(source: Source) {
  const excerpt = source.excerpt ?? "";
  const text = source.title + " " + excerpt;
  return Number(demand.test(text)) * 2 + Number((text.match(year)?.length ?? 0) > 0) + Number(datedPrior.test(text)) * 2 +
    Number(source.marketRelevance === "russia") - Number(/прогноз до|forecast|топ-\d+|рейтинг товаров/iu.test(source.title)) * 2;
}

export function evidenceCoverage(sources: Source[]) {
  const comparisonsByMetric = new Map<string, { publication: string; origin: string; quote: string; fingerprint: string | null }[]>();
  let comparisons = 0;
  for (const source of sources) {
    const comparison = demandComparison(source);
    if (!comparison) continue;
    comparisons++;
    const key = comparison.key;
    const hostname = URL.parse(source.url ?? "")?.hostname;
    if (!key || !hostname) continue;
    const publication = hostname.replace(/^(www\.|m\.|amp\.)/iu, "");
    const origin = (comparison.publisher ?? publication.split(".")[0]).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const quote = source.evidenceQuote!.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    const publishers = comparisonsByMetric.get(key) ?? [];
    publishers.push({ publication, origin, quote, fingerprint: comparison.fingerprint });
    comparisonsByMetric.set(key, publishers);
  }
  const comparable = [...comparisonsByMetric.values()].some(publishers => publishers.some((a, i) =>
    publishers.slice(i + 1).some(b => a.publication !== b.publication && a.origin !== b.origin && a.quote !== b.quote &&
      (!a.fingerprint || a.fingerprint !== b.fingerprint))));
  return { comparisons, comparable };
}

export function corroboratedDemandTrend(sources: Source[]) {
  if (sources.length < 2) return false;
  const key = demandComparison(sources[0])?.key;
  return !!key && sources.every(source => demandComparison(source)?.key === key) && evidenceCoverage(sources).comparable;
}
