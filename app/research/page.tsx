"use client";
import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { AlertCircle, Copy, FileText, Flame, Layers, SearchX, TrendingUp } from "lucide-react";
import { Card, EmptyState, LinkButton, PageSkeleton, SectionTitle } from "@/components/ui";
import { ResearchHeader } from "@/components/ResearchHeader";
import { TrendRadar } from "@/components/TrendRadar";
import { TrendExplorer } from "@/components/TrendExplorer";
import { researchKpis, trendScore, trendSourceIds } from "@/lib/analytics";
import { cn } from "@/lib/cn";
import { useResearch } from "@/lib/store";
import { ResearchEvidence } from "@/components/ResearchEvidence";
import { reviseHref } from "@/lib/routes";
import { asksForProcurement, procurementExcerpt } from "@/lib/procurement";
import { publicSourceUrl } from "@/lib/report";
import { findResearchExample } from "@/lib/research-example";

function Dashboard() {
  const id = useSearchParams().get("id") ?? "";
  const { ready, research: stored } = useResearch(id);
  const example = findResearchExample(id);
  const research = example ?? stored;
  if (!ready && !example) return <PageSkeleton />;
  if (!research)
    return <EmptyState icon={<SearchX className="h-5 w-5" />} title="Исследование не найдено" text="Возможно, оно было удалено или сохранено в другом браузере. Исследования хранятся локально в вашем браузере." action={<LinkButton href="/new" variant="primary">Новое исследование</LinkButton>} />;

  const k = researchKpis(research);
  const russianResearch = research.searchQueries.some((q) => q.scope === "russia");
  const productTests = research.productTests ?? [];
  const purchaseLeads = asksForProcurement(research.input) ? research.sources.filter(procurementExcerpt).slice(0, 4) : [];
  const kpis = [
    { label: "Тренды", value: k.trends, icon: TrendingUp, hint: "Кандидаты для дальнейшей проверки" },
    { label: "Публикации", value: k.publications, icon: FileText, hint: `Уникальные после удаления дублей URL; в трендах — ${k.publicationsInTrends}` },
    { label: "Независимые наблюдения", value: k.independent, icon: Layers, hint: "Каждое учитывается один раз, даже если подтверждает несколько трендов" },
    { label: "Исключено перепечаток", value: k.reprintsExcluded, icon: Copy, hint: `Публикации об уже учтённом событии и дубли URL (${research.stats.duplicateUrls})` },
    { label: "Высокий приоритет", value: k.highPriority, icon: Flame, hint: "Trend Score ≥ 80" },
  ];

  return (
    <div className="[overflow-wrap:anywhere]">
      <ResearchHeader research={research} />

      {!russianResearch && <section aria-label="Ключевые показатели" className="mb-12">
        <Card className="stagger grid grid-cols-2 overflow-hidden md:grid-cols-5">
          {kpis.map(({ label, value, icon: Icon, hint }, i) => (
            <div
              key={label}
              title={hint}
              className={cn(
                "border-line p-4 sm:p-5",
                i > 0 && "md:border-l",
                i < 4 && "border-b md:border-b-0",
                i % 2 === 1 && "border-l md:border-l",
                i === 4 && "col-span-2 md:col-span-1",
              )}
            >
              <div className="flex items-center gap-1.5 text-xs text-ink-3"><Icon className="h-3.5 w-3.5 text-ink-4" aria-hidden />{label}</div>
              <div className="mt-1.5 font-serif text-3xl font-semibold tabular">{value}</div>
              <p className="mt-1 hidden text-micro text-ink-4 md:block">{hint}</p>
            </div>
          ))}
        </Card>
        <p className="mt-2 text-xs text-ink-4 md:hidden">Пять публикаций об одном исследовании — одно независимое наблюдение; перепечатки не усиливают тренд.</p>
      </section>}

      {purchaseLeads.length > 0 && (
        <section className="mb-10" aria-label="Найденные закупки">
          <SectionTitle title="Найденные закупки" />
          <p className="mb-3 text-sm text-ink-3">Откройте карточку, чтобы сверить товар, цену и статус договора. Само объявление о закупке не подтверждает поставку.</p>
          <div className="grid gap-3">
            {purchaseLeads.map((source) => {
              const url = publicSourceUrl(source.url);
              if (!url) return null;
              return (
                <Card key={source.id} className="p-5">
                  <a href={url} target="_blank" rel="noopener noreferrer" className="font-medium text-accent-ink underline underline-offset-2">{source.title}</a>
                  <blockquote className="mt-2 text-sm text-ink-3">{procurementExcerpt(source)}</blockquote>
                </Card>
              );
            })}
          </div>
        </section>
      )}

      {productTests.length > 0 && (
        <section className="mb-10" aria-label="Что проверить в продукте">
          <SectionTitle title="Что проверить в продукте" />
          <div className="grid gap-3">
            {productTests.map((idea, i) => (
              <Card key={i} className="p-5">
                <h3 className="font-medium">{idea.solution}</h3>
                <p className="mt-1 text-sm text-ink-3">Гипотеза · {idea.hypothesis}</p>
                {idea.sourceIds.map((id) => {
                  const source = research.sources.find((s) => s.id === id);
                  const url = publicSourceUrl(source?.url ?? null);
                  return source?.evidenceQuote && url ? (
                    <blockquote key={id} className="mt-4 border-l-2 border-line pl-3 text-sm text-ink-3">
                      {source.evidenceQuote}{" "}
                      <a href={url} target="_blank" rel="noopener noreferrer" className="text-accent-ink underline underline-offset-2">
                        {new URL(url).hostname} · {id}
                      </a>
                    </blockquote>
                  ) : null;
                })}
                <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
                  <div><dt className="font-medium">Проверка</dt><dd className="mt-1 text-ink-3">{idea.quickTest}</dd></div>
                  <div><dt className="font-medium">Метрика</dt><dd className="mt-1 text-ink-3">{idea.successMetric}</dd></div>
                </dl>
                {idea.guardrail && <p className="mt-3 text-sm text-ink-3">{idea.guardrail}</p>}
                <a className="mt-3 inline-block text-sm text-accent-ink underline underline-offset-2" href="#evidence">
                  Доказательства · {idea.sourceIds.join(", ")}
                </a>
              </Card>
            ))}
          </div>
        </section>
      )}

      <ResearchEvidence key={research.id} research={research} />

      {research.trends.length === 0 ? (
        <EmptyState icon={<AlertCircle className="h-5 w-5" />} title="Тренды не сформированы" text={russianResearch ? "Для вывода о динамике нужны сравнение во времени и минимум два независимых наблюдения. Можно уточнить вопрос или период." : "Найденных публикаций оказалось недостаточно для выделения трендов. Попробуйте расширить период или географию."} action={<LinkButton href={reviseHref(research.id)} variant="primary">Изменить запрос</LinkButton>} />
      ) : (
        <>
          {!russianResearch && <section className="no-print mb-12 animate-fade-up [animation-delay:120ms]">
            <SectionTitle eyebrow="Interactive Trend Radar" title="Карта трендов" />
            <TrendRadar research={research} />
          </section>}

          <section className="mb-12">
            <SectionTitle id="explorer" eyebrow="Trend Explorer" title="Каталог трендов" />
            <div className="no-print"><TrendExplorer research={research} /></div>
            <div className="hidden print:block">
              {research.trends.map((t) => (
                <article key={t.id} className="mb-4 break-inside-avoid space-y-2 border-t border-line pt-3">
                  <h3 className="font-semibold">{t.name} · Trend Score {trendScore(t.scores)} / 100</h3>
                  <p>{t.overview.description || t.shortDescription}</p>
                  <p>Публикации · {trendSourceIds(research, t).join(", ")}</p>
                  {t.productOpportunity && <>
                    <p>Гипотеза · {t.productOpportunity.hypothesis}</p>
                    <p>Проверка · {t.productOpportunity.quickTest}</p>
                    <p>Метрика · {t.productOpportunity.successMetric}</p>
                  </>}
                </article>
              ))}
            </div>
          </section>
        </>
      )}
      {!research.evidence && !research.trends.length && research.sources.length > 0 && (
        <Card className="p-5">
          <h3 className="mb-3 text-base font-medium">Собранные публикации</h3>
          <ul className="space-y-2 text-sm text-ink-2">
            {research.sources.map((s) => (
              <li key={s.id}>
                {publicSourceUrl(s.url) ? (
                  <a className="underline" href={publicSourceUrl(s.url)!} target="_blank" rel="noreferrer">{s.title}</a>
                ) : s.title}
                <span className="ml-2 text-ink-4">{s.sourceName} · {s.publishedAt ?? "дата не указана"}</span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <section>
        <SectionTitle eyebrow="Методология" title="Поисковая стратегия и ограничения" />
        <div className="grid gap-4 md:grid-cols-2">
          <Card className="p-5">
            <h3 className="mb-3 text-base font-medium">Поисковые запросы</h3>
            <ul className="space-y-2.5">
              {research.searchQueries.map((q) => (
                <li key={q.query} className="text-sm">
                  <div className="text-xs text-ink-4">{q.angle}</div>
                  <code className="break-words font-mono text-xs text-ink-2">{q.query}</code>
                </li>
              ))}
            </ul>
            <div className="mt-4 border-t border-line pt-3 text-xs text-ink-4">
              Результатов поиска: {research.stats.rawResults} · дублей URL: {research.stats.duplicateUrls} · отброшено по критериям отбора: {research.stats.unverifiedDropped}
            </div>
          </Card>
          <Card className="p-5">
            <h3 className="mb-3 text-base font-medium">Ограничения исследования</h3>
            <ul className="list-disc space-y-1.5 pl-4 text-sm text-ink-2 marker:text-ink-4">
              {research.limitations.map((l) => <li key={l}>{l}</li>)}
            </ul>
          </Card>
        </div>
      </section>
    </div>
  );
}

export default function DashboardPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <Dashboard />
    </Suspense>
  );
}
