/**
 * Manual source review only. Never import this into a public API route:
 * arbitrary server-side URLs require DNS/IP and redirect defenses.
 *
 * Input in data/: {"sources":[{"url":"https://...","discoveredVia":"...","terms":["..."]}]}
 * Usage: node scripts/audit-source-page.mjs --input=data/pages.json --out=data/pages-reviewed.json
 */
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";

const MAX_SOURCES = 3;
const MAX_BYTES = 2_000_000;
const dataRoot = resolve("data");
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [name, ...value] = arg.replace(/^--/, "").split("=");
  return [name, value.join("=")];
}));
function dataPath(value) {
  const path = resolve(value ?? "");
  if (!path.startsWith(dataRoot + sep) || !value) throw new Error("Input and output must be inside data/");
  return path;
}
function safeUrl(value) {
  const url = URL.parse(value ?? "");
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(local|internal|localhost)$/i.test(url.hostname)) throw new Error("Invalid public HTTPS URL");
  return url.href;
}
function decodeEntities(value) {
  return value.replace(/&#(x[0-9a-f]+|\d+);/gi, (_, code) => {
    const n = code[0].toLowerCase() === "x" ? Number.parseInt(code.slice(1), 16) : Number(code);
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ";
  }).replace(/&(?:nbsp|amp|lt|gt|quot|apos);/gi, (s) =>
    ({ "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" })[s.toLowerCase()] ?? s);
}
function visibleText(html) {
  return decodeEntities(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")).replace(/\s+/gu, " ").trim();
}
async function boundedBody(response) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new Error("Page exceeds byte limit");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}
const input = JSON.parse(await readFile(dataPath(args.input), "utf8"));
if (!Array.isArray(input.sources) || input.sources.length < 1 || input.sources.length > MAX_SOURCES)
  throw new Error("Expected 1–3 sources");
const out = { kind: "manual-direct-page-review", retrievedAt: new Date().toISOString(), sources: [] };
for (const source of input.sources) {
  const url = safeUrl(source.url);
  const terms = source.terms;
  if (!Array.isArray(terms) || terms.length < 1 || terms.length > 8 ||
    terms.some((term) => typeof term !== "string" || !term.trim() || term.length > 80))
    throw new Error("Expected 1–8 short search terms");
  const record = { url, discoveredVia: String(source.discoveredVia ?? "manual review").slice(0, 120) };
  try {
    const response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000) });
    const type = response.headers.get("content-type") ?? "";
    record.httpStatus = response.status;
    if (!response.ok || !/^(?:text\/html|text\/plain)/i.test(type)) throw new Error("Page unavailable as text");
    const body = await boundedBody(response);
    const html = body.toString("utf8");
    const text = visibleText(html);
    record.bytes = body.length;
    record.sha256 = createHash("sha256").update(body).digest("hex");
    record.title = decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim() ?? "").slice(0, 180);
    record.matches = terms.map((term) => {
      const at = text.toLowerCase().indexOf(term.toLowerCase());
      return { term, found: at >= 0, excerpt: at < 0 ? "" : text.slice(Math.max(0, at - 90), at + term.length + 240) };
    });
  } catch (error) {
    record.error = error instanceof Error ? error.message : String(error);
  }
  out.sources.push(record);
}
await writeFile(dataPath(args.out), JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
console.log(JSON.stringify({ kind: out.kind, sources: out.sources.map(({ url, httpStatus, error, matches }) => ({
  url, httpStatus, error, matches: matches?.map(({ term, found }) => ({ term, found })),
})) }));
