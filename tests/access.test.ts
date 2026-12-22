import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { POST as research } from "../app/api/research/route";
import { POST as campaign } from "../app/api/campaign/route";
import { GET as status } from "../app/api/status/route";
import { acquireCampaign, acquireResearch, clientIp, corsHeaders } from "../lib/guard";
import { liveAccess, readLiveRequest } from "../lib/live";
import { hasLlmConfig } from "../lib/llm";

const code = randomBytes(32).toString("hex");

test("Model connection requires HTTPS outside loopback and rejects credentials in URLs", () => {
  process.env.LLM_MODEL = "local-model";
  for (const [url, accepted] of [
    ["https://model.example.org/v1", true], ["http://localhost:9000/v1", true],
    ["http://model.example.org/v1", false], ["https://name@model.example.org/v1", false],
  ] as const) {
    process.env.LLM_BASE_URL = url;
    assert.equal(hasLlmConfig(), accepted);
  }
  delete process.env.LLM_BASE_URL;
});

function request(value?: string, body = "{}") {
  return new Request("https://example.org/api/research", {
    method: "POST", headers: { "Content-Type": "application/json", ...(value ? { Authorization: "Bearer " + value } : {}) }, body,
  });
}
beforeEach(() => {
  Object.assign(process.env, { NODE_ENV: "production", LIVE_ACCESS_TOKEN: code, TRUST_PROXY: "0" });
});

test("Production fails closed without a distinct owner credential on both spending routes", async () => {
  delete process.env.LIVE_ACCESS_TOKEN;
  const state = await status(request()).json();
  assert.equal(state.available, false);
  assert.equal(state.reason, "live_disabled");
  for (const route of [research, campaign]) {
    const response = await route(request());
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, "LIVE_DISABLED");
  }
  process.env.LIVE_ACCESS_TOKEN = "short";
  assert.equal(liveAccess(), "disabled");
  process.env.LLM_API_KEY = process.env.LIVE_ACCESS_TOKEN = code;
  assert.equal(liveAccess(), "disabled");
  delete process.env.LLM_API_KEY;
});

test("Missing or incorrect codes are refused before reading the body, even if it is invalid", async () => {
  const state = await status(request()).json();
  assert.equal(state.accessRequired, true);
  assert.ok(!JSON.stringify(state).includes(code));
  for (const route of [research, campaign]) {
    for (const value of [undefined, randomBytes(32).toString("hex")]) {
      const req = request(value, "not json");
      const response = await route(req);
      assert.equal(req.bodyUsed, false);
      assert.equal(response.status, 401);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.ok(!(await response.text()).includes(code));
    }
    assert.equal((await route(request(code))).status, 400, "authorized requests still require a valid schema");
  }
});

test("Request size is bounded with and without a Content-Length header", async () => {
  const req = request(code);
  req.headers.set("content-length", "999");
  const response = await readLiveRequest(req, 5);
  assert.ok(response instanceof Response && response.status === 413);
  assert.equal(req.bodyUsed, false);
  const bytes = await readLiveRequest(request(code, JSON.stringify("💡💡")), 5);
  assert.ok(bytes instanceof Response && bytes.status === 413);
  const valid = await readLiveRequest(request(code), 5);
  assert.deepEqual(valid, { body: {} });
  const wrongType = request(code);
  wrongType.headers.delete("content-type");
  assert.equal((await research(wrongType)).status, 415);
});

test("Production CORS is explicit and forwarded addresses are opt-in", () => {
  process.env.ALLOWED_ORIGINS = "https://app.example.org";
  const req = request();
  req.headers.set("origin", "http://localhost:3000");
  assert.equal(corsHeaders(req)["Access-Control-Allow-Origin"], undefined);
  req.headers.set("origin", "https://app.example.org");
  assert.match(corsHeaders(req)["Access-Control-Allow-Headers"], /Authorization/);
  req.headers.set("x-forwarded-for", "198.51.100.1, 192.0.2.1");
  assert.equal(clientIp(req), "shared");
  process.env.TRUST_PROXY = "1";
  assert.equal(clientIp(req), "192.0.2.1");
});

test("Campaigns share concurrency with research and respect an independent daily cap", () => {
  process.env.MAX_CONCURRENT_RESEARCH = "1";
  process.env.CAMPAIGN_DAILY_BUDGET = "1";
  const first = acquireCampaign("test");
  assert.ok(first.ok);
  const blocked = acquireResearch("test");
  assert.ok(!blocked.ok && blocked.code === "BUSY");
  first.release();
  first.release();
  const next = acquireCampaign("another");
  assert.ok(!next.ok && next.code === "BUDGET");
  const allowed = acquireResearch("test");
  assert.ok(allowed.ok);
  allowed.release();
  process.env.RESEARCH_DAILY_BUDGET = "0";
  const paused = acquireResearch("another");
  assert.ok(!paused.ok && paused.code === "BUDGET");
});
