"use client";
import { useState } from "react";
import { CalendarDays, ChevronDown, ExternalLink, Search } from "lucide-react";
import { Badge, Card, SectionTitle, Segmented, inputCls } from "./ui";
import { EVIDENCE_TYPE_LABELS, fmtDate } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { demandLeads, effectQualifiers, evidenceSummary, followUpDescription, publicSourceUrl, searchDateLabel, sourceMatches, SOURCE_MARKET_LABEL } from "@/lib/report";
import { FINDING_LABELS, type Research, type Source } from "@/lib/types";

export function SourcePassage({ source }: { source: Source }) {
  const { evidenceQuote: quote, excerpt } = source;
  const index = quote && excerpt ? excerpt.indexOf(quote) : -1;
  if (!quote && !excerpt) return null;
  return (
    <div className="mt-2 text-sm leading-relaxed text-ink-2 [overflow-wrap:anywhere]">
      {quote && <blockquote className="border-l-2 border-accent pl-3" dir="auto">{quote}</blockquote>}
      {excerpt && excerpt !== quote && (
        <details className="mt-1">
          <summary className="w-fit cursor-pointer py-1 text-xs font-medium text-accent-ink">
            {quote ? "Цитата в контексте" : "Фрагмент без цитаты"}
          </summary>
          <p className="mt-1 rounded-lg bg-paper p-3" dir="auto">
            {index >= 0 && quote ? <>{excerpt.slice(0, index)}<mark className="bg-amber-soft text-ink">{quote}</mark>{excerpt.slice(index + quote.length)}</> : excerpt}
          </p>
        </details>
      )}
      {source.sampleExcerpt && <details className="mt-1">
        <summary className="w-fit cursor-pointer py-1 text-xs font-medium text-accent-ink">География выборки</summary>
        <p className="mt-1 rounded-lg bg-paper p-3" dir="auto">{source.sampleExcerpt}</p>
      </details>}
    </div>
  );
}

function Publication({ source }: { source: Source }) {
  const href = publicSourceUrl(source.url);
  return (
    <article className="min-w-0 [overflow-wrap:anywhere]">
      <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
        <span className="font-mono font-medium text-accent-ink">{source.id}</span>
        <span>{href ? new URL(href).hostname.replace(/^www\./, "") : source.sourceName}</span>
        {(source.publishedAt || !source.publishedOnPage) && <span>· {searchDateLabel(source)}</span>}
        {source.addedPageExcerpt && <span>· добавлен текст страницы</span>}
        <span>· {source.geography || "регион не указан"}</span>
        <Badge className="bg-paper-2 text-ink-3">{EVIDENCE_TYPE_LABELS[source.evidenceType]}</Badge>
        {source.marketRelevance && <Badge className="bg-paper-2 text-ink-3">{SOURCE_MARKET_LABEL[source.marketRelevance]}</Badge>}
      </div>
      {href ? (
        <a href={href} target="_blank" rel="noopener noreferrer" className="rounded text-base font-medium underline decoration-line-2 underline-offset-4 hover:text-accent-ink">
          {source.title}<ExternalLink className="ml-1 inline h-3.5 w-3.5" aria-hidden />
        </a>
      ) : <span className="font-medium">{source.title}</span>}
      {source.publishedOnPage && (
        <div className="mt-2">
          <span className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg border border-accent/40 bg-accent-soft px-2.5 py-1 text-sm text-accent-ink">
            <CalendarDays className="h-4 w-4 shrink-0" aria-hidden />
            <span>Дата публикации на странице</span>
            <time className="font-semibold tabular" dateTime={source.publishedOnPage}>{fmtDate(source.publishedOnPage)}</time>
          </span>
        </div>
      )}
      <SourcePassage source={source} />
      {!source.excerpt && !source.evidenceQuote && <p className="mt-1 text-sm text-ink-3">Фрагмент недоступен.</p>}
    </article>
  );
}

export function ResearchEvidence({ research }: { research: Research }) {
  const { claims, quoted, angles, label } = evidenceSummary(research);
  const [view, setView] = useState<"claims" | "sources">(claims.length || !research.sources.length ? "claims" : "sources");
  const [query, setQuery] = useState("");
  const [onlyQuoted, setOnlyQuoted] = useState(false);
  if (!research.evidence) return null;
  const byId = new Map(research.sources.map((s) => [s.id, s]));
  const scoped = research.sources.some((s) => s.marketRelevance);
  const effectReview = research.evidence.effectReview;
  const leads = demandLeads(research);
  const filtered = research.sources.filter((s) => (!onlyQuoted || s.evidenceQuote) && sourceMatches(s, query));
  const panels = [
    ...claims.map((f) => ({ label: FINDING_LABELS[f.kind], text: f.statement, ids: f.sourceIds, caution: false })),
    ...research.evidence.contradictions.map((c) => ({ label: "Возможное противоречие", text: c.issue, ids: c.sourceIds, caution: true })),
  ];
  return (
    <section className="mb-10" aria-label="Выводы и доказательства">
      <SectionTitle id="evidence" title="Выводы и доказательства" action={
        <Segmented label="Содержание отчёта" size="sm" className="no-print" value={view} onChange={setView}
          options={[{ value: "claims", label: `Выводы · ${claims.length}` }, { value: "sources", label: `Источники · ${research.sources.length}` }]} />
      } />
      {research.stats.followUp && (
        <Card className="mb-4 space-y-2 p-4 sm:p-5">
          <h3 className="font-medium">Дополнительный поиск</h3>
          {followUpDescription(research.stats.followUp).map(line => <p key={line} className="text-sm text-ink-3">{line}</p>)}
        </Card>
      )}
      {leads.length > 0 && (
        <Card className="mb-4 space-y-3 p-4 sm:p-5">
          <h3 className="font-medium">Сигналы для проверки</h3>
          <p className="text-sm text-ink-3">Откройте публикацию и сверьте категорию, канал продаж и единицу измерения.</p>
          {leads.map(({ source, qualifiers }) => (
            <div key={source.id}>
              {qualifiers.length > 0 && <p className="mb-1 text-sm font-medium text-ink-3">{qualifiers.join(" · ")}</p>}
              <Publication source={source} />
            </div>
          ))}
        </Card>
      )}
      {effectReview && (
        <Card className="mb-4 space-y-3 p-4 sm:p-5">
          <h3 className="font-medium">Измерения эффекта</h3>
          <p className="text-sm text-ink-3">Окно исследования · {fmtDate(effectReview.from)} — {fmtDate(effectReview.to)}</p>
          {!effectReview.measurements.length && <p className="text-sm text-ink-2">В доступных фрагментах не найдено измерений с указанными операцией, регионом и числовым результатом.</p>}
          {effectReview.measurements.map((item, index) => {
            const source = byId.get(item.sourceId);
            return (
              <article key={index} className="space-y-1 break-inside-avoid border-t border-line pt-3">
                <p className="text-sm text-ink-3">{effectQualifiers(item)}</p>
                <p className="text-sm [overflow-wrap:anywhere]"><b>{item.result}</b> · {item.metric} · {item.stage} · {item.geography}</p>
                <p className="text-sm text-ink-2"><span className="font-medium">Период замера</span> · {item.period ?? "не указан в цитате"}</p>
                {source && <Publication source={source} />}
              </article>
            );
          })}
        </Card>
      )}
      <Card className="divide-y divide-line [overflow-wrap:anywhere]">
        <div className="flex flex-wrap items-start justify-between gap-2 p-4 sm:px-5">
          <div>
            <p className="font-medium">{label}</p>
            <p className="mt-1 text-sm text-ink-3">{scoped ? "Международный контекст доступен во вкладке «Источники»." : "Цитаты из поисковых фрагментов. Сверьте контекст, регион и период с публикацией."}</p>
          </div>
          <div className="text-sm text-ink-3 tabular">{scoped ? "Публикации о России с цитатами" : "Публикации с цитатами"} <b className="text-ink">{scoped ? quoted : `${quoted} из ${research.sources.length}`}</b>
            {!research.reviewedExample && <> · Запросы с цитатами <b className="text-ink">{angles} из {research.searchQueries.filter((q) => q.scope !== "international").length}</b></>}
          </div>
        </div>
        <div className={cn("divide-y divide-line print:block", view !== "claims" && "hidden")}>
          {panels.map((item, index) => (
            <details key={index} className="group px-4 sm:px-5" open={index === 0}>
              <summary className="flex cursor-pointer list-none items-start justify-between gap-4 py-4">
                <span>
                  <span className={cn("mb-1 block text-xs font-medium", item.caution ? "text-amber" : "text-accent-ink")}>
                    {item.label} · {item.ids.join(", ")}
                  </span>
                  <span className="text-md font-medium">{item.text}</span>
                </span>
                <ChevronDown className="mt-1 h-4 w-4 shrink-0 text-ink-3 group-open:rotate-180" aria-hidden />
              </summary>
              <div className="no-print mb-4 space-y-4 rounded-lg bg-paper/70 p-3 sm:p-4">
                {item.ids.map((id) => {
                  const source = byId.get(id);
                  return source ? <Publication key={id} source={source} /> : <p key={id}>Источник {id} недоступен.</p>;
                })}
              </div>
            </details>
          ))}
          {!panels.length && <p className="p-5 text-sm text-ink-3">Для ответа не хватило подтверждений. Уточните вопрос или расширьте период поиска.</p>}
        </div>
        <div className={cn("no-print divide-y divide-line", view !== "sources" && "hidden")}>
          <div className="flex flex-wrap items-center gap-3 p-4 sm:px-5">
            <label className="relative min-w-0 flex-1 basis-56">
              <Search className="absolute left-3 top-3 h-4 w-4 text-ink-3" aria-hidden />
              <input aria-label="Поиск по источникам" type="search" className={cn(inputCls,"pl-9")} placeholder="Сайт, цитата, номер или тема" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={onlyQuoted} onChange={(e) => setOnlyQuoted(e.target.checked)} />Только с цитатой</label>
            <span className="text-xs text-ink-3" role="status">Найдено {filtered.length}</span>
          </div>
          {filtered.map((s) => <div key={s.id} className="p-4 sm:px-5"><Publication source={s} /></div>)}
          {!filtered.length && <p className="p-5 text-sm text-ink-3">{research.sources.length ? "Нет совпадений. Измените запрос или снимите фильтр." : "Подходящих публикаций нет."}</p>}
        </div>
        <div className="hidden print:block">
          {research.sources.map((s) => <div key={s.id} className="break-inside-avoid p-3"><Publication source={s} /></div>)}
        </div>
      </Card>
    </section>
  );
}
