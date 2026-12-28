"use client";
import { researchHref } from "@/lib/routes";
import { findResearchExample } from "@/lib/research-example";
import { challengeInput } from "@/lib/challenge-case";
import { RUSSIA } from "@/lib/russia-market";
import { HAS_BACKEND, STATUS_TEXT, apiUrl, fetchStatus, liveHeaders, type ServiceStatus } from "@/lib/api";
import { LiveAccess } from "@/components/LiveAccess";
import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check, CircleDashed, FlaskConical, Loader2, Play, Sparkles, X } from "lucide-react";
import { Button, Card, Field, LinkButton, PageSkeleton, Segmented, inputCls } from "@/components/ui";
import { cn } from "@/lib/cn";
import { buildDemoResearch } from "@/lib/demo";
import { store } from "@/lib/store";
import { PERIODS, ResearchInputSchema, ResearchSchema, type ResearchEvent, type StageId } from "@/lib/types";

const PRESETS: { name: string; market: string; questions: string[] }[] = [
  { name: "Pet Care", market: "Корма для домашних животных (собаки)", questions: ["Какие изменения в выборе кормов открывают новые возможности для бренда?", "Как меняются ожидания владельцев к составу и пользе кормов для собак?"] },
  { name: "Beauty & Cosmetics", market: "Уходовая косметика для лица", questions: ["Какие изменения в ритуалах ухода за кожей бренд может использовать в продукте и коммуникации?", "Как потребители реагируют на «клинические» claims в масс-маркете?"] },
  { name: "Food & Beverage", market: "Функциональные напитки", questions: ["Какие сдвиги в потреблении функциональных напитков открывают новые продуктовые ниши?", "Как меняется отношение к сахару и подсластителям у молодой аудитории?"] },
  { name: "Fashion", market: "Повседневная одежда и спортивный стиль", questions: ["Как ресейл и вторичный рынок меняют покупательское поведение в одежде?", "Какие культурные тренды влияют на выбор спортивной одежды?"] },
  { name: "Consumer Electronics", market: "Носимые устройства и умные часы", questions: ["Какие сценарии использования носимых устройств растут быстрее всего?", "Как потребители воспринимают AI-функции в гаджетах?"] },
  { name: "FinTech", market: "Мобильный банкинг и цифровые финансы", questions: ["Как меняется отношение молодёжи к накоплениям и инвестициям?", "Какие ожидания к финансовым приложениям формируются у пользователей?"] },
  { name: "E-commerce", market: "Онлайн-ритейл и маркетплейсы", questions: ["Как social commerce меняет путь покупателя?", "Какие ожидания к доставке и возвратам становятся нормой?"] },
];

const STAGES: { id: StageId; label: string; hint: string }[] = [
  { id: "plan", label: "Поисковая стратегия", hint: "До шести запросов с учётом задачи, рынка и географии" },
  { id: "search", label: "Сбор публикаций", hint: "Ссылки только из результатов веб-поиска" },
  { id: "extract", label: "Извлечение и классификация", hint: "Фрагменты и дословные цитаты доступных публикаций" },
  { id: "cluster", label: "Кластеризация и перепечатки", hint: "Публикации → независимые наблюдения → тренды" },
  { id: "score", label: "Проверка доказательств и скоринг", hint: "5 компонентов, итог рассчитывается программно" },
  { id: "creative", label: "Продуктовые гипотезы", hint: "Варианты проверки роста продукта" },
  { id: "report", label: "Формирование отчёта", hint: "Сохранение результата в истории" },
];

type StageState = Record<StageId, { status: "idle" | "running" | "done" | "error"; detail?: string }>;
const initialStages = (): StageState => ({ plan: { status: "idle" }, search: { status: "idle" }, extract: { status: "idle" }, cluster: { status: "idle" }, score: { status: "idle" }, creative: { status: "idle" }, report: { status: "idle" } });

export default function ResearchStudio() {
  return <Suspense fallback={<PageSkeleton />}><StudioForm /></Suspense>;
}

const blankInput = { market: "", brand: "", brandDescription: "", geography: RUSSIA, periodDays: 180 as (typeof PERIODS)[number], question: "", audience: "" };

function StudioForm() {
  const from = useSearchParams().get("from");
  const challenge = useSearchParams().get("case") === "challenge" && !from;
  const router = useRouter();
  const [form, setForm] = useState<typeof blankInput & { targetAction?: string }>(blankInput);
  const [preset, setPreset] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const [stages, setStages] = useState<StageState>(initialStages);
  const [failure, setFailure] = useState<{ code: string; message: string } | null>(null);
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [code, setCode] = useState("");
  const protectedLive = status?.accessRequired || failure?.code === "ACCESS_REQUIRED";
  const abortRef = useRef<AbortController | null>(null);

  const [revision, setRevision] = useState<"ready" | "example" | "missing" | null>(null);
  useEffect(() => {
    const example = from ? findResearchExample(from) : null;
    const previous = example ?? (from ? store.get(from) : null);
    setForm(previous ? { ...previous.input, geography: RUSSIA } : challenge ? challengeInput : blankInput);
    setPreset(null);
    setRevision(!from ? null : example ? "example" : previous ? "ready" : "missing");
  }, [from, challenge]);

  const activity = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if ((running || failure) && window.matchMedia("(max-width: 1023px)").matches)
      activity.current?.scrollIntoView({ block: "nearest" });
  }, [running, failure]);

  const refreshStatus = () => fetchStatus().then(setStatus);
  useEffect(() => {
    refreshStatus();
  }, []);

  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));
  const questions = PRESETS.find((p) => p.name === preset)?.questions ?? [
    "Какие проблемы пользователей подтверждают независимые исследования?",
    "Какие продуктовые инновации набирают популярность в этой категории?",
  ];

  function applyPreset(p: (typeof PRESETS)[number]) {
    setPreset(p.name);
    setForm((f) => ({ ...f, market: p.market, targetAction: "" }));
  }

  function runDemo() {
    const r = buildDemoResearch();
    store.save(r);
    router.push(researchHref(r.id));
  }

  async function run() {
    setFailure(null);
    const parsed = ResearchInputSchema.safeParse(form);
    if (!parsed.success) {
      setErrors(parsed.error.issues.map((i) => i.message));
      return;
    }
    setErrors([]);
    if (running) return; // no double submit
    if (!HAS_BACKEND) {
      setFailure({ code: "NO_BACKEND", message: STATUS_TEXT.no_backend });
      return;
    }
    setRunning(true);
    setStages(initialStages());
    const ac = new AbortController();
    abortRef.current = ac;
    const deadline = AbortSignal.timeout(285_000);
    try {
      const res = await fetch(apiUrl("/api/research"), { method: "POST", redirect: "error", headers: liveHeaders(code), body: JSON.stringify(parsed.data), signal: AbortSignal.any([ac.signal, deadline]) });
      if (!res.ok || !res.body) {
        const e = await res.json().catch(() => ({ code: "HTTP", message: `Сервер исследований вернул ошибку (${res.status}).` }));
        setFailure(e);
        refreshStatus();
        return;
      }
      if (!res.headers.get("content-type")?.startsWith("application/x-ndjson")) {
        setFailure({ code: "STREAM", message: "Сервер исследований вернул ответ в неизвестном формате." });
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as ResearchEvent;
          if (ev.type === "ping") continue;
          if (ev.type === "stage") setStages((s) => ({ ...s, [ev.stage]: { status: ev.status, detail: ev.detail } }));
          else if (ev.type === "error") {
            setStages((s) => {
              const n = { ...s };
              (Object.keys(n) as StageId[]).forEach((k) => n[k].status === "running" && (n[k] = { ...n[k], status: "error" }));
              return n;
            });
            setFailure({ code: ev.code, message: ev.message });
            refreshStatus();
            return;
          } else if (ev.type === "result") {
            const report = ResearchSchema.safeParse(ev.research);
            if (!report.success || report.data.mode !== "live") {
              setFailure({ code: "STREAM", message: "Сервер не вернул корректный отчёт по реальным источникам." });
              return;
            }
            const saved = store.save(report.data);
            setStages((st) => ({ ...st, report: { status: "done", detail: saved ? "Отчёт сохранён в истории" : "Отчёт доступен до обновления страницы" } }));
            router.push(researchHref(report.data.id));
            refreshStatus();
            return;
          }
        }
      }
      setFailure({ code: "STREAM", message: "Соединение прервано до завершения исследования." });
    } catch (e) {
      if (deadline.aborted) setFailure({ code: "TIMEOUT", message: "Сервер не завершил исследование вовремя. Сузьте вопрос и повторите запуск." });
      else if (ac.signal.aborted) setFailure({ code: "CANCELLED", message: "Исследование отменено. Параметры формы сохранены — можно запустить снова." });
      else if (e instanceof SyntaxError) setFailure({ code: "STREAM", message: "Получен некорректный ответ сервера исследований." });
      else setFailure({ code: "NETWORK", message: "Соединение с сервером исследований прервано. Параметры формы сохранены — повторите запуск." });
    } finally {
      ac.abort();
      abortRef.current = null;
      setRunning(false);
    }
  }

  const showProgress = running || (!!failure && Object.values(stages).some((s) => s.status !== "idle"));

  return (
    <div>
      <header className="mb-8 flex animate-fade-up flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-serif text-3xl font-semibold ">Новое исследование</h1>
          <p className="mt-2 max-w-2xl text-base text-ink-3">Исследуем российский рынок. Если нужен конкретный регион, укажите его в вопросе.</p>
          {!challenge && !from && <LinkButton href="/new?case=challenge" size="sm" className="mt-3">Заполнить на примере Challenge</LinkButton>}
        </div>
        <div role="status" className={cn("flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-xs", status?.available ? "border-accent/30 bg-accent-soft text-accent-ink" : status ? "border-amber/30 bg-amber-soft text-amber" : "border-line-2 bg-surface text-ink-3")}>
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", status === null ? "bg-ink-4" : status.available ? "bg-accent" : "bg-amber")} />
          <span>
            {status === null
              ? "Проверка сервиса исследований…"
              : status.available
                ? `Провайдеры настроены · ${status.provider}${status.limits ? ` · лимит ${status.limits.researchPerHour}/час` : ""}`
                : STATUS_TEXT[status.reason ?? "unreachable"]}
          </span>
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-[1fr_340px] [&>*]:min-w-0">
        <Card className="p-5 sm:p-6">
          <fieldset disabled={running} className="min-w-0 space-y-5">
            {revision && (
              <p role="status" className="rounded-lg bg-paper p-3 text-sm text-ink-2">
                {revision === "example" ? "Параметры взяты из проверенного примера. Адаптируйте вопрос для российского рынка."
                  : revision === "ready" ? "Параметры взяты из истории. При запуске вы получите новый отчёт, исходный сохранится."
                  : "Исходное исследование недоступно в этом браузере."}
              </p>
            )}
            <Field label="Исследовательский вопрос">
              <textarea required maxLength={1000} className={cn(inputCls, "min-h-[110px] resize-y text-md")} value={form.question} onChange={(e) => set("question", e.target.value)} placeholder="Какие трудности студентов при поиске первой работы в России поможет решить карьерный ассистент?" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Рынок или индустрия" optional>
                <input maxLength={200} className={inputCls} value={form.market} onChange={(e) => { setPreset(null); set("market", e.target.value); }} placeholder="HRTech, розница, энергетика" />
              </Field>
              <Field label="Бренд" optional>
                <input maxLength={120} className={inputCls} value={form.brand} onChange={(e) => set("brand", e.target.value)} placeholder="Название компании или продукта" />
              </Field>
              <Field label="Период" group>
                <Segmented label="Период исследования" className="[&>button]:px-1" value={form.periodDays} onChange={(v) => set("periodDays", v)}
                  options={PERIODS.map((p) => ({ value: p, label: `${p} дн.` }))} />
              </Field>
            </div>
            <details className="rounded-lg border border-line open:bg-paper/40" open={Boolean(challenge || (revision && (form.brandDescription || form.audience || form.targetAction))) || undefined}>
              <summary className="cursor-pointer px-4 py-3 text-sm font-medium">Аудитория, цель и контекст</summary>
              <div className="space-y-4 px-4 pb-4">
                <Field label="Целевая аудитория" optional>
                  <input maxLength={500} className={inputCls} value={form.audience} onChange={(e) => set("audience", e.target.value)} placeholder="Например, рекрутеры в крупных компаниях" />
                </Field>
                <Field label="Какое действие пользователя важно для продукта?" optional>
                  <input maxLength={180} className={inputCls} value={form.targetAction ?? ""} onChange={(e) => set("targetAction", e.target.value)} placeholder="Пользователь оформил заказ" />
                  <p className="mt-1 text-xs text-ink-3">Укажите действие, доступное и в текущей версии. По нему сравним две группы.</p>
                </Field>
                <Field label="Позиционирование бренда" optional>
                  <textarea maxLength={1000} className={cn(inputCls, "min-h-[64px] resize-y")} value={form.brandDescription} onChange={(e) => set("brandDescription", e.target.value)} placeholder="Что важно учесть при анализе бренда" />
                </Field>
              </div>
            </details>
            <details className="rounded-lg border border-line">
              <summary className="cursor-pointer px-4 py-3 text-sm font-medium">Примеры рынков и вопросов</summary>
              <div className="flex flex-wrap gap-2 px-4 pb-4">
                {PRESETS.map((p) => (
                  <button key={p.name} type="button" aria-pressed={preset === p.name} onClick={() => applyPreset(p)} className={cn("pressable rounded-full border px-3 py-1 text-sm", preset === p.name ? "border-ink bg-ink text-white" : "border-line-2 bg-surface text-ink-2 hover:border-ink-4")}>
                    {p.name}
                  </button>
                ))}
                {questions.map((q) => (
                  <button key={q} type="button" onClick={() => set("question", q)} className="w-full rounded-md border border-dashed border-line-2 px-3 py-2 text-left text-sm text-ink-3 hover:bg-accent-soft">{q}</button>
                ))}
              </div>
            </details>
          </fieldset>

          {errors.length > 0 && (
            <div role="alert" className="mt-5 animate-fade-in rounded-lg border border-rose/30 bg-rose-soft px-4 py-3 text-sm text-rose">
              {errors.map((e) => <div key={e}>• {e}</div>)}
            </div>
          )}

          {protectedLive && <LiveAccess value={code} onChange={setCode} />}
          <div className="mt-6 grid gap-2 border-t border-line pt-5 sm:flex sm:flex-wrap sm:items-center sm:gap-3">
            <Button variant="primary" size="lg" onClick={run} loading={running} disabled={status?.reason === "live_disabled" || (!!protectedLive && !code.trim())}>
              {!running && <Play className="h-4 w-4" />} Запустить исследование
            </Button>
            {running ? (
              <Button variant="ghost" onClick={() => abortRef.current?.abort()}>
                <X className="h-4 w-4" /> Отменить
              </Button>
            ) : (
              <Button variant="secondary" size="lg" onClick={runDemo}>
                <FlaskConical className="h-4 w-4" /> Синтетическое демо
              </Button>
            )}
          </div>
        </Card>

        <div ref={activity} className="scroll-mt-20 space-y-4">
          {failure && (
            <Card role="alert" className="animate-scale-in border-rose/30 p-5">
              <div className="flex items-start gap-3">
                <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-rose" />
                <div>
                  <div className="font-medium text-ink">{["NO_API_KEY", "LLM_CONFIG", "NOT_CONFIGURED", "UNREACHABLE", "NO_BACKEND"].includes(failure.code) ? "Реальный поиск недоступен" : failure.code === "NO_RESULTS" ? "Ничего не найдено" : ["RATE_LIMIT", "BUDGET", "BUSY", "QUOTA", "BUDGET_EXHAUSTED"].includes(failure.code) ? "Достигнут лимит" : failure.code === "CANCELLED" ? "Исследование отменено" : "Исследование не завершено"}</div>
                  <p className="mt-1 text-sm text-ink-3">{failure.message}</p>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button size="sm" onClick={runDemo}><FlaskConical className="h-3.5 w-3.5" /> Открыть демо (синтетические данные)</Button>
                    {!["NO_API_KEY", "NOT_CONFIGURED", "NO_BACKEND", "BUDGET", "BUDGET_EXHAUSTED"].includes(failure.code) && <Button size="sm" variant="primary" onClick={run}>Повторить</Button>}
                  </div>
                </div>
              </div>
            </Card>
          )}
          {showProgress ? (
            <Card className="p-5">
              <div className="mb-4 flex flex-wrap items-center gap-2 text-base font-medium"><Sparkles className="h-4 w-4 text-accent" /> Ход исследования <span className="ml-auto text-sm tabular text-ink-3">{Object.values(stages).filter((s) => s.status === "done").length} / {STAGES.length}</span></div>
              <ol className="space-y-4" aria-live="polite">
                {STAGES.map((s) => {
                  const st = stages[s.id];
                  return (
                    <li key={s.id} className="flex gap-3">
                      <span key={st.status} className="mt-0.5 animate-scale-in">
                        {st.status === "done" ? <Check className="h-4 w-4 text-accent" /> : st.status === "running" ? <Loader2 className="h-4 w-4 animate-spin text-cobalt" /> : st.status === "error" ? <X className="h-4 w-4 text-rose" /> : <CircleDashed className="h-4 w-4 text-ink-4" />}
                      </span>
                      <div>
                        <div className={cn("text-sm", st.status === "idle" ? "text-ink-4" : "text-ink")}>{s.label}</div>
                        <div className="text-xs text-ink-4">{st.detail ?? s.hint}</div>
                      </div>
                    </li>
                  );
                })}
              </ol>
              {running && <p className="mt-4 border-t border-line pt-3 text-xs text-ink-4">Этапы обновляются по мере выполнения. Оставьте вкладку открытой, пока формируется отчёт.</p>}
            </Card>
          ) : (
            <Card className="p-5">
              <div className="mb-3 text-base font-medium">Как работает исследование</div>
              <ol className="space-y-3">
                {STAGES.map((s, i) => (
                  <li key={s.id} className="flex gap-3 text-sm">
                    <span className="grid h-5 w-5 shrink-0 place-items-center rounded-full bg-paper-2 text-micro font-semibold text-ink-3">{i + 1}</span>
                    <div><div className="text-ink-2">{s.label}</div><div className="text-xs text-ink-4">{s.hint}</div></div>
                  </li>
                ))}
              </ol>
            </Card>
          )}
          <p className="px-1 text-xs leading-relaxed text-ink-4">Trend Score — внутренняя эвристическая оценка приоритетности, а не объективный показатель роста рынка. Статус доказательности показывается отдельно.</p>
        </div>
      </div>
    </div>
  );
}
