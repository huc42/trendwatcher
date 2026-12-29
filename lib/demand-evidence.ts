import type { Source } from "./types";
import { isRussianMarketEvidence } from "./russia-market";

const demand = /продаж|спрос|потреблен|отгруз|закупил|купил|заказ[аов]/iu;
const year = /(?<!\d)(?:19|20)\d{2}(?!\d)/gu;
const datedPrior = /год к году|за год|годом ранее|прошл\p{L}* год|по сравнению с (?:тем же|прошл|предыдущ|аналогичн|(?:19|20)\d{2})/iu;
const up = /вырос|увелич|поднял|рост\p{L}*|(?:на \d[\d,.]*\s*% )больше/iu;
const down = /снизил|сократил|упал|падени|снижен|(?:на \d[\d,.]*\s*% )меньше/iu;

export function demandComparison(source: Source) {
  const quote = source.evidenceQuote ?? "";
  if (!isRussianMarketEvidence(source) || !demand.test(quote) || up.test(quote) === down.test(quote)) return null;
  const years = [...new Set(quote.match(year))].sort();
  if (years.length !== 2 && !(years.length === 1 && datedPrior.test(quote))) return null;
  // Count an isolated comparison even when its object or units cannot be paired.
  // Never borrow a unit or product from a title or from the model's paraphrase.
  const object = quote.match(/(?:продаж\p{L}*|спрос\p{L}*|потреблен\p{L}*|отгруз\p{L}*)\s+(?:на\s+)?(.+?)(?=\s+(?:в\s+России|(?:в|за|с)\s+\d|вырос|увелич|снизил|сократил|упал|составил|поднял)|[;:,.]|$)/iu)?.[1];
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
  return {
    key: product && period && !subperiod && units.length === 1 && units[0] !== "money"
      ? [product, period, units[0], up.test(quote) ? "up" : "down"].join("|")
      : null,
  };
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
  const measured = sources.filter(isDatedDemandComparison);
  const comparisonsByMetric = new Map<string, Set<string>>();
  for (const source of measured) {
    const key = demandComparison(source)?.key;
    const hostname = URL.parse(source.url ?? "")?.hostname;
    if (!key || !hostname) continue;
    const publishers = comparisonsByMetric.get(key) ?? new Set<string>();
    publishers.add(hostname.replace(/^(www\.|m\.|amp\.)/iu, ""));
    comparisonsByMetric.set(key, publishers);
  }
  return { comparisons: measured.length, comparable: [...comparisonsByMetric.values()].some(publishers => publishers.size >= 2) };
}

export function corroboratedDemandTrend(sources: Source[]) {
  if (sources.length < 2) return false;
  const key = demandComparison(sources[0])?.key;
  return !!key && sources.every(source => demandComparison(source)?.key === key) && evidenceCoverage(sources).comparable;
}
