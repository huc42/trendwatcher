"use client";
import { researchTopic } from "@/lib/types";
import { researchHref } from "@/lib/routes";
import Link from "next/link";
import { ArrowRight, Plus } from "lucide-react";
import { Card, LinkButton, PriorityBadge } from "@/components/ui";
import { useResearches } from "@/lib/store";
import { fmtDate, researchKpis, trendScore } from "@/lib/analytics";

export default function Overview() {
  const { ready, list } = useResearches();
  const latest = list[0];
  return (
    <div>
      <section className="mb-12 max-w-3xl pt-4 sm:pt-8">
        <div>
          <h1 className="font-serif text-3xl font-semibold text-balance sm:text-4xl">Ищите точки роста на российском рынке</h1>
          <p className="mt-4 max-w-xl text-md text-ink-3">Задайте продуктовый вопрос. Trendwatcher соберёт данные о России, покажет источники выводов и предложит, как проверить гипотезы.</p>
          <div className="mt-7 grid gap-2 sm:flex sm:flex-wrap sm:gap-3">
            <LinkButton href="/new" variant="primary" size="lg"><Plus className="h-4 w-4" aria-hidden /> Новое исследование</LinkButton>
            <LinkButton href="/new?case=challenge" size="lg">Заполнить на примере Challenge</LinkButton>
          </div>
        </div>
      </section>

      {ready && latest && (
        <section className="animate-fade-up [animation-delay:200ms]">
          <div className="mb-3 flex items-end justify-between">
            <h2 className="font-serif text-xl font-semibold">Последнее исследование</h2>
            <Link href="/history" className="inline-flex min-h-7 items-center rounded text-sm text-ink-3 hover:text-ink">Вся история →</Link>
          </div>
          <Link href={researchHref(latest.id)} className="group block rounded-xl">
            <Card interactive className="p-5">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2">
                    {latest.mode === "demo" && <span className="rounded bg-amber px-1.5 py-0.5 text-micro font-bold uppercase text-white">Демо</span>}
                    <span className="text-xs text-ink-4">{fmtDate(latest.createdAt)}</span>
                  </div>
                  <div className="mt-1 font-serif text-xl font-semibold">{latest.title}</div>
                  <div className="mt-1 text-sm text-ink-3">{[researchTopic(latest.input), latest.input.geography].filter(Boolean).join(" · ")}</div>
                </div>
                <div className="flex gap-6 text-center tabular">
                  {(() => { const k = researchKpis(latest); return [["Трендов", k.trends], ["Публикаций", k.publications], ["Независимых", k.independent]].map(([l, v]) => <div key={l as string}><div className="font-serif text-2xl font-semibold">{v}</div><div className="text-micro text-ink-4">{l}</div></div>); })()}
                </div>
              </div>
              <div className="mt-4 flex flex-wrap gap-2 border-t border-line pt-4">
                {[...latest.trends].sort((a, b) => trendScore(b.scores) - trendScore(a.scores)).slice(0, 3).map((t) => (
                  <span key={t.id} className="flex items-center gap-2 rounded-lg bg-paper px-3 py-1.5 text-sm"><b className="tabular-nums">{trendScore(t.scores)}</b>{t.name}<PriorityBadge score={trendScore(t.scores)} /></span>
                ))}
                <span className="ml-auto flex items-center gap-1 text-sm text-accent">Открыть дашборд <ArrowRight className="h-3.5 w-3.5" /></span>
              </div>
            </Card>
          </Link>
        </section>
      )}
    </div>
  );
}
