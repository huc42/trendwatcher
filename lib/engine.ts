import "server-only";
import { z } from "zod";
import { dedupeSources, normalizeUrl, trendSourceIds } from "./analytics";
import { callJson, EngineError, LLM_MODEL, providerName, type ModelUsage } from "./llm";
import { configuredSearchProviders, searchWithFallback, type SearchAttempt, type SearchProvider } from "./search";
import { quoteCandidates, UNTRUSTED_EVIDENCE } from "./evidence";
import { asksAboutMeasuredEffect, measuredEffectSummary, reviewEffects } from "./effect";
import { expandEffectSources } from "./effect-extraction";
import { applyEnrichment, hitsToSources, sanitizeAnalysis, sanitizeCampaign, sanitizeCreative } from "./sanitize";
import { RUSSIA, isRussianMarketEvidence, showsMarketChange, sourceMarketRelevance, withRussianSearchFocus } from "./russia-market";
import { asksForProcurement, isProcurementContext, procurementExcerpt, procurementQuery } from "./procurement";
import { corroboratedDemandTrend, demandComparison, demandExcerptPriority, evidenceCoverage, isDatedDemandComparison, sourceDemandQuery } from "./demand-evidence";
import { asksForCrossIndustrySearch, asksForProductionOpportunities, isProductionContext, marketMovementQuery, productionAnalysisGuidance, productionSearchGuidance } from "./product-discovery";
import { productTestsFrom, testFormat, testTask } from "./product-test";
import type { CampaignConcept, Research, ResearchEvent, ResearchInput, Source, Trend } from "./types";

type ResearchOptions = {
  providers?: readonly SearchProvider[];
  queries?: Research["searchQueries"];
  asOf?: string;
  maxResults?: number;
  searchRetries?: number;
  followUp?: boolean;
  researchOnly?: boolean;
  russianMarket?: boolean;
  onSearch?: (attempt: SearchAttempt) => void;
  onUsage?: (usage: ModelUsage) => void;
};

type ModelContext = { signal?: AbortSignal; onUsage?: ResearchOptions["onUsage"] };

const day = (date: Date) => date.toISOString().slice(0, 10);
const startDate = (end: string, days: number) => day(new Date(Date.parse(end) - days * 864e5));

function brief(input: ResearchInput, asOf = day(new Date()), forSearchPlan = false) {
  return [
    input.market ? `Рынок/категория: ${input.market}` : "Определи предмет исследования из вопроса.",
    input.brand ? `Бренд: ${input.brand}` : null,
    input.brandDescription ? `Позиционирование бренда: ${input.brandDescription}` : null,
    input.geography ? `География: ${input.geography}` : "Используй географию из вопроса. Если её нет, не ограничивай поиск одной страной и указывай регион каждого наблюдения.",
    forSearchPlan ? `Период публикаций фильтруется поисковым API отдельно. Ориентир для запроса: ${asOf.slice(0, 4)} год.` : `Период: последние ${input.periodDays} дней (с ${startDate(asOf, input.periodDays)} по ${asOf})`,
    input.audience ? `Целевая аудитория: ${input.audience}` : null,
    `Исследовательский вопрос: ${input.question}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/* ---------- Stage 1: search strategy ---------- */
function queryKey(query: string) {
  const normalized = query.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
  // Preserve order in filters, quoted phrases, and queries that express direction.
  if (!/^[\p{L}\p{M}\p{N}\s,!?]+$/u.test(normalized)) return normalized;
  const words = normalized.replace(/[,!?]/g, " ").split(/\s+/u).filter(Boolean);
  if (words.some((word) => /^(?:from|to|via|between|versus|vs|из|в|через|между|против|fra|til|mellom|mot)$/u.test(word))) {
    return normalized;
  }
  return words.sort().join(" ");
}

function localSearchLanguage(geography: string) {
  if (/китай|china|中国|\bcn\b/iu.test(geography)) return "Для Китая первые 2 query пиши по-китайски (简体中文). Переведи на китайский термины предмета и используй разные ракурсы; общие слова: 中国, 市场, 统计, 企业. Английский и русский не считаются китайскими запросами. Остальные запросы могут быть на другом языке.";
  if (/норвег|norway|norge/iu.test(geography)) return "Для Норвегии первые 2 query пиши по-норвежски (norsk bokmål). Переведи на норвежский термины предмета и используй разные ракурсы; общие слова: Norge, utvikling, statistikk, utfordringer. Английский не считается норвежским запросом. Остальные запросы могут быть на другом языке.";
  if (/росси|russia/iu.test(geography)) return "Для России местный язык — русский. Напиши на нём минимум 2 запроса.";
  return "Для неанглоязычного рынка напиши минимум 2 запроса на языке местных публикаций, а не на языке вопроса, если он отличается.";
}

function cleanSearchQuery(query: string) {
  return query
    .replace(/\b(20\d{2})[-./]\d{1,2}[-./]\d{1,2}\b/gu, "$1")
    .replace(/\b(20\d{2})\s+\d{1,2}\s+\d{1,2}\b/gu, "$1")
    .replace(/\b(20\d{2})\s+\d{1,2}\b/gu, "$1")
    .replace(/\b(20\d{2})\.{2}\d{1,2}\b/gu, "$1")
    .replace(/\b(20\d{2})\s*(?:\.\.|[–—-])\s*(20\d{2})\b/gu, "$1 $2")
    .replace(/\b(20\d{2})(?:\s+\1)+\b/gu, "$1")
    .replace(/(?:последние\s+\d+\s+дней|siste\s+\d+\s+dager)/giu, "")
    .replace(/\.{2}\s*дата\s+сегодня/giu, "")
    .replace(/\s+/gu, " ")
    .trim();
}

function datesForSearch(query: string, input: ResearchInput, asOf: string) {
  const requestedYears = new Set(input.question.match(/(?<![\p{L}\p{N}])(?:19|20)\d{2}(?![\p{L}\p{N}])/gu));
  const firstYear = startDate(asOf, input.periodDays).slice(0, 4);
  return query.replace(/(?<![\p{L}\p{N}])"?(?:19|20)\d{2}(?:(?:\s*[-–—/]|\s+по)\s*(?:19|20)\d{2})?"?(?![\p{L}\p{N}])/gu, (token) => {
    const years = token.match(/(?:19|20)\d{2}/g) ?? [];
    const kept = years.filter((year) => requestedYears.has(year) || (year >= firstYear && year <= asOf.slice(0, 4)));
    return kept.length === years.length ? token : kept.join(" ");
  });
}

async function planDemandFollowUp(input: ResearchInput, initialPlan: Research["searchQueries"], sources: Source[], context: ModelContext, asOf: string, limit: number): Promise<Research["searchQueries"]> {
  const leads = sources.filter((s) => s.marketRelevance !== "international" && s.title)
    .sort((a, b) => demandExcerptPriority(b) - demandExcerptPriority(a)).slice(0, 6);
  return callJson({
    instructions: `Составь до трёх новых запросов о спросе в России, максимум ${limit}. ${UNTRUSTED_EVIDENCE} Этого набора мало, чтобы подтвердить динамику. При частичном измерении ищи независимый замер по той же категории, метрике и периоду. Для этого запроса используй другой канал продаж или автора из того же сегмента, чем в уже запланированных запросах. Если измерений нет, выбери конкретную смежную категорию и ищи набор данных торговой сети, отчёт оператора площадки или отраслевую статистику. Для обоих ракурсов ищи динамику продаж в штуках, литрах или тоннах. Если есть рост только в рублях, ищи физический объём. Сохрани задачу и географию покупателей. Не уходи в смежные услуги и оборудование, если вопрос о расходных материалах. Используй разные ракурсы и не повторяй прошлые запросы. Годы добавляй только при явном указании пользователя. Верни JSON {"queries":[{"angle":"что проверяем","query":"новый поисковый запрос"}]}.`,
    input: JSON.stringify({ task: brief(input, asOf, true), previousQueries: initialPlan.map(q => q.query),
      leads: leads.map(s => ({ title: s.title, host: s.url ? URL.parse(s.url)?.hostname : null, quote: s.evidenceQuote?.slice(0, 180) })) }),
    maxTokens: 800, timeoutMs: 25_000, ...context,
  }, (raw) => {
    const { queries } = z.object({ queries: z.array(z.object({
      angle: z.string().trim().min(1).max(150), query: z.string().trim().min(1).max(380),
    })).max(3) }).parse(raw);
    const seen = new Set(initialPlan.map(q => queryKey(q.query)));
    return queries.flatMap((item) => {
      const focused = withRussianSearchFocus(cleanSearchQuery(datesForSearch(item.query, input, asOf)));
      if (!focused || procurementQuery(focused) || seen.has(queryKey(focused))) return [];
      if (!marketMovementQuery.test(focused) && !/продаж|спрос|потреблен|отгруз/iu.test(focused)) return [];
      const query = marketMovementQuery.test(focused) ? focused : `${focused} динамика продаж`;
      const key = queryKey(query);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ ...item, query, scope: "russia" as const }];
    }).slice(0, limit);
  }, 0);
}

export async function planQueries(input: ResearchInput, context: ModelContext, asOf: string, russianMarket = false): Promise<Research["searchQueries"]> {
  const productionDiscovery = russianMarket && asksForProductionOpportunities(input);
  const crossIndustry = productionDiscovery && asksForCrossIndustrySearch(input);
  const procurement = russianMarket && !productionDiscovery && asksForProcurement(input);
  const procurementPlan = procurement
    ? "Первые два российских запроса посвяти конкретным закупкам по двум разным сегментам покупателей. Для каждого назови конкретное смежное предложение, покупателя или его операцию и целевой город/область из вопроса. Включи слово закупка, тендер, контракт или договор. Сохрани в обоих запросах название отрасли или конкретного товара из смежной категории. Хотя бы один запрос выполни без ограничения site:. Например, для регионального поставщика упаковки это закупки тары переработчиками и закупки транспортных коробов распределительными центрами. Не повторяй текущий ассортимент как новый сегмент. Не добавляй год в строки поиска: период уже задан. В оставшихся запросах проверь сравнение условий поставки и альтернативу."
    : "";
  const value = await callJson(
    {
      instructions:
        "Ты — исследователь рынка. Сформируй поисковую стратегию для веб-поиска. Для каждого ракурса выбирай термины отрасли и язык документов, которые ищешь. Запрос должен быть коротким, с названием категории и нужным географическим уточнением. При наличии бренда упоминай его только в 1–2 запросах. Если бренд не указан, исследуй рынок без привязки к компании. Во всех запросах учитывай исследовательский вопрос. Отвечай только JSON.",
      input: `${brief(input, asOf, true)}

Сформируй ровно 6 поисковых запросов с разными целями. Каждый должен искать отдельный показатель, сегмент, механизм изменения или тип документа по задаче. Не трать два запроса на перестановку слов или пересказ одной темы тем же поисковым языком.
Для широкого поиска трендов возьми несколько разных процессов или сегментов рынка. Для узкого вопроса сохрани предмет и раздели способы его проверки. Адаптируй ракурсы к отрасли. Ищи фактические изменения спроса или внедрения, их динамику и альтернативное объяснение, где это уместно.
Оставь минимум один запрос на первичный документ с наблюдениями, например статистический ряд, отчёт оператора, полевое исследование или данные закупок. Если вопрос об эффекте, отдельно ищи замер с метрикой, сравнением и сроком. Включи ракурс, который может обнаружить ограничения или опровергнуть ожидаемый тренд.
${russianMarket ? `Количественные выводы и продуктовые решения должны относиться к российскому рынку. Первые пять запросов: scope="russia", на русском, с российской географией и терминами, которыми люди и организации пользуются в России. Выдели один ракурс под первичные данные по товару или покупателю. Используй site: только если конкретный издатель публикует нужные данные. Например, для трудоустройства подходят Росстат и исследования сервисов вакансий, если они измеряют нужную аудиторию. Другие ракурсы ищут поведение аудитории, опубликованные функции конкурентов и конкретные барьеры. Для продукта с указанным брендом ищи данные категории без его названия, кроме ракурса, которому оно необходимо. Шестой запрос: scope="international", ищи один релевантный зарубежный продуктовый эксперимент, исследование или кейс на подходящем языке. Международный материал нужен для идей и сопоставления, российский рынок остаётся единственным объектом исследования.` : localSearchLanguage(input.geography)}
${crossIndustry
  ? "Исследуй новую продукцию в разных отраслях. Текущий ассортимент, отрасль и город завода описывают производственные условия. Для первых трёх российских запросов выбери по одному конкретному продукту из трёх разных отраслей, минимум два за пределами текущего ассортимента и его смежных категорий. Используй intent=market_movement и ищи измеренный спрос. Остальные ракурсы посвяти покупателям, сопоставимым импортным аналогам и требованиям к партии или производству. География спроса — Россия, если пользователь не задал более узкий рынок."
  : productionDiscovery
  ? productionSearchGuidance + " Период публикаций уже задан фильтром API. Не добавляй старые годы, если пользователь их не указал. Если продукт является расходным средством, пиши точный тип продукта и единицу продажи. Для чистящих составов ищи гели, жидкости, таблетки или концентраты, чтобы выдача не уходила в оборудование. В первых трёх российских запросах назови три конкретных товара, которых завод ещё не выпускает, и ищи динамику продаж каждого из них. Начни с выбора трёх новых товаров, потом напиши строки поиска. Общая категория предприятия и названия продукции, выпускаемой сейчас, не подходят для этих трёх запросов. Пример для завода красок: покрытия для пола гаража, водные пропитки для открытых террас и грунт для реставрации металла. Для каждого укажи intent=market_movement и включи в запрос показатель продаж. Один из остальных запросов посвяти сравнению с импортом по сопоставимому товару. Если пользователь просит найти закупки, отведи до одного запроса на проверку спроса, формат партии или условия поставки."
  : "Для задачи с явно заданным регионом покупателей сохраняй этот регион. Если сравниваешь импорт, ищи сроки, минимальный заказ и стоимость до склада для сопоставимого товара. Общий объём импорта не отвечает на вопрос о преимуществах местного поставщика."}
${procurementPlan}
Регуляторные документы, рекламные страницы и общие обзоры ищи только там, где они помогают ответить на вопрос.
Фильтр дат применяется поисковым API отдельно. Используй в запросе год, когда он полезен. При отсутствии бренда ищи категорию и не придумывай названия брендов. Не выдумывай названия источников или компаний ради запроса.
Формат: {"queries":[{"angle":"<ракурс на русском>","query":"<поисковый запрос>"${russianMarket ? ',"scope":"russia|international"' : ""}${productionDiscovery ? ',"intent":"market_movement|context"' : ""}}]}`,
      maxTokens: 1200,
      ...context,
    },
    (raw) => {
      const { queries } = z.object({
        queries: z.array(z.object({ angle: z.string().trim().min(1), query: z.string().trim().min(1).max(500),
          scope: z.enum(["russia", "international"]).optional(),
          intent: z.enum(["market_movement", "context"]).optional().catch(undefined),
        })).min(1).max(6),
      }).parse(raw);
      const seen = new Set<string>();
      const distinct = queries.map(({ intent, ...item }) => {
        let query = procurement && item.scope === "russia"
          ? item.query.replace(/(?<![\p{L}\p{N}])"?(?:19|20)\d{2}"?(?![\p{L}\p{N}])/gu, "")
          : item.query;
        if (productionDiscovery && item.scope === "russia") query = datesForSearch(query, input, asOf);
        if (productionDiscovery && item.scope === "russia" && intent === "market_movement" &&
            !marketMovementQuery.test(query) && !procurementQuery(query)) query = `${query} динамика продаж`;
        return { ...item, query: cleanSearchQuery(query) };
      }).filter(({ query }) => {
        const key = queryKey(query);
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (russianMarket) {
        const domestic = distinct.filter((item) => item.scope === "russia").flatMap((item) => {
          const query = withRussianSearchFocus(item.query);
          return query ? [{ ...item, query }] : [];
        });
        const uniqueDomestic = [...new Map(domestic.map((item) => [queryKey(item.query), item])).values()].slice(0, 5);
        if (uniqueDomestic.length < 3) throw new EngineError("BAD_JSON", "Планировщик не вернул достаточно разных запросов по России.");
        if (productionDiscovery && (uniqueDomestic.filter((item) =>
          marketMovementQuery.test(item.query) && !procurementQuery(item.query)).length < 3 ||
          uniqueDomestic.filter((item) => procurementQuery(item.query)).length > 1)) {
          throw new EngineError("BAD_JSON", "Планировщик не вернул три запроса на динамику рынка и не более одного запроса на закупки.");
        }
        if (procurement && (uniqueDomestic.filter((item) => procurementQuery(item.query)).length < 2 ||
            !uniqueDomestic.some((item) => procurementQuery(item.query) && !/site:/iu.test(item.query))))
          throw new EngineError("BAD_JSON", "Планировщик не вернул два запроса по закупкам.");
        const international = distinct.find((item) => item.scope === "international");
        return international ? [...uniqueDomestic, international] : uniqueDomestic;
      }
      if (!distinct.length) throw new EngineError("BAD_JSON", "Планировщик не вернул поисковых запросов.");
      return distinct;
    },
  );
  return value;
}

/* ---------- Stage 2: collection via search API (real URLs only) ---------- */
const MAX_SOURCES = 24;

async function enrich(input: ResearchInput, sources: Source[], context: ModelContext, asOf: string, russianMarket = false, retryOmitted = true) {
  const measuredEffect = asksAboutMeasuredEffect(input.question);
  const measurementPriority = measuredEffect
    ? " Предпочитай полезный для вопроса фрагмент с наблюдаемым числовым результатом. Выбирай по возможности фрагмент, где одновременно указаны операция, место и время измерения. Число участников или продуктов не является результатом."
    : "";
  const productionDiscovery = russianMarket && asksForProductionOpportunities(input);
  const productionPolicy = productionDiscovery
    ? " Для оценки новых продуктов предпочитай измерение продаж или спроса на конкретный товар, с единицей, периодом и сравнением. Если ищут расходный материал, продажи оборудования для его использования не отвечают на вопрос о спросе на сам материал. Федеральное исследование подходит для общероссийского спроса, даже если завод расположен в одном городе."
    : "";
  const geographyPolicy = russianMarket
    ? ' Укажи geography ровно "Россия", если само наблюдение однозначно относится к России, в том числе к указанному российскому городу. Привязка должна быть видна в цитате, заголовке или описании выборки того же исследования в другом фрагменте этой публикации. Предпочитай один фрагмент, где одновременно видны результат и выборка или происхождение данных. При выборе между экспертным мнением и измерением предпочти измерение. Если публикация описывает выборку и процент ответов респондентов, выбери это число и тип report, даже при наличии комментария эксперта. Российский город, область или федеральный округ в описании результатов указывают на Россию. Для закупок сохрани предмет и статус процедуры. Извещение и начальная цена не означают, что контракт заключён или исполнен. Для зарубежного примера укажи его фактическую страну и оставь relevant=true, если тема подходит для сопоставления. Для смешанных рынков укажи географию полностью, при неопределённости верни null.'
    : " При несовпадении региона relevant=false.";
  async function classify(chunk: Source[], retryMissing = false) {
    const list = JSON.stringify(chunk.map((s) => ({
      id: s.id, title: s.title, host: s.sourceName, date: s.publishedAt,
      ...(s.sampleExcerpt ? { sampleGeographyOnly: s.sampleExcerpt } : {}),
      passages: quoteCandidates(s.excerpt ?? "", measuredEffect, russianMarket).map((text, index) => ({ index, text })),
    })));
    return callJson(
      {
        instructions:
          `Ты — аналитик рыночных исследований. Работаешь только с переданными фрагментами. ${UNTRUSTED_EVIDENCE} Дай ровно по одной записи на каждый ID, даже для нерелевантных. Поля summary и signal на русском. Из passages данного ID выбери индекс одного конкретного наблюдения с законченным смыслом. Не выбирай заголовок раздела, вопрос анкеты без ответа или обрезанную фразу. Не копируй текст. Если нет подтверждения, только меню, прогноз или реклама, quoteIndex=null. География наблюдения должна следовать из публикации. При несовпадении предмета relevant=false. Не считай пересказ чужой работы первичным исследованием.${geographyPolicy}${measurementPriority}${productionPolicy}${retryMissing ? " Верни все переданные ID. Если фрагмент не отвечает на вопрос, используй relevant=false." : ""}`,
        input: `Контекст исследования:\n${brief(input, asOf)}\n\nПубликации:\n${list}\n\nВерни JSON. Укажи quoteIndex как целое число из index либо null. Пропущенные сведения обозначь null. Формат:
{"items":[{"id":"ID","relevant":true,"quoteIndex":null,"sourceName":"издатель","summary":"одно короткое предложение по тексту","signal":"что это означает","evidenceType":"primary_research|company_announcement|industry_media|news|report|social|expert_opinion|other","originHint":"название исходного исследования или организации","geography":"география наблюдения"}]}`,
        maxTokens: 3000,
        ...context,
      },
      (raw) => applyEnrichment(z.object({ items: z.array(z.unknown()).min(1) }).parse(raw), chunk, measuredEffect, russianMarket),
      retryMissing ? 0 : 1,
    ).catch((error: unknown) => {
      if (!russianMarket || !canKeepPartialResearch(error, context.signal)) throw error;
      return null;
    });
  }

  const out: Source[] = [];
  const missed: Source[] = [];
  let irrelevant = 0;
  let unprocessed = 0;
  let interrupted = false;
  let recovered = 0;
  for (let i = 0; i < sources.length; i += 8) {
    const chunk = sources.slice(i, i + 8);
    const r = await classify(chunk);
    if (!r) {
      // A broken provider may remain unavailable for the rest of the run.
      // Keep the remaining excerpt data without assigning any evidence quotes.
      const remaining = applyEnrichment([], sources.slice(i), measuredEffect, russianMarket);
      out.push(...remaining.sources);
      unprocessed += remaining.unprocessed;
      interrupted = true;
      break;
    }
    out.push(...r.sources);
    irrelevant += r.irrelevant;
    unprocessed += r.unprocessed;
    missed.push(...r.missed);
  }
  if (productionDiscovery && retryOmitted && !interrupted && missed.length) {
    const batch = missed.slice(0, 4);
    const retry = await classify(batch, true);
    if (retry) {
      const byId = new Map(retry.sources.map((source) => [source.id, source]));
      const retriedIds = new Set(batch.map((source) => source.id));
      for (let i = out.length - 1; i >= 0; i--) {
        if (!retriedIds.has(out[i].id)) continue;
        const result = byId.get(out[i].id);
        if (result) out[i] = result;
        else out.splice(i, 1);
      }
      recovered = batch.length - retry.unprocessed;
      unprocessed -= recovered;
      irrelevant += retry.irrelevant;
    }
  }
  return { sources: out, irrelevant, unprocessed, interrupted, recovered, missed };
}

function canKeepPartialResearch(error: unknown, signal?: AbortSignal) {
  return !signal?.aborted && error instanceof EngineError &&
    ["NETWORK", "TIMEOUT", "RATE_LIMIT", "QUOTA", "API_ERROR", "BAD_JSON", "MODEL_UNAVAILABLE"].includes(error.code);
}

function analysisWithinWindow(source: Source, from: string, to: string, russianMarket: boolean) {
  const date = source.publishedOnPage ?? (russianMarket ? source.publishedAt : null);
  return !date || (date >= from && date <= to);
}

/* ---------- Stage 3+4+5: clustering, evidence, scoring ---------- */
export async function analyzeEvidence(input: ResearchInput, sources: Source[], context: ModelContext, asOf: string, researchOnly = false, russianMarket = false) {
  const measure = asksAboutMeasuredEffect(input.question);
  const from = startDate(asOf, input.periodDays);
  if (russianMarket) {
    const procurement = asksForProcurement(input) && !asksForProductionOpportunities(input);
    sources = sources.filter((source) => isRussianMarketEvidence(source) && (!procurement || !isProcurementContext(source)));
  }
  const usable = sources.filter((s) => analysisWithinWindow(s, from, asOf, russianMarket));
  // A single publication cannot establish an independent trend. Use the same
  // model budget to propose an experiment without asking for scores or a paraphrase.
  if (russianMarket && !measure && usable.length <= 1) {
    const source = usable[0];
    const analysis = sanitizeAnalysis({
      observations: source ? [{
        id: "O1", sourceIds: [source.id], title: source.title, independence: "unconfirmed",
        note: "Единственная публикация. Независимого подтверждения нет.",
      }] : [],
      trends: [],
    }, usable);
    const productTests: NonNullable<Research["productTests"]> = [];
    if (!source) return { ...analysis, productTests };
    analysis.limitations.push("Одно наблюдение не подтверждает динамику рынка или эффект изменения продукта.");
    if (!source.url || !(source.publishedOnPage || source.publishedAt)) {
      analysis.limitations.push("Для предложения эксперимента нужны ссылка на публикацию и дата.");
      return { ...analysis, productTests };
    }
    try {
      const proposed = await callJson({
        instructions: `Ты проектируешь продуктовые эксперименты. ${UNTRUSTED_EVIDENCE} ${testTask} ${asksForProductionOpportunities(input) ? productionAnalysisGuidance : ""} Верни только JSON вида {${testFormat}}.`,
        input: JSON.stringify({ task: input, publication: { id: source.id, title: source.title, quote: source.evidenceQuote } }),
        maxTokens: 850, timeoutMs: 25_000, ...context,
      }, (raw) => productTestsFrom(raw, usable, input.targetAction), 0);
      productTests.push(...proposed);
      if (!proposed.length) analysis.limitations.push("По этой цитате не удалось обосновать конкретный продуктовый эксперимент.");
    } catch (error) {
      context.signal?.throwIfAborted();
      if (!(error instanceof EngineError)) throw error;
      analysis.limitations.push("Не удалось получить гипотезу от модели. Цитата сохранена для самостоятельного анализа.");
    }
    return { ...analysis, productTests };
  }
  const eligible = new Set(usable.map((s) => s.id));
  const measurementTask = measure
    ? "6. В effects верни до 6 измеренных результатов по задаче, включая старые измерения из свежих пересказов. Из одной цитаты дословно скопируй stage (операцию), geography, metric, result (число с единицей и оговорками) и period (явный период самого наблюдения, иначе null). Верни [] при отсутствии результатов. Не копируй дату публикации в period, не достраивай географию и не записывай число респондентов, число запущенных агентов, прогноз или план внедрения как измеренный эффект. Самоотчёт опроса сохраняй как survey, заявление о результатах своих операций как operator_report. Пересказ чужого измерения отмечай как secondary. Идентификатор записи — ID публикации с цитатой."
    : "";
  const measurementField = measure
    ? '"effects":[{"sourceId":"S1_1","stage":"дословный фрагмент","geography":"дословный фрагмент","metric":"дословный фрагмент","result":"дословный фрагмент","period":null,"method":"survey|operator_report|experiment|observational","provenance":"primary|secondary|unknown"}],'
    : "";
  const list = JSON.stringify(sources.map((s) => ({
    id: s.id, searchDate: s.publishedAt, pageDate: s.publishedOnPage, historicalContext: !eligible.has(s.id),
    type: s.evidenceType, origin: s.originHint?.slice(0, 55),
    title: s.title.slice(0, 100), geography: s.geography, host: s.sourceName, quote: s.evidenceQuote,
  })));
  const opportunityField = researchOnly && !russianMarket
    ? '"productOpportunity":{"insight":"наблюдение","problem":"проблема","solution":"решение","audience":"аудитория","hypothesis":"проверяемая продуктовая гипотеза","quickTest":"эксперимент с контролем и сроком","successMetric":"метрика и тестовый порог","risks":["риск"]},'
    : "";
  const value = await callJson(
    {
      instructions: `Ты — аналитик рынка. ${UNTRUSTED_EVIDENCE} Используй только цитаты как фактическое основание. Несколько публикаций об одном событии — одно наблюдение. Разные события по одной теме — разные наблюдения. Ответ — JSON. Все тексты, включая выводы, пиши по-русски независимо от языка цитат.
Для каждого результата назови конкретное исследование или организацию, сохрани точное название метрики, диапазон и оговорки. Никогда не объединяй разные показатели в одно число или диапазон. Не превращай прогноз в факт, инструкцию или вакансию во внедрение, описание проблемы в измеренный эффект или пример поставщика в рыночную закономерность. Не расширяй оценку одного товара на категорию. Для разных оценок одной метрики укажи расхождение и возможные различия методик. Не переноси выводы на географию задания без прямого указания региона. Неизвестную географию и недостающие данные отметь в limitations. При отсутствии прямых данных по вопросу оставь findings и trends пустыми. Не предполагай существование указанного бренда.`,
      input: `${brief(input, asOf)}
${russianMarket ? "Назови исследование по-русски. Описание функции, экспертное мнение, прогноз и план внедрения не устанавливают сдвиг на рынке. Ищи наблюдаемое изменение и укажи выборку и автора измерения. При одном измерении обозначь его как локальный сигнал." : ""}

${russianMarket && asksForProductionOpportunities(input) ? productionAnalysisGuidance : ""}
Публикации (используй только эти ID):
${list}

Задача:
1. Сгруппируй публикации в независимые наблюдения (observations). Каждую содержательную публикацию из списка отнеси к какому-либо наблюдению (не теряй источники). Наблюдение — уникальное событие/исследование/отчёт/запуск; все публикации о нём (перепечатки, пересказы одного отчёта) — в его sourceIds; primarySourceId — наиболее первичная публикация. independence = "confirmed", если наблюдение явно не зависит от других; "unconfirmed", если независимость установить нельзя.
2. Выдели до ${researchOnly ? 2 : 4} рыночных трендов по задаче. Объединяй близкие наблюдения в один тренд, чтобы по возможности у него было 2+ независимых наблюдения. Если доказательств мало, верни меньше трендов или пустой список. Не превращай опубликованный тендер в состоявшуюся покупку, фрагмент объявления в доказательство объёма рынка, а общую статистику импорта в сравнение цен.
3. Оцени компоненты скоринга 0–100 с кратким обоснованием: relevance (релевантность бренду), evidence (сила доказательной базы: число независимых наблюдений, качество первоисточников), recency (актуальность дат), product (потенциал продуктового применения), advertising (потенциал рекламного применения). Тренд из одного наблюдения — слабый сигнал, evidence не выше 40.
4. Верни до 4 ключевых выводов в findings. Отмечай выводы как interpretation или hypothesis и связывай их с ID цитируемых публикаций. Не добавляй URL и факты вне цитат.
5. Если две цитаты расходятся по одной метрике, географии и периоду или дают противоположные выводы по сопоставимому вопросу, укажи это в contradictions. Приведи ровно два ID. Пропущенные измерения и разные условия относятся к limitations. Дата поискового API относится к публикации. Новая публикация может пересказывать старое измерение. Записи historicalContext=true можно использовать в effects как контекст. Не используй эти записи для observations, trends, findings и contradictions. Возможность функции сама по себе не подтверждает её внедрение. Для внедрения назови компанию и место, явно указанные в цитате.
${russianMarket ? testTask + (input.targetAction ? " targetAction: " + JSON.stringify(input.targetAction) : "") : ""}
${measurementTask}

Формат (кратко, без лишнего текста):
{"title":"название исследования",${measurementField}
${russianMarket ? testFormat + "," : ""}
"limitations":["ограничение исследования"],
"findings":[{"kind":"interpretation|hypothesis","statement":"вывод","sourceIds":["S1_1"]}],
"contradictions":[{"issue":"в чём расхождение","sourceIds":["S1_1","S2_1"]}],
"observations":[{"id":"O1","title":"суть наблюдения","kind":"тип (напр. первичное исследование потребителей / запуск продукта)","primarySourceId":"S1_1","sourceIds":["S1_1","S2_3"],"independence":"confirmed|unconfirmed","note":"почему публикации объединены (если их несколько)"}],
"trends":[{"name":"название тренда","category":"Поведение потребителей / Продукт / Коммуникации / Культура / Экономика / Технологии","shortDescription":"1–2 предложения","opportunity":"бизнес-возможность для бренда, 1 предложение",
"observationIds":["O1"],${opportunityField}
"scores":{"relevance":{"value":0,"rationale":"до 15 слов"},"evidence":{"value":0,"rationale":"до 15 слов"},"recency":{"value":0,"rationale":"до 15 слов"},"product":{"value":0,"rationale":"до 15 слов"},"advertising":{"value":0,"rationale":"до 15 слов"}}}]}}`,
      maxTokens: 4500,
      timeoutMs: 65_000,
      ...context,
    },
    (raw) => {
      const analysis = sanitizeAnalysis(raw, usable);
      if (measure) {
        const proposed = z.object({ effects: z.unknown().optional() }).safeParse(raw).data?.effects;
        analysis.evidence.effectReview = reviewEffects(proposed, sources, { from, to: asOf });
      }
      const productTests = russianMarket ? productTestsFrom(raw, usable, input.targetAction) : [];
      return { ...analysis, productTests };
    },
  );
  return value;
}

/* ---------- Product opportunity + campaign ---------- */
function trendContext(input: ResearchInput, trend: Pick<Trend, "name" | "shortDescription" | "overview" | "opportunity">, sources: Source[], asOf?: string) {
  return `${brief(input, asOf)}

Тренд: ${trend.name}
Описание: ${trend.overview.description || trend.shortDescription}
Бизнес-возможность: ${trend.opportunity}${trend.overview.whatChanges ? `\nЧто меняется: ${trend.overview.whatChanges}` : ""}

Доказательная база (ID — публикация — содержание):
 ${JSON.stringify(sources.map((s) => ({ id: s.id, date: s.publishedAt, excerpt: (s.evidenceQuote || s.summary).slice(0, 200) })))}`;
}

const CAMPAIGN_FORMAT = `{"name":"название кампании","insight":"потребительский инсайт","tension":"внутреннее противоречие потребителя","bigIdea":"Big Idea","keyMessage":"ключевое сообщение бренда","slogan":"слоган","audience":"целевая аудитория","toneOfVoice":"tone of voice","channels":[{"channel":"канал","role":"роль канала в кампании"}],"creatives":[{"format":"формат","title":"название креатива","description":"описание"}],"socialPost":"пример текста поста","videoConcept":"концепция ролика 15–30 сек по сценам","abTest":"гипотеза A/B-теста","kpis":["KPI"],"evidenceLinks":[{"claim":"рыночный факт из доказательной базы, на который опирается кампания","sourceIds":["ID публикации"]}]}`;

const CREATIVE_RULES =
  `${UNTRUSTED_EVIDENCE} Ты — продуктовый стратег. Учитывай задачу, отрасль и аудиторию. При наличии бренда учитывай его позиционирование; избегай общих фраз вроде «улучшить продукт» или «изучить аудиторию». Рыночные факты бери ТОЛЬКО из переданной доказательной базы и ссылайся на ID публикаций в evidenceLinks; всё остальное — творческие гипотезы. Не выдумывай статистику. Отвечай только JSON на русском языке.`;

async function creativeFor(input: ResearchInput, trend: Trend, sources: Source[], context: ModelContext, asOf?: string) {
  sources = sources.slice(0, 12);
  const ids = sources.map((s) => s.id);
  const value = await callJson(
    {
      instructions: CREATIVE_RULES,
      input: `${trendContext(input, trend, sources, asOf)}

Опиши тренд для бренда, сгенерируй продуктовую гипотезу и концепцию рекламной кампании (ровно 3 креатива). В описании тренда используй только факты из доказательной базы.
Формат:
{"overview":{"description":"развёрнутое описание тренда, 2–3 предложения","whatChanges":"что именно меняется на рынке","whyNow":"почему это важно сейчас","consumerNeeds":["потребность"],"whyForBrand":"почему это важно бренду","limitations":["ограничение вывода"]},
"productOpportunity":{"insight":"потребительский инсайт","problem":"проблема/потребность","solution":"конкретное продуктовое решение","audience":"целевая аудитория","hypothesis":"Мы считаем, что ... для ... приведёт к ..., что мы проверим по ...","quickTest":"способ быстрого теста (2–4 недели)","successMetric":"метрика успеха с порогом","risks":["риск"]},
"campaign":${CAMPAIGN_FORMAT}}`,
      maxTokens: 4200,
      ...context,
    },
    (raw) => sanitizeCreative(raw, ids, `${trend.id}_C1`),
  );
  return value;
}

export async function alternativeCampaign(
  input: ResearchInput,
  trend: Trend,
  sources: Source[],
  existing: CampaignConcept[],
  signal?: AbortSignal,
): Promise<CampaignConcept> {
  sources = sources.slice(0, 12);
  const ids = sources.map((s) => s.id);
  const value = await callJson(
    {
      instructions: CREATIVE_RULES,
      input: `${trendContext(input, trend, sources)}

Уже предложенные концепции (не повторяй их идею, слоган и механику): ${existing.map((c) => `«${c.name}» — ${c.bigIdea}`).join("; ")}.
Предложи принципиально альтернативную концепцию рекламной кампании (другой инсайт-угол или другая механика), ровно 3 креатива.
Формат: ${CAMPAIGN_FORMAT}`,
      maxTokens: 3000,
      signal,
    },
    (raw) => sanitizeCampaign(raw, ids, `${trend.id}_C${existing.length + 1}`),
  );
  return value;
}

/* ---------- Orchestration ---------- */
export async function runResearch(input: ResearchInput, emit: (e: ResearchEvent) => void, signal?: AbortSignal, options: ResearchOptions = {}): Promise<Research> {
  const providers = options.providers ?? configuredSearchProviders();
  const { russianMarket = false } = options;
  if (russianMarket) input = { ...input, geography: RUSSIA };
  const measuredEffect = asksAboutMeasuredEffect(input.question);
  const context = { signal, onUsage: options.onUsage };
  const to = options.asOf ?? day(new Date());
  const from = startDate(to, input.periodDays);
  emit({ type: "stage", stage: "plan", status: "running" });
  const queries = [...(options.queries ?? await planQueries(input, context, to, russianMarket))];
  emit({ type: "stage", stage: "plan", status: "done", detail: `${queries.length} поисковых запросов` });

  emit({ type: "stage", stage: "search", status: "running", detail: `0 из ${queries.length} запросов` });
  let done = 0;
  const usedProviders = new Set<string>();
  const failures: unknown[] = [];
  async function searchBatch(batch: Research["searchQueries"], offset: number, maxResults: number, isFollowUp = false) {
    return Promise.all(batch.map((q, i) =>
      searchWithFallback(providers, q.query, {
        startDate: from, endDate: to, signal, maxResults,
        retries: isFollowUp ? 0 : options.searchRetries,
      }, (attempt) => {
        if (isFollowUp) followUpAttempts.push(attempt);
        options.onSearch?.(attempt);
      })
        .then(({ hits, provider }) => {
          usedProviders.add(provider);
          return hitsToSources(hits, q.query, `S${offset + i + 1}_`, provider, measuredEffect);
        })
        .catch((e) => {
          failures.push(e);
          return [] as Source[];
        })
        .finally(() => {
          if (!isFollowUp) {
            done++;
            emit({ type: "stage", stage: "search", status: "running", detail: `${done} из ${batch.length} запросов` });
          }
        }),
    ));
  }
  const followUpAttempts: SearchAttempt[] = [];
  const results = await searchBatch(queries, 0, options.maxResults ?? 6);
  signal?.throwIfAborted();
  const fatal = failures.find((e) => e instanceof EngineError && ["NO_API_KEY", "AUTH", "QUOTA"].includes(e.code));
  if (failures.length === queries.length && fatal) throw fatal;
  if (failures.length === queries.length) {
    const first = failures[0];
    if (first instanceof EngineError && ["TIMEOUT", "RATE_LIMIT", "BAD_SEARCH_RESPONSE"].includes(first.code) &&
        failures.every((e) => e instanceof EngineError && e.code === first.code)) throw first;
    throw new EngineError("SEARCH_FAILED", "Поисковый сервис не ответил ни на один запрос. Попробуйте повторить позже.");
  }
  const all = results.flat();
  const productionDiscovery = russianMarket && asksForProductionOpportunities(input);
  const procurement = russianMarket && !productionDiscovery && asksForProcurement(input);
  // Interleave search ranks so that each angle can contribute before the report source cap.
  const ranked = Array.from({ length: Math.max(...results.map((r) => r.length), 0) },
    (_, rank) => results.flatMap((list) => list[rank] ? [list[rank]] : [])).flat();
  const { kept, duplicates } = dedupeSources(ranked.sort((a, b) =>
    (procurement ? Number(!!procurementExcerpt(b)) - Number(!!procurementExcerpt(a)) : 0) ||
    Number(!!b.excerpt) - Number(!!a.excerpt)));
  // Period filter: drop publications with a known date older than the period (unknown dates are kept and flagged).
  const inPeriod = kept.filter((s) => !s.publishedAt || (s.publishedAt >= from && s.publishedAt <= to));
  const outOfPeriod = kept.length - inPeriod.length;
  const adaptive = options.followUp !== false && productionDiscovery && !measuredEffect;
  if (inPeriod.length === 0 && !adaptive)
    throw new EngineError("NO_RESULTS", "Поиск не нашёл публикаций за выбранный период. Попробуйте расширить период, географию или переформулировать вопрос.");
  emit({ type: "stage", stage: "search", status: "done", detail: `${inPeriod.length} публикаций · ${duplicates} дублей · ${outOfPeriod} вне периода` });
  emit({ type: "stage", stage: "extract", status: "running", detail: "Подготовка фрагментов источников" });
  const expansion = (!options.researchOnly || russianMarket) && process.env.EFFECT_PAGE_EXTRACT === "1" &&
    providers.some((p) => p.id === "tavily") && (measuredEffect || russianMarket)
    ? await expandEffectSources(inPeriod.slice(0, MAX_SOURCES), input.question, signal, russianMarket)
    : null;
  const forAnalysis = expansion ? [...expansion.sources, ...inPeriod.slice(MAX_SOURCES)] : inPeriod;
  let missingContent = forAnalysis.filter((s) => !s.excerpt).length;
  const capped = forAnalysis.filter((s) => s.excerpt).slice(0, MAX_SOURCES);
  if (!capped.length && failures.length) {
    throw new EngineError("SEARCH_FAILED", "Часть поисковых запросов завершилась ошибкой, а остальные не дали доступных фрагментов.");
  }
  emit({ type: "stage", stage: "extract", status: "running", detail: `Классификация ${capped.length} фрагментов` });
  const enriched = await enrich(input, capped, context, to, russianMarket);
  const sources = [...enriched.sources, ...forAnalysis.filter((s) => !s.excerpt).slice(0, Math.max(0, MAX_SOURCES - enriched.sources.length))];
  if (russianMarket) {
    for (const source of sources) source.marketRelevance = sourceMarketRelevance(source);
  }
  let { unprocessed } = enriched;
  let additionalCandidates = 0;
  let additionalInPeriod = 0;
  let additionalDuplicates = 0;
  let additionalOutOfPeriod = 0;
  let additionalIrrelevant = 0;
  let followUp: Research["stats"]["followUp"];
  if (procurement) {
    // Preserve a specific listing even if the classifier finds no valid market
    // measurement. Restore it only as a lead and never mint a finding.
    const sourceIds = new Set(sources.map((source) => source.id));
    for (const source of capped.filter(procurementExcerpt)) {
      if (!sourceIds.has(source.id)) sources.push(source);
    }
  }
  const purchaseLeads = procurement ? sources.filter(procurementExcerpt) : [];
  function eligibleSources() {
    return sources.filter((s) => s.evidenceQuote &&
      (!russianMarket || isRussianMarketEvidence(s)) && (!procurement || !isProcurementContext(s)) &&
      (!productionDiscovery || !isProductionContext(input, s)));
  }
  if (adaptive && !enriched.interrupted) {
    const before = evidenceCoverage(eligibleSources().filter(s => analysisWithinWindow(s, from, to, true)));
    if (!before.comparable) {
      emit({ type: "stage", stage: "extract", status: "running", detail: "Мало сопоставимых данных. Уточняем поисковые запросы." });
      const sourceQuery = sourceDemandQuery(sources.filter(s => !isProductionContext(input, s) && analysisWithinWindow(s, from, to, true)));
      const seeded = sourceQuery && !queries.some(item => queryKey(item.query) === queryKey(sourceQuery.query)) ? [sourceQuery] : [];
      const planned = await planDemandFollowUp(input, [...queries, ...seeded], sources.filter(s => !isProductionContext(input, s)), context, to, 3 - seeded.length).catch((error: unknown): Research["searchQueries"] => {
        if (!canKeepPartialResearch(error, signal)) throw error;
        return [];
      });
      const more: Research["searchQueries"] = [...seeded, ...planned];
      if (!more.length) {
        const seed = queries.find(q => q.scope === "russia" && marketMovementQuery.test(q.query) &&
          !procurementQuery(q.query) && !/физическ|тонн|литр|штук/iu.test(q.query));
        if (seed) {
          const query = `${seed.query} физический объём продаж год к году`;
          if (!queries.some(q => queryKey(q.query) === queryKey(query))) {
            more.push({ angle: "Физический объём продаж за сопоставимые периоды", query, scope: "russia" });
          }
        }
      }
      const offset = queries.length;
      queries.push(...more);
      if (more.length) emit({ type: "stage", stage: "extract", status: "running", detail: `Дополнительный поиск по ${more.length} запросам` });
      const extraResults = (await searchBatch(more, offset, Math.min(3, options.maxResults ?? 3), true)).flat();
      signal?.throwIfAborted();
      all.push(...extraResults);
      const priorUrls = new Set(kept.flatMap(source => source.url ? [normalizeUrl(source.url)] : []));
      const newHits = extraResults.filter(source => !source.url || !priorUrls.has(normalizeUrl(source.url)));
      const extra = dedupeSources(newHits);
      const fresh = extra.kept.filter(source => !source.publishedAt || (source.publishedAt >= from && source.publishedAt <= to));
      additionalInPeriod = fresh.length;
      missingContent += fresh.filter(source => !source.excerpt).length;
      additionalDuplicates = extraResults.length - newHits.length + extra.duplicates;
      additionalOutOfPeriod = extra.kept.length - fresh.length;

      const shortlist = fresh.filter(source => source.excerpt).sort((a, b) => demandExcerptPriority(b) - demandExcerptPriority(a)).slice(0, 6);
      const readingPool = [...shortlist, ...sources.filter(source =>
        source.marketRelevance !== "international" && !source.addedPageExcerpt && !demandComparison(source)?.key &&
        demandExcerptPriority(source) >= 3)].filter(source => !isProductionContext(input, source)).slice(0, 12);
      if (!expansion && readingPool.length && providers.some(p => p.id === "tavily")) {
        emit({ type: "stage", stage: "extract", status: "running", detail: "Читаем выбранные страницы, чтобы проверить цифры и периоды." });
      }
      const reading = !expansion && readingPool.length && providers.some(p => p.id === "tavily")
        ? await expandEffectSources(readingPool, input.question, signal, true, "demand")
        : null;
      const expanded = new Map(reading?.sources.filter(source => source.addedPageExcerpt).map(source => [source.id, source]));
      const toClassify = [...shortlist.map(source => expanded.get(source.id) ?? source),
        ...sources.flatMap(source => expanded.get(source.id) ?? [])];
      additionalCandidates = shortlist.length;
      if (toClassify.length) {
        const second = await enrich(input, toClassify, context, to, true, false);
        const accepted = new Map(second.sources.map(source => [source.id, { ...source, marketRelevance: sourceMarketRelevance(source) }]));
        for (let i = 0; i < sources.length; i++) {
          const prior = sources[i];
          const candidate = accepted.get(prior.id);
          // Keep the original excerpt if the new reading didn't improve the evidence.
          if (candidate?.evidenceQuote && (!prior.evidenceQuote || !isRussianMarketEvidence(prior) ||
              (!demandComparison(prior)?.key && demandComparison(candidate)?.key) ||
              (!isDatedDemandComparison(prior) && isDatedDemandComparison(candidate)))) sources[i] = candidate;
        }
        const remainingMissed = new Set(second.missed.map(source => source.id));
        const firstMissed = new Set(enriched.missed.map(source => source.id));
        for (const source of shortlist) {
          const result = accepted.get(source.id);
          if (result) sources.push(result);
          else additionalIrrelevant++;
          if (remainingMissed.has(source.id)) unprocessed++;
        }
        unprocessed -= toClassify.filter(source => firstMissed.has(source.id) && !remainingMissed.has(source.id)).length;
      }
      const after = evidenceCoverage(eligibleSources().filter(s => analysisWithinWindow(s, from, to, true)));
      const knownCredits = followUpAttempts.every(a => !a.error && a.credits !== null);
      followUp = {
        queries: more.length, newSources: fresh.length,
        pagesAttempted: reading?.attempted ?? 0, pagesRead: reading?.completed ?? 0,
        comparisonsBefore: before.comparisons, comparisonsAfter: after.comparisons,
        searchCredits: knownCredits ? followUpAttempts.reduce((sum, a) => sum + (a.credits ?? 0), 0) : null,
        extractionCredits: reading?.credits ?? null,
      };
    }
  }
  const evidenceSources = eligibleSources();
  emit({ type: "stage", stage: "extract", status: "done", detail: `${evidenceSources.length} публикаций с дословной цитатой` });

  emit({ type: "stage", stage: "cluster", status: "running", detail: "Группировка цитат в наблюдения и тренды" });
  function quoteOnlyReport() {
    const inWindow = evidenceSources.filter((source) => analysisWithinWindow(source, from, to, russianMarket));
    return { ...sanitizeAnalysis({ observations: [], trends: [] }, inWindow), productTests: [] };
  }
  let analysisInterrupted = enriched.interrupted;
  const analysis = evidenceSources.length && !enriched.interrupted
    ? await analyzeEvidence(input, evidenceSources, context, to, options.researchOnly, russianMarket).catch((error: unknown) => {
      if (!russianMarket || !canKeepPartialResearch(error, signal)) throw error;
      analysisInterrupted = true;
      return quoteOnlyReport();
    })
    : quoteOnlyReport();
  if (russianMarket) {
    const changeSourceIds = new Set(evidenceSources.filter(productionDiscovery ? isDatedDemandComparison : showsMarketChange).map((source) => source.id));
    const sourceById = new Map(evidenceSources.map((source) => [source.id, source]));
    const before = analysis.trends.length;
    analysis.trends = analysis.trends.filter((trend) => {
      const supporting = analysis.observations.filter((observation) => trend.observationIds.includes(observation.id));
      if (productionDiscovery) {
        const primary = supporting.flatMap((observation) => {
          if (observation.independence !== "confirmed" || !observation.primarySourceId) return [];
          const source = sourceById.get(observation.primarySourceId);
          return source ? [source] : [];
        });
        return primary.length === supporting.length && corroboratedDemandTrend(primary);
      }
      const publishers = new Set(supporting.flatMap((observation) => {
        if (observation.independence !== "confirmed" || !observation.primarySourceId) return [];
        const publisher = URL.parse(sourceById.get(observation.primarySourceId)?.url ?? "")?.hostname;
        return publisher ? [publisher.replace(/^(www\.|amp\.|m\.)/iu, "")] : [];
      }));
      return publishers.size >= 2 && supporting.some((observation) =>
        observation.sourceIds.some((id) => changeSourceIds.has(id)));
    });
    analysis.evidence.findings = analysis.evidence.findings.filter((finding) =>
      finding.kind !== "interpretation" || (productionDiscovery
        ? corroboratedDemandTrend(finding.sourceIds.flatMap(id => sourceById.get(id) ?? []))
        : !/раст[её]т|снижается|увеличивается|рост |вырос|сократил/iu.test(finding.statement) ||
          finding.sourceIds.some((id) => changeSourceIds.has(id))));
    if (productionDiscovery && !analysis.trends.length && analysis.evidence.sufficiency === "corroborated") {
      analysis.evidence.sufficiency = "limited";
    }
    if (productionDiscovery && !analysis.trends.length) {
      analysis.evidence.findings = analysis.evidence.findings.filter(f => f.kind !== "hypothesis");
      analysis.productTests = analysis.productTests.filter(test => test.sourceIds.every(id => changeSourceIds.has(id)));
    }
    if (analysis.trends.length < before) {
      analysis.limitations.push(productionDiscovery
        ? "Часть трендов исключена. Нужны два независимых сравнения одной категории в сопоставимых физических единицах, за одинаковые периоды и с одинаковым направлением изменения."
        : "Часть предложенных трендов оставлена за пределами отчёта. Для вывода о динамике нужны сравнение во времени и минимум два независимых наблюдения.");
    }
  }
  if (!analysis.evidence.effectReview && measuredEffect) {
    analysis.evidence.effectReview = { from, to, measurements: [] };
  }
  // For an impact question, citations about capabilities alone cannot establish
  // a scored market trend or a claim about an effect observed in the window.
  const missingEffect = analysis.evidence.effectReview &&
    !analysis.evidence.effectReview.measurements.some((item) => item.scope === "in_window");
  if (missingEffect) {
    analysis.trends = [];
    analysis.productTests = [];
    analysis.evidence.findings = analysis.evidence.findings.filter((finding) => finding.kind === "reported_fact");
    if (analysis.evidence.sufficiency === "corroborated") analysis.evidence.sufficiency = "limited";
    analysis.limitations.push("Для вопроса об эффекте тренды, интерпретации и гипотезы требуют измерений с указанной географией и периодом в выбранном окне. Модельные пересказы источников скрыты; проверяйте дословные цитаты.");
  }
  const reportSources = missingEffect ? sources.map((source) => ({
    ...source, summary: source.excerpt ?? "", signal: "Измеренный эффект в заданном периоде не подтверждён.",
  })) : sources;
  const reprints = analysis.observations.reduce((a, o) => a + o.sourceIds.length - 1, 0);
  emit({ type: "stage", stage: "cluster", status: "done", detail: `${analysis.observations.length} наблюдений · ${reprints} перепечаток · ${analysis.trends.length} трендов` });
  emit({ type: "stage", stage: "score", status: "done", detail: analysis.trends.length ? "Trend Score рассчитан программно по 5 компонентам" : "Недостаточно доказательств для трендов" });

  const interpretations = analysis.evidence.findings.filter((f) => f.kind === "interpretation");
  const summary = analysisInterrupted
    ? "Модель не завершила анализ. Собранные публикации доступны в отчёте."
    : analysis.evidence.effectReview
    ? measuredEffectSummary(analysis.evidence.effectReview)
    : russianMarket && analysis.observations.length === 1 && !analysis.trends.length && analysis.productTests.length
      ? "Есть основание для одного эксперимента. Данных для вывода о рыночном тренде пока недостаточно."
    : procurement && !analysis.trends.length && !interpretations.length
      ? purchaseLeads.length
        ? `Найдены карточки закупок (${purchaseLeads.length}). Их можно использовать как зацепки для проверки спроса. Для вывода о динамике нужны сопоставимые закупки за разные периоды. Для выбора ниши сравните предмет, фактические цены и сроки поставки.`
        : "Подходящих карточек закупок среди проверенных публикаций нет. Для выбора ниши нужны данные о том, кто покупает, что закупает и на каких условиях."
    : productionDiscovery && !analysis.trends.length && !interpretations.length
      ? "Подтверждённой динамики спроса на новые категории не найдено. Для выбора продукта нужны продажи или объёмы закупок по категориям за сопоставимые периоды и данные о возможностях производства."
    : interpretations.length
      ? interpretations.slice(0, 3).map((f) => `${f.statement} [${f.sourceIds.join(", ")}]`).join(" ")
      : analysis.evidence.sufficiency === "insufficient"
        ? "Доказательств для содержательного вывода недостаточно."
        : "Доступные цитаты, результаты анализа и ограничения приведены ниже.";
  const researchBase: Research = {
    id: `r_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    createdAt: new Date().toISOString(),
    mode: "live",
    model: `${providerName()} · ${LLM_MODEL()} + ${[...usedProviders].sort().join(", ")}`,
    evidence: analysis.evidence,
    input,
    title: (analysis.title && (!russianMarket || /\p{Script=Cyrillic}/u.test(analysis.title)) ? analysis.title : "") ||
      (russianMarket ? [input.brand, input.market].filter(Boolean).join(" · ") || input.question : [input.brand, input.market].filter(Boolean).join(": ") || input.question),
    executiveSummary: summary,
    searchQueries: queries,
    sources: reportSources,
    observations: analysis.observations,
    trends: analysis.trends.map((t) => ({ ...t, campaigns: [] })),
    ...(russianMarket ? { productTests: analysis.productTests } : {}),
    limitations: [
      ...analysis.limitations,
      ...(procurement && sources.some(isProcurementContext)
        ? ["Общие данные об импорте, промышленности и расходах поставщика оставлены для контекста. По ним нельзя сделать вывод о спросе на конкретный товар."]
        : []),
      ...(analysisInterrupted ? ["Исследование завершилось частичным отчётом из-за сбоя модели. Непроверенные фрагменты не использованы в выводах."] : []),
      ...(!analysisInterrupted && analysis.evidence.sufficiency === "insufficient" ? [russianMarket
        ? "Не найдено пригодных цитат с подтверждённой привязкой к России. Для вывода о рынке нужны российские данные."
        : "Не найдено пригодных цитат. Тренды и гипотезы по этим материалам не формируются."] : []),
      ...(russianMarket && sources.some((s) => s.marketRelevance !== "russia")
        ? ["Зарубежные материалы и публикации с неподтверждённой географией доступны в источниках для справки. Они исключены из доказательств, измерений и скоринга по России."] : []),
      ...(russianMarket && sources.some((s) => s.marketRelevance === "russia" && !isRussianMarketEvidence(s))
        ? ["Для выводов использованы российские цитаты с наблюдаемым числовым результатом. Мнения, прогнозы и материалы без такого результата доступны для справки."] : []),
      ...(enriched.recovered ? [`При повторной проверке модель обработала ранее пропущенные публикации (${enriched.recovered}).`] : []),
      ...(productionDiscovery && sources.some(source => isProductionContext(input, source))
        ? ["Продажи оборудования и выручка услуг доступны для справки. Для оценки спроса использованы данные по товарам."] : []),
      ...(unprocessed ? [`Модель пропустила публикаций при извлечении: ${unprocessed}. Они не подтверждают выводы.`] : []),
      ...(expansion?.attempted ? [`Tavily Extract вернул фрагменты для ${expansion.completed} из ${expansion.attempted} выбранных страниц.`] : []),
      ...(expansion?.sampleAttempted ? [expansion.sampleFound
        ? "Дополнительно извлечена региональная разбивка из той же публикации. Она не доказывает репрезентативность выборки для всей России."
        : "Дополнительное чтение публикации не подтвердило географию выборки."] : []),
      ...(expansion?.advancedAttempted ? [`Расширенное извлечение Tavily: ${expansion.advancedCompleted} из ${expansion.advancedAttempted} страниц; может расходовать дополнительные кредиты.`] : []),
      ...(expansion?.advancedFailed ? ["Расширенное извлечение не удалось; для этой страницы использован фрагмент поиска."] : []),
      ...(expansion?.error ? ["Дополнительное извлечение было недоступно. Анализ использовал фрагменты поиска."] : []),
      ...(sources.some((s) => s.publishedOnPage && (s.publishedOnPage < from || s.publishedOnPage > to))
        ? ["Публикации с датой на странице за пределами окна сохранены для контекста и исключены из доказательств текущих трендов."] : []),
      ...(evidenceSources.some((s) => !s.geography) ? ["Для части цитат не установлена география наблюдения. Применимость к целевому рынку требует проверки."] : []),
      ...(input.brand && !evidenceSources.some((s) => s.evidenceQuote?.toLowerCase().includes(input.brand.toLowerCase())) ? ["В проверенных цитатах нет прямого упоминания указанного бренда."] : []),
      ...(missingContent ? [`У ${missingContent} публикаций нет доступного фрагмента. Они не использованы как доказательства.`] : []),
      ...(failures.length ? [`Не выполнено поисковых запросов: ${failures.length} из ${queries.length}.`] : []),
      ...(sources.some((s) => !s.publishedAt) ? ["У части публикаций поисковый сервис не сообщил дату — она помечена как «не указана»."] : []),
      "Даты публикаций указаны по данным поискового API. Они могут отличаться от дат на страницах и от периода наблюдений.",
      "Источники получены через поисковый API. Краткие содержания составлены моделью по фрагментам публикаций.",
      "Trend Score — внутренняя эвристическая оценка приоритетности, а не измерение роста рынка.",
    ],
    stats: {
      rawResults: all.length, duplicateUrls: duplicates + additionalDuplicates,
      unverifiedDropped: outOfPeriod + additionalOutOfPeriod + enriched.irrelevant + additionalIrrelevant, missingContent,
      ...(followUp ? { followUp } : {}),
      evidenceFunnel: {
        inPeriod: inPeriod.length + additionalInPeriod, missingExcerpt: missingContent,
        considered: capped.length + additionalCandidates, irrelevant: enriched.irrelevant + additionalIrrelevant, quoted: evidenceSources.length,
      },
    },
  };

  if (options.researchOnly) {
    emit({ type: "stage", stage: "creative", status: "done", detail: russianMarket
      ? `${analysis.productTests.length} гипотез для проверки`
      : "Исследовательский режим без рекламных кампаний" });
  } else if (researchBase.trends.length) {
    emit({ type: "stage", stage: "creative", status: "running", detail: `0 из ${researchBase.trends.length} трендов` });
    let cdone = 0;
    const srcById = new Map(sources.map((s) => [s.id, s]));
    researchBase.trends = await Promise.all(
      researchBase.trends.map(async (t) => {
        const tSources = trendSourceIds(researchBase, t).map((id) => srcById.get(id)!).filter(Boolean);
        try {
          const c = await creativeFor(input, t, tSources, context, to);
          return { ...t, overview: c.overview ?? t.overview, productOpportunity: c.productOpportunity, campaigns: [c.campaign] };
        } catch {
          signal?.throwIfAborted();
          return t; // UI offers regeneration for this trend
        } finally {
          cdone++;
          emit({ type: "stage", stage: "creative", status: "running", detail: `${cdone} из ${researchBase.trends.length} трендов` });
        }
      }),
    );
    const failed = researchBase.trends.filter((t) => !t.campaigns.length).length;
    if (failed) researchBase.limitations.push(`Генерация продуктовых гипотез и кампаний не завершена для ${failed} трендов. Её можно повторить отдельно.`);
    emit({ type: "stage", stage: "creative", status: "done", detail: failed ? `Готово; для ${failed} трендов генерацию можно повторить` : "Продуктовые гипотезы и кампании готовы" });
  } else {
    emit({ type: "stage", stage: "creative", status: "done", detail: "Пропущено: нет трендов" });
  }
  emit({ type: "stage", stage: "report", status: "done", detail: "Отчёт сформирован" });
  return researchBase;
}

export async function regenerateCreative(input: ResearchInput, trend: Trend, sources: Source[], signal?: AbortSignal) {
  return creativeFor(input, trend, sources, { signal });
}
