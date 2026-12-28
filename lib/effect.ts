import { z } from "zod";
import { EffectEvidenceSchema, type EffectEvidence, type ResearchEvidence, type Source } from "./types";

type EffectReview = NonNullable<ResearchEvidence["effectReview"]>;
type ResearchWindow = Pick<EffectReview, "from" | "to">;
const candidateSchema = EffectEvidenceSchema.omit({ scope: true });

export function asksAboutMeasuredEffect(question: string) {
  return /(?:где|как|оцен\p{L}*|измер\p{L}*|показа\p{L}*).{0,30}(?:эффект|результат|прирост)|измерим\p{L}*|окупаемост|(?:measur\w*|quantif\w*).{0,30}(?:impact|effect|outcome|gain)|(?:impact|effect|outcome|gain).{0,30}(?:measur\w*|quantif\w*)|\bROI\b/iu.test(question);
}

function boundedPeriod(text: string): [string, string] | undefined {
  const isoDates = text.match(/^(\d{4}-\d{2}-\d{2})(?:\s*(?:to|по|[–—/])\s*(\d{4}-\d{2}-\d{2}))?$/iu);
  if (isoDates) {
    const [, start, end = start] = isoDates;
    if (start <= end && [start, end].every((value) => z.iso.date().safeParse(value).success))
      return [start, end];
    return;
  }
  const year = text.match(/^\d{4}$/)?.[0];
  if (year) return [`${year}-01-01`, `${year}-12-31`];
  const chinese = text.match(/^(\d{4})年(?:(\d{1,2})月)?$/u);
  if (chinese) {
    const [, year, month] = chinese;
    if (!month) return [`${year}-01-01`, `${year}-12-31`];
    const numericMonth = Number(month);
    if (numericMonth < 1 || numericMonth > 12) return;
    const first = `${year}-${month.padStart(2, "0")}-01`;
    const last = new Date(Date.UTC(Number(year), numericMonth, 0)).toISOString().slice(0, 10);
    return [first, last];
  }
  const monthYear = text.match(/^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{4})$/i);
  if (!monthYear) return;
  const start = new Date(`1 ${monthYear[1]} ${monthYear[2]} 00:00:00 GMT`);
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)];
}

function scopeOf(period: string | null, window: ResearchWindow): EffectEvidence["scope"] {
  const bounds = period && boundedPeriod(period);
  if (!bounds) return "uncertain";
  if (bounds[1] < window.from) return "historical";
  return bounds[0] >= window.from && bounds[1] <= window.to ? "in_window" : "uncertain";
}

function literalInQuote(value: string, quote: string) {
  // Geography and numeric values must match complete terms in the same quote.
  // Han text has no whitespace word boundaries; an exact substring is the useful literal test.
  if (/\p{Script=Han}/u.test(value)) return quote.includes(value);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}.,])${escaped}(?![\\p{L}\\p{N}]|[.,]\\d)`, "iu").test(quote);
}

export function reviewEffects(raw: unknown, sources: Source[], window: ResearchWindow): EffectReview {
  const byId = new Map(sources.map((source) => [source.id, source]));
  const proposed = Array.isArray(raw) ? raw.slice(0, 12) : [];
  const measurements: EffectEvidence[] = [];
  for (const value of proposed) {
    const parsed = candidateSchema.safeParse(value);
    if (!parsed.success) continue;
    const item = parsed.data;
    const source = byId.get(item.sourceId);
    const quote = source?.evidenceQuote;
    if (!quote || !/\d/u.test(item.result)) continue;
    if (![item.stage, item.geography, item.metric, item.result].every((field) => literalInQuote(field, quote))) continue;
    const period = item.period && quote.includes(item.period) ? item.period : null;
    if (measurements.some((m) => m.sourceId === item.sourceId && m.metric === item.metric && m.result === item.result)) continue;
    const scope = scopeOf(period, window);
    const pageDate = source.publishedOnPage;
    const contradictsPage = pageDate && (pageDate < window.from || pageDate > window.to);
    measurements.push({ ...item, period, scope: scope === "in_window" && contradictsPage ? "uncertain" : scope });
  }
  const order = { in_window: 0, historical: 1, uncertain: 2 };
  return { ...window, measurements: measurements.sort((a, b) => order[a.scope] - order[b.scope]).slice(0, 6) };
}

export function measuredEffectSummary(review: EffectReview) {
  const current = review.measurements.filter((m) => m.scope === "in_window");
  if (!current.length) return "В доступных цитатах не найдено измерений эффекта с явно указанным периодом в выбранном окне.";
  const references = [...new Set(current.map((m) => m.sourceId))].join(", ");
  return `Найдено измерений с указанным периодом в выбранном окне: ${current.length} [${references}].`;
}
