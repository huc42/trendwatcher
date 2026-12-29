import type { Source } from "./types";

export const RUSSIA = "Россия";

const russianPlace = /(?<![\p{L}\p{N}])(?:росси(?:я|и|ю|ей|ею)|российск\p{L}*|рф|москв(?:а|ы|у|е|ой)|новосибирск\p{L}*|санкт[-‑ ]петербург\p{L}*|russia(?:n)?)(?![\p{L}\p{N}])/iu;
const mixedMarket = /(?:\bglobal\b|\bworldwide\b|и\s+мир\p{L}*|странах\s+снг|и\s+снг|и\s+за\s+рубежом|международн\p{L}*\s+(?:выборк|исследован)|(?<![\p{L}\p{N}])(?:кита[йяюе]|сша|ес|индии|япони[яию]|коре[яию]|франци[яию]|великобритани[яию]|европ[аеуы]|china|india|japan|korea|france|europe)(?![\p{L}\p{N}]))/iu;

const district = /(?:северо-кавказск|приволжск|дальневосточн|уральск|сибирск|северо-западн|центральн|южн)\p{L}* федеральн\p{L}* округ/iu;

export function hasRussianGeography(text: string) {
  // A country inside an organisation name does not locate the sample.
  const unquoted = text.replace(/«[^»]{1,140}»/gu, "");
  return (russianPlace.test(unquoted) || district.test(unquoted)) && !mixedMarket.test(text);
}

export function hasStudySample(text: string) {
  return /(?:провели|провел[аи]?|проведён).{0,80}(?:исследован|опрос)/iu.test(text) &&
    /(?:охвативш|респондент|выборк)/iu.test(text);
}

export function needsSampleGeography(text: string) {
  return hasStudySample(text) && /\d\s*%/u.test(text) && !hasRussianGeography(text) && !mixedMarket.test(text);
}

export function withRussianSearchFocus(query: string) {
  if ((query.match(/\p{Script=Cyrillic}/gu)?.length ?? 0) < 6) return null;
  return russianPlace.test(query) ? query : `Россия ${query}`;
}

export function normalizeMarketName(value?: string | null) {
  const name = value?.trim();
  return name && /^(?:россия|рф|российская федерация|russia|russian federation|ru)$/iu.test(name) ? RUSSIA : name;
}

export function sourceMarketRelevance(source: Source): NonNullable<Source["marketRelevance"]> {
  const geography = normalizeMarketName(source.geography);
  if (!source.evidenceQuote || !geography || /невыясн|неизвест|не\s+(?:указ|установ)/iu.test(geography)) return "unconfirmed";
  if (geography !== RUSSIA) return russianPlace.test(geography) ? "unconfirmed" : "international";
  const quote = source.evidenceQuote;
  if (mixedMarket.test(quote)) return "unconfirmed";
  if (hasRussianGeography(quote) || hasRussianGeography(source.title)) return "russia";
  // An extracted result can be bound to the study introduction from the same
  // page when the introduction identifies the Russian study and its sample.
  const excerpt = source.excerpt ?? "";
  if (source.addedPageExcerpt && ["primary_research", "report", "company_announcement"].includes(source.evidenceType) &&
      hasStudySample(excerpt) && hasRussianGeography(excerpt + " … " + (source.sampleExcerpt ?? ""))) return "russia";
  return "unconfirmed";
}

export function isRussianMarketEvidence(source: Source) {
  const quote = source.evidenceQuote ?? "";
  if (source.marketRelevance !== "russia" || source.evidenceType === "expert_opinion") return false;
  // Forecast pages and product rankings can inform supplier discovery,
  // but their headlines do not establish independently measured demand.
  if (/прогноз\p{L}* цен|\d+\s+лучши[хй] (?:бренд|товар|средств|поставщик)/iu.test(source.title)) return false;
  if (/краткий пересказ от .{0,35} ии|сгенерирован\p{L}* (?:нейросетью|искусственным интеллектом)/iu.test(quote)) return false;
  // An unattributed market size without a segment cannot ground a product decision.
  if (/^(?:в данный момент |сейчас |сегодня )?(?:объ[её]м рынка|рынок) (?:составляет|составил|оценивается в) \d/iu.test(quote)) return false;
  if (/(?:спрогнозир|прогнозир|по прогнозу|ожидается,? что|прошу вас|предложи\p{L}* (?:создать|ввести)|планиру\p{L}* (?:создать|запустить))/iu.test(quote)) return false;
  if (/(?:парламентарий|депутат|чиновник).{0,50}(?:прив[её]л|привела) статистик/iu.test(quote)) return false;
  if (/(?:начальн\p{L}* цен|максимальн\p{L}* цен|обеспечени\p{L}* (?:заявк|контракт)|объяви\p{L}* (?:тендер|закупк))/iu.test(quote) &&
      !/(?:контракт исполнен|товар поставлен|победитель выбран|фактически закуп)/iu.test(quote)) return false;
  const delivered = /(?<![\p{L}\p{N}])(?:поставил[аи]?|поставлен[оы]?|закупил[аи]?|закуплен[оы]?|приобрел[аи]?|приобретен[оы]?)\s+(?:около\s+)?\d[\d ,.]*\s*(?:л(?![\p{L}\p{N}])|литр|кг(?![\p{L}\p{N}])|тонн|канистр|упаковок)/iu;
  const measuredSalesVolume = /продан[оы]?|(?:объ[её]м|объ[её]мы) продаж|продажи|отгрузки|потреблени/iu.test(quote) &&
    /\d[\d,.]*(?:\s+(?:тыс\.?|млн\.?|млрд\.?|тысяч\p{L}*))?\s+(?:тонн|литр|упаковок|штук|кг(?!\p{L}))/iu.test(quote);
  return delivered.test(quote) || measuredSalesVolume || /\d[\d,.]*(?:\s*%|\s+(?:(?:тыс\.|тысяч(?:и|а)?|млн\.?|млрд\.?)\s+)?(?:рубл|руб\.|раз(?!\p{L})|отклик|ваканси|предложени|стажировок|заявок|резюме))/iu.test(quote);
}

export function showsMarketChange(source: Source) {
  return isRussianMarketEvidence(source) &&
    /год к году|за год|годом ранее|прошл\p{L}* год\p{L}*|по сравнению|\d\s*год\p{L}*.+\d\s*год\p{L}*/iu.test(source.evidenceQuote ?? "");
}
