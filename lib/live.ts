import "server-only";
import { timingSafeEqual } from "node:crypto";
import { corsHeaders } from "./guard";

const token = () => process.env.LIVE_ACCESS_TOKEN?.trim() ?? "";

/** Production is demo-only until a separate application credential is configured. */
export function liveAccess() {
  const value = token();
  if (!value && process.env.NODE_ENV !== "production") return "local";
  if (!/^[a-zA-Z0-9_-]{32,128}$/.test(value)) return "disabled";
  if ([process.env.LLM_API_KEY, process.env.EXA_API_KEY, process.env.TAVILY_API_KEY].includes(value)) return "disabled";
  return "protected";
}

function authorized(req: Request) {
  const expected = Buffer.from("Bearer " + token());
  const received = Buffer.from(req.headers.get("authorization") ?? "");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

/** Authorize before reading a possibly chunked body, parsing JSON or consuming quota. */
export async function readLiveRequest(req: Request, maxBytes: number): Promise<{ body: unknown } | Response> {
  const fail = (status: number, code: string, message: string) =>
    Response.json({ code, message }, { status, headers: { ...corsHeaders(req), "Cache-Control": "no-store" } });
  const mode = liveAccess();
  if (mode === "disabled") return fail(503, "LIVE_DISABLED", "Владелец сервера не подключил доступ к живым запросам. Демо доступно без кода.");
  if (mode === "protected" && !authorized(req)) return fail(401, "ACCESS_REQUIRED", "Введите действующий код доступа к исследованиям.");
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return fail(415, "INVALID_INPUT", "Требуется JSON.");
  const large = () => fail(413, "BODY_TOO_LARGE", "Запрос слишком большой. Сократите объём переданных данных.");
  if (Number(req.headers.get("content-length")) > maxBytes) return large();
  const invalid = () => fail(400, "INVALID_INPUT", "Не удалось прочитать запрос.");
  if (!req.body) return invalid();
  const reader = req.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        void reader.cancel().catch(() => {});
        return large();
      }
      json += decoder.decode(value, { stream: true });
    }
    return { body: JSON.parse(json + decoder.decode()) };
  } catch {
    return invalid();
  } finally {
    reader.releaseLock();
  }
}
