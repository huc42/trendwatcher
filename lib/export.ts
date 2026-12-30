import { EVIDENCE_TYPE_LABELS, PRIORITY_META, SCORE_LABELS, SCORE_WEIGHTS, fmtDate, priorityOf, trendEvidence, trendObservations, trendScore, EVIDENCE_META } from "./analytics";
import { demandLeads, effectQualifiers, evidenceSummary, followUpDescription, publicSourceUrl, sourceDateLabel, SOURCE_MARKET_LABEL } from "./report";
import { asksForProcurement, procurementExcerpt } from "./procurement";
import { FINDING_LABELS, type CampaignConcept, type Research, type ScoreKey, type Trend } from "./types";

// Search content and model text are untrusted in downloaded Markdown too.
function plain(s: string) {
  return s.replace(/[\r\n]+/g, " ").trim().replace(/[\\`*_{}\[\]<>|]/g, "\\$&");
}

function bullets(entries: [string, string | undefined][]) {
  return entries.flatMap(([label, text]) => text?.trim() ? [`- **${label}** · ${plain(text)}`] : []);
}

function references(r: Research, ids: string[]) {
  return [...new Set(ids)].map((id) => {
    const url = publicSourceUrl(r.sources.find((s) => s.id === id)?.url ?? null);
    return url ? `[${plain(id)}](<${url}>)` : plain(id);
  }).join(" ");
}

export function campaignBrief(r: Research, t: Trend, c: CampaignConcept): string {
  return [
    `# Рекламный бриф · ${plain(c.name)}`,
    ...bullets([["Бренд", r.input.brand], ["Рынок", r.input.market], ["География", r.input.geography], ["Тренд", t.name]]),
    r.mode === "demo" ? "\n> ДЕМО · Концепция построена на синтетических данных.\n" : "",
    "## Утверждения со ссылками на источники",
    ...c.evidenceLinks.map((l) => `- ${plain(l.claim)} — ${references(r, l.sourceIds)}`),
    "\n## Творческая гипотеза AI",
    ...bullets([["Инсайт", c.insight], ["Проблема", c.tension], ["Концепция", c.bigIdea], ["Сообщение", c.keyMessage],
      ["Слоган", c.slogan], ["Аудитория", c.audience], ["Тон", c.toneOfVoice],
      ["Каналы", c.channels.map((x) => `${x.channel} — ${x.role}`).join(", ")]]),
    "\n### Креативы",
    ...c.creatives.map((x, i) => `${i + 1}. **${plain(x.format)}** · ${plain(x.title)} — ${plain(x.description)}`),
    `\n### Пост для соцсетей\n${plain(c.socialPost)}`,
    `\n### Концепция ролика\n${plain(c.videoConcept)}`,
    `\n### A/B-тест\n${plain(c.abTest)}`,
    `\n### KPI\n${c.kpis.map((k) => `- ${plain(k)}`).join("\n")}`,
  ].join("\n");
}

export function researchToMarkdown(r: Research): string {
  const { claims, quoted, angles, label } = evidenceSummary(r);
  const effectReview = r.evidence?.effectReview;
  const scoped = r.sources.some((s) => s.marketRelevance);
  const purchaseLeads = asksForProcurement(r.input) ? r.sources.filter(procurementExcerpt).slice(0, 4) : [];
  const leads = demandLeads(r);
  const lines: string[] = [
    `# ${plain(r.title)}`,
    r.mode === "demo" ? "> **ДЕМОНСТРАЦИОННОЕ ИССЛЕДОВАНИЕ.** Все публикации синтетические.\n" : "",
    r.reviewedExample ? `> Сохранённый пример. Живой прогон ${plain(r.reviewedExample.runId)}. Дата сверки источников и выводов · ${fmtDate(r.reviewedExample.reviewedAt)}\n` : "",
    ...bullets([["Бренд", r.input.brand], ["Рынок", r.input.market], ["География", r.input.geography],
      ["Период", `${r.input.periodDays} дней`], ["Вопрос", r.input.question], ["Целевое действие команды", r.input.targetAction], ["Дата", fmtDate(r.createdAt)], ["Модель", r.model ?? ""]]),
    `\n## Краткий вывод\n${plain(r.executiveSummary)}`,
    ...(r.stats.followUp ? ["\n## Дополнительный поиск", ...followUpDescription(r.stats.followUp)] : []),
    ...(leads.length ? [
      "\n## Сигналы для проверки",
      "Сверьте категорию, канал продаж и единицу измерения по публикации.",
      ...leads.map(({ source, qualifiers }) =>
        `- ${qualifiers.length ? `**${plain(qualifiers.join(" · "))}.** ` : ""}${plain(source.evidenceQuote!)} ${references(r, [source.id])}`),
    ] : []),
    ...(purchaseLeads.length ? [
      "\n## Найденные закупки",
      "Сверьте товар, цену и статус договора в карточке. Объявление о закупке не подтверждает поставку.",
      ...purchaseLeads.flatMap((source) => [
        `\n### ${plain(source.title)} ${references(r, [source.id])}`,
        `> ${plain(procurementExcerpt(source) ?? "")}`,
      ]),
    ] : []),
    ...(r.productTests?.length ? ["\n## Что проверить в продукте", ...r.productTests.flatMap((idea) => [
      `\n### ${plain(idea.solution)}`,
      ...idea.sourceIds.flatMap((id) => {
        const quote = r.sources.find((s) => s.id === id)?.evidenceQuote;
        return quote ? [`> ${plain(quote)} ${references(r, [id])}\n`] : [];
      }),
      ...bullets([["Гипотеза", idea.hypothesis], ["Проверка", idea.quickTest], ["Метрика", idea.successMetric], ["Контроль риска", idea.guardrail]]),
      `Опорные источники · ${references(r, idea.sourceIds)}`,
    ])] : []),
    ...(effectReview ? [
      "\n## Измерения эффекта",
      `Окно исследования · ${fmtDate(effectReview.from)} — ${fmtDate(effectReview.to)}`,
      ...(effectReview.measurements.length ? effectReview.measurements.map((item) =>
        `- **${plain(item.result)}** · ${plain(item.metric)} · ${plain(item.stage)} · ${plain(item.geography)}. ${effectQualifiers(item)}. Период наблюдения · ${plain(item.period ?? "не указан в цитате")}. ${references(r, [item.sourceId])}`)
        : ["В доступных фрагментах не найдено измерений с указанными операцией, регионом и числовым результатом."]),
    ] : []),
    ...(r.evidence ? [
      "\n## Выводы и доказательства",
      scoped ? `${label}. Публикации о России с цитатами · ${quoted}.` : `${label}. Публикации с цитатами · ${quoted} из ${r.sources.length}.`,
      ...(!r.reviewedExample ? [`Запросы с цитатами · ${angles} из ${r.searchQueries.filter((q) => q.scope !== "international").length}.`] : []),
      "Сверьте контекст, регион и период с публикацией. Цитаты получены из поисковых фрагментов.",
      ...claims.map((f) => `- **${FINDING_LABELS[f.kind]}** · ${plain(f.statement)} ${references(r, f.sourceIds)}`),
      ...r.evidence.contradictions.map((c) => `- **Возможное противоречие** · ${plain(c.issue)} ${references(r, c.sourceIds)}`),
    ] : []),
    `\n## Ограничения\n${r.limitations.map((l) => `- ${plain(l)}`).join("\n")}`,
  ];
  for (const t of [...r.trends].sort((a, b) => trendScore(b.scores) - trendScore(a.scores))) {
    const ev = trendEvidence(r, t);
    const score = trendScore(t.scores);
    lines.push(
      `\n---\n## ${plain(t.name)}`,
      `**Trend Score ${score}** — ${PRIORITY_META[priorityOf(score)].label} · ${EVIDENCE_META[ev.level].label}${ev.isWeakSignal ? " (требуется проверка)" : ""}`,
      `\n${plain(t.overview.description || t.shortDescription)}`,
      ...bullets([["Что меняется", t.overview.whatChanges], ["Почему сейчас", t.overview.whyNow], ["Значение для бизнеса", t.overview.whyForBrand],
        ["Ограничения", t.overview.limitations.join(" · ")], ["Возможность", t.opportunity]]),
      "\n### Скоринг",
      ...(Object.keys(SCORE_WEIGHTS) as ScoreKey[]).map((k) => `- ${SCORE_LABELS[k]} (${SCORE_WEIGHTS[k] * 100}%) · ${t.scores[k].value} — ${plain(t.scores[k].rationale)}`),
      `\n### Доказательная база\nПубликаций ${ev.publications} · независимых наблюдений ${ev.independent} · перепечаток ${ev.reprints}`,
    );
    trendObservations(r, t).forEach((o, i) => {
      lines.push(`\n**Наблюдение ${i + 1}** · ${plain(o.title)} (${plain(o.kind)}, независимость ${o.independence === "confirmed" ? "предполагается" : "не подтверждена"})`,
        `- Основная публикация · ${references(r, [o.primarySourceId ?? o.sourceIds[0]])}`);
      const other = o.sourceIds.filter((id) => id !== (o.primarySourceId ?? o.sourceIds[0]));
      if (other.length) lines.push(`- Другие публикации · ${references(r, other)}`);
    });
    if (t.productOpportunity) {
      const p = t.productOpportunity;
      lines.push("\n### Продуктовая гипотеза", ...bullets([["Инсайт", p.insight], ["Проблема", p.problem], ["Решение", p.solution],
        ["Аудитория", p.audience], ["Гипотеза", p.hypothesis], ["Быстрый тест", p.quickTest],
        ["Метрика успеха", p.successMetric], ["Риски", p.risks.join(" · ")]]));
    }
    t.campaigns.forEach((c) => lines.push("\n" + campaignBrief(r, t, c).replace(/^(#{1,3}) /gm, "##$1 ")));
  }
  lines.push("\n## Поисковые запросы", ...r.searchQueries.map((q) => `- ${q.scope === "international" ? "Международный контекст · " : ""}${plain(q.angle)} · ${plain(q.query)}`));
  if (r.sources.length) lines.push("\n## Все публикации");
  for (const s of r.sources) {
    lines.push(`\n### ${references(r, [s.id])} · ${plain(s.title)}`,
      [s.sourceName, sourceDateLabel(s), s.geography || "регион не указан", EVIDENCE_TYPE_LABELS[s.evidenceType],
        ...(s.marketRelevance ? [SOURCE_MARKET_LABEL[s.marketRelevance]] : [])].map(plain).join(" · "));
    if (s.evidenceQuote) lines.push(`\n> ${plain(s.evidenceQuote)}`);
    else if (r.evidence) lines.push("\nБез подтверждающей цитаты.");
    if (s.sampleExcerpt) lines.push(`\nГеография выборки по той же публикации\n\n> ${plain(s.sampleExcerpt)}`);
  }
  return lines.join("\n");
}

export function download(filename: string, content: string, type = "text/markdown;charset=utf-8") {
  const blob = new Blob([content], { type });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
