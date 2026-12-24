import "server-only";
import { isIP } from "node:net";

// Secondary per-process limits. The provider account is the authoritative spending cap.
const num = (k: string, d: number) => {
  const v = process.env[k]?.trim();
  return v && Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : d;
};
export const LIMITS = {
  researchPerHour: () => num("RESEARCH_PER_IP_PER_HOUR", 3),
  researchPerDay: () => num("RESEARCH_DAILY_BUDGET", 40),
  campaignPerHour: () => num("CAMPAIGN_PER_IP_PER_HOUR", 12),
  campaignPerDay: () => num("CAMPAIGN_DAILY_BUDGET", 24),
  concurrent: () => num("MAX_CONCURRENT_RESEARCH", 2),
};

const hits = new Map<string, number[]>();
const utcDay = () => new Date().toISOString().slice(0, 10);
let day = utcDay();
let counts = { research: 0, campaign: 0 };
let running = 0;

export function clientIp(req: Request): string {
  // Enable only when the trusted edge appends the connecting client and the app cannot be reached directly.
  const address = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return process.env.TRUST_PROXY === "1" && address && isIP(address) ? address : "shared";
}

function take(key: string, limit: number, windowMs: number) {
  const now = Date.now();
  const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) {
    return { ok: false, retryAfterSec: Math.ceil((windowMs - (now - (arr[0] ?? now))) / 1000) };
  }
  arr.push(now);
  hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < windowMs)) hits.delete(k);
  return { ok: true, retryAfterSec: 0 };
}

export type GuardResult = { ok: true; release: () => void } | { ok: false; code: string; message: string; status: number; retryAfterSec?: number };

function acquire(kind: keyof typeof counts, ip: string): GuardResult {
  const today = utcDay();
  if (today !== day) {
    day = today;
    counts = { research: 0, campaign: 0 };
  }
  const research = kind === "research";
  const daily = research ? LIMITS.researchPerDay() : LIMITS.campaignPerDay();
  if (counts[kind] >= daily)
    return { ok: false, code: "BUDGET", status: 429, message: "Дневной лимит исчерпан. Попробуйте завтра или откройте демо." };
  if (running >= LIMITS.concurrent())
    return { ok: false, code: "BUSY", status: 429, retryAfterSec: 60, message: "Сервер занят. Повторите через минуту." };
  const r = take(kind + ":" + ip, research ? LIMITS.researchPerHour() : LIMITS.campaignPerHour(), 3600_000);
  if (!r.ok)
    return { ok: false, code: "RATE_LIMIT", status: 429, retryAfterSec: r.retryAfterSec, message: `Часовой лимит исчерпан. Повторите через ${Math.ceil(r.retryAfterSec / 60)} мин.` };
  counts[kind]++;
  running++;
  let released = false;
  return { ok: true, release: () => { if (!released) { released = true; running--; } } };
}

export const acquireResearch = (ip: string) => acquire("research", ip);
export const acquireCampaign = (ip: string) => acquire("campaign", ip);

export function publicLimits() {
  return { researchPerHour: LIMITS.researchPerHour(), remainingToday: Math.max(0, LIMITS.researchPerDay() - (utcDay() === day ? counts.research : 0)) };
}

export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  const allowed = process.env.ALLOWED_ORIGINS?.split(",").map((s) => s.trim()) ?? [];
  const base: Record<string, string> = { Vary: "Origin", "Cache-Control": "no-store" };
  if (origin && (allowed.includes(origin) || (process.env.NODE_ENV !== "production" && /^http:\/\/localhost(:\d+)?$/.test(origin)))) {
    base["Access-Control-Allow-Origin"] = origin;
    base["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    base["Access-Control-Allow-Headers"] = "Content-Type, Authorization";
    base["Access-Control-Max-Age"] = "86400";
  }
  return base;
}
export const preflight = (req: Request) => new Response(null, { status: 204, headers: corsHeaders(req) });
