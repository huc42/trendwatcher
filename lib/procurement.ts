import { exactQuote } from "./evidence";
import { hasRussianGeography } from "./russia-market";
import type { ResearchInput, Source } from "./types";

/** Apply the procurement workflow when the user explicitly asks for purchasing evidence. */
export function asksForProcurement(input: ResearchInput) {
  return /закуп(?:к|ок|оч)|тендер|госконтракт|реальн\p{L}* контракт|реальн\p{L}* покупки|заключ[её]нн\p{L}* договор/iu.test(input.question);
}

export function procurementQuery(query: string) {
  return /закупк|тендер|(?:^|\s)контракт\p{L}*|(?:^|\s)договор\p{L}*|zakupki/iu.test(query);
}

/** Show a concrete purchasing lead without treating it as proof of payment or trend evidence. */
export function procurementExcerpt(source: Source) {
  if (!source.excerpt || !source.url || source.verification !== "verified") return;
  if (source.marketRelevance === "international" ||
      (source.marketRelevance !== "russia" && !hasRussianGeography(source.title))) return;
  const title = source.title;
  if (!/(?:закупк|тендер|контракт|договор)/iu.test(title) ||
      !/(?:поставк|приобретен|предмет закупк|выполнен\p{L}* работ|оказан\p{L}* услуг)/iu.test(title)) return;
  if (/^(?:все |реестр |список |как )|(?:топ|где найти)\s+тендер|^тендеры (?:в |по |[\p{L}]+\s*\|)/iu.test(title)) return;

  // Require the subject or amount of this listing. Skip contact details, lot
  // identifiers alone, collateral amounts and generic categories.
  const subject = source.excerpt.match(/(?:предмет контракта|описание тендера|предмет закупки)\s*:\s*([^|…[]{16,220}?)(?=\s*(?:\||\[?\.{3}|…|$))/iu)?.[0];
  const amount = source.evidenceQuote;
  if (subject) return exactQuote(subject, source.excerpt);
  if (amount && /(?:цена контракта|сумма контракта|начальн\p{L}* цен)\s*:\s*\d/iu.test(amount)) {
    return exactQuote(amount, source.excerpt);
  }
}

/** Context about the supplier's cost or aggregate output cannot establish purchasing demand. */
export function isProcurementContext(source: Source) {
  if (procurementExcerpt(source)) return false;
  return /минимально подтверждаемая смета|(?:открыт|оборудован)\p{L}* (?:мини-)?цех|индекс промышленного производства|объ[её]м промышленного производства|доля импорта/iu
    .test((source.title + " " + (source.evidenceQuote ?? "")));
}
