/**
 * Where the research API lives. Empty = same origin (Vercel / `next start`).
 * The GitHub Pages build sets NEXT_PUBLIC_API_BASE to the public backend (e.g. https://trendwatcher.vercel.app).
 */
export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE ?? "").replace(/\/+$/, "");
export const IS_STATIC = process.env.NEXT_PUBLIC_STATIC_DEMO === "1";
export const HAS_BACKEND = !IS_STATIC || API_BASE !== "";
export const apiUrl = (path: string) => `${API_BASE}${path}`;

export function liveHeaders(code: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (code.trim()) {
    const url = new URL(apiUrl("/api/research"), window.location.href);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      throw new Error("Для передачи кода доступа требуется HTTPS.");
    headers.Authorization = "Bearer " + code.trim();
  }
  return headers;
}

export interface ServiceStatus {
  providerCheck?: "not_checked";
  available: boolean;
  accessRequired?: boolean;
  reason: "live_disabled" | "not_configured" | "budget_exhausted" | "unreachable" | "no_backend" | null;
  provider: string | null;
  limits?: { researchPerHour: number; remainingToday: number };
}

export async function fetchStatus(): Promise<ServiceStatus> {
  if (!HAS_BACKEND) return { available: false, reason: "no_backend", provider: null };
  try {
    const r = await fetch(apiUrl("/api/status"), { cache: "no-store", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return { available: false, reason: "unreachable", provider: null };
    const status = (await r.json()) as ServiceStatus | null;
    if (typeof status?.available === "boolean") return status;
    return { available: false, reason: "unreachable", provider: null };
  } catch {
    return { available: false, reason: "unreachable", provider: null };
  }
}

export const STATUS_TEXT: Record<NonNullable<ServiceStatus["reason"]>, string> = {
  live_disabled: "Сервер работает в режиме демо. Владелец не включил живые исследования.",
  not_configured: "Реальный поиск недоступен: владелец не завершил настройку поиска или модели на сервере",
  budget_exhausted: "Дневной лимит исследований публичной версии исчерпан",
  unreachable: "Реальный поиск недоступен: сервер исследований не отвечает",
  no_backend: "Реальный поиск недоступен: эта сборка не подключена к серверу исследований",
};
