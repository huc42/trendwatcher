import { NextResponse } from "next/server";
import { hasLlmKey, hasLlmConfig, providerName } from "@/lib/llm";
import { configuredSearchProviders } from "@/lib/search";
import { corsHeaders, preflight, publicLimits } from "@/lib/guard";
import { liveAccess } from "@/lib/live";

export const dynamic = "force-dynamic";

/** Configuration and local budget only. This endpoint makes no provider requests. */
export function GET(req: Request) {
  const providers = (() => {
    try { return configuredSearchProviders(); } catch { return []; }
  })();
  const search = providers.length > 0;
  const llm = hasLlmKey() && hasLlmConfig();
  const limits = publicLimits();
  const access = liveAccess();
  const reason = access === "disabled" ? "live_disabled" : !search || !llm ? "not_configured" : limits.remainingToday <= 0 ? "budget_exhausted" : null;
  return NextResponse.json(
    { available: reason === null, accessRequired: access === "protected", reason, search, llm, providerCheck: "not_checked", provider: llm ? `${providerName()} · ${providers.map((p) => p.label).join(" → ")}` : null, limits },
    { headers: { ...corsHeaders(req), "Cache-Control": "no-store" } },
  );
}
export const OPTIONS = preflight;
