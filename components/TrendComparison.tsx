"use client";
import { useState } from "react";
import Link from "next/link";
import { Columns2, ChevronDown } from "lucide-react";
import { fmtDate, trendEvidence, trendScore, trendSourceIds } from "@/lib/analytics";
import { trendHref } from "@/lib/routes";
import type { Research, Trend } from "@/lib/types";
import { EvidenceBadge, inputCls } from "./ui";

export function TrendComparison({ research }: { research: Research }) {
  const trends = [...research.trends].sort((a, b) => trendScore(b.scores) - trendScore(a.scores));
  const [picked, setPicked] = useState<[string, string]>(() => [trends[0]?.id, trends[1]?.id]);
  if (trends.length < 2) return null;
  const pair = picked.map((id, i) => trends.find((t) => t.id === id) ?? trends[i]);
  const metrics = pair.map((t) => trendEvidence(research, t));
  const first = new Set(trendSourceIds(research, pair[0]));
  const shared = trendSourceIds(research, pair[1]).filter((id) => first.has(id)).length;
  const row = (label: string, render: (t: Trend, index: number) => React.ReactNode) => (
    <div className="grid grid-cols-2 gap-2 border-t border-line py-3 sm:grid-cols-[145px_minmax(0,1fr)_minmax(0,1fr)] sm:gap-5">
      <div className="col-span-2 text-xs font-medium text-ink-3 sm:col-span-1">{label}</div>
      {pair.map((t, i) => <div key={t.id} className="min-w-0 text-sm text-ink-2 [overflow-wrap:anywhere]">{render(t, i)}</div>)}
    </div>
  );
  return (
    <details className="group mb-4 rounded-xl border border-line bg-surface px-4 sm:px-5">
      <summary className="flex cursor-pointer list-none items-center gap-2 py-4 font-medium">
        <Columns2 className="h-4 w-4 text-accent" aria-hidden />Сравнить два тренда
        <ChevronDown className="ml-auto h-4 w-4 group-open:rotate-180" aria-hidden />
      </summary>
      {row("Тренды", (t, i) => (
        <>
          <select className={inputCls} value={t.id} aria-label={i === 0 ? "Первый тренд" : "Второй тренд"} onChange={(e) => {
            const next: [string, string] = [...picked];
            if (next[1 - i] === e.target.value) next[1 - i] = t.id;
            next[i] = e.target.value;
            setPicked(next);
          }}>
            {trends.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
          <Link className="mt-2 block font-medium text-accent-ink hover:underline" href={trendHref(research.id, t.id)}>{t.name} →</Link>
        </>
      ))}
      {row("Trend Score", (t) => <b className="text-lg tabular">{trendScore(t.scores)} / 100</b>)}
      {row("Доказательства", (_, i) => <><EvidenceBadge level={metrics[i].level} /><p className="mt-1">Независимых наблюдений · {metrics[i].independent}</p><p>Публикаций · {metrics[i].publications}</p></>)}
      {row("Свежая публикация", (_, i) => fmtDate(metrics[i].newestDate))}
      {row("Возможность", (t) => t.opportunity || t.shortDescription)}
      {row("Проверка", (t) => t.productOpportunity?.quickTest || "Тест не сформирован")}
      {row("Метрика", (t) => t.productOpportunity?.successMetric || "Метрика не определена")}
      <p className="border-t border-line py-3 text-xs text-ink-3" aria-live="polite">Общих публикаций у двух трендов · {shared}. Повторная ссылка на одну публикацию не усиливает вывод.</p>
    </details>
  );
}
