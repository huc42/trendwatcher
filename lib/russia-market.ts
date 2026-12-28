import type { Source } from "./types";

export const RUSSIA = "Россия";

const russianPlace = /(?<![\p{L}\p{N}])(?:росси(?:я|и|ю|ей|ею)|российск\p{L}*|рф|москв(?:а|ы|у|е|ой)|санкт[-‑ ]петербург\p{L}*|russia(?:n)?)(?![\p{L}\p{N}])/iu;
const mixedMarket = /(?:\bglobal\b|\bworldwide\b|и\s+мир\p{L}*|странах\s+снг|и\s+снг|и\s+за\s+рубежом|международн\p{L}*\s+(?:выборк|исследован)|(?<![\p{L}\p{N}])(?:кита[йяюе]|сша|ес|индии|япони[яию]|коре[яию]|франци[яию]|великобритани[яию]|европ[аеуы]|china|india|japan|korea|france|europe)(?![\p{L}\p{N}]))/iu;

export function hasRussianGeography(text: string) {
  return russianPlace.test(text) && !mixedMarket.test(text);
}

export function withRussianSearchFocus(query: string) {
  if ((query.match(/\p{Script=Cyrillic}/gu)?.length ?? 0) < 6) return null;
  return russianPlace.test(query) ? query : `Россия ${query}`;
}

export function sourceMarketRelevance(source: Source): NonNullable<Source["marketRelevance"]> {
  const geography = source.geography?.trim();
  if (!source.evidenceQuote || !geography || /невыясн|неизвест|не\s+(?:указ|установ)/iu.test(geography)) return "unconfirmed";
  if (geography !== RUSSIA) return russianPlace.test(geography) ? "unconfirmed" : "international";
  const quote = source.evidenceQuote;
  if (mixedMarket.test(quote)) return "unconfirmed";
  if (hasRussianGeography(quote) || hasRussianGeography(source.title)) return "russia";
  // An extracted result can be bound to the study introduction from the same
  // page when the introduction identifies the Russian study and its sample.
  const excerpt = source.excerpt ?? "";
  if (source.addedPageExcerpt && ["primary_research", "report", "company_announcement"].includes(source.evidenceType) &&
      /(?:провели|провел[аи]?|проведён).{0,80}(?:исследован|опрос)/iu.test(excerpt) &&
      /(?:охвативш|респондент|выборк)/iu.test(excerpt) && hasRussianGeography(excerpt)) return "russia";
  return "unconfirmed";
}

export function isRussianMarketEvidence(source: Source) {
  const quote = source.evidenceQuote ?? "";
  if (source.marketRelevance !== "russia" || source.evidenceType === "expert_opinion") return false;
  if (/(?:спрогнозир|прогнозир|по прогнозу|ожидается,? что|прошу вас|предложи\p{L}* (?:создать|ввести)|планиру\p{L}* (?:создать|запустить))/iu.test(quote)) return false;
  if (/(?:парламентарий|депутат|чиновник).{0,50}(?:прив[её]л|привела) статистик/iu.test(quote)) return false;
  return /\d[\d,.]*(?:\s*%|\s+(?:(?:тыс\.|млн\.|млрд\.)\s+)?(?:рубл|руб\.|раз(?!\p{L})|отклик|ваканси|предложени|стажировок|заявок|резюме))/iu.test(quote);
}

export function showsMarketChange(source: Source) {
  return isRussianMarketEvidence(source) &&
    /год к году|за год|годом ранее|прошл\p{L}* год\p{L}*|по сравнению|\d\s*год\p{L}*.+\d\s*год\p{L}*/iu.test(source.evidenceQuote ?? "");
}
