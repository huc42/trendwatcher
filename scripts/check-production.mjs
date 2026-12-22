// Smoke-test the built standalone API without access to any provider credentials.
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";

async function check(code) {
  const host = "127.0.0.1";
  const portFinder = createServer().listen(0, host);
  await once(portFinder, "listening");
  const port = String(portFinder.address().port);
  await new Promise((resolve) => portFinder.close(resolve));
  const base = `http://${host}:${port}`;
  const server = spawn(process.execPath, ["scripts/start.mjs"], {
    env: { BIND_HOST: host, PORT: port, LIVE_ACCESS_TOKEN: code, TAVILY_API_KEY: "", EXA_API_KEY: "", LLM_API_KEY: "" },
    stdio: "ignore",
  });
  const exited = once(server, "exit");
  const get = (path, opts) => fetch(base + path, { ...opts, redirect: "error", signal: AbortSignal.timeout(5000) });
  try {
    let response;
    for (let i = 0; i < 80 && !response && server.exitCode === null; i++) {
      try { response = await get("/api/status"); } catch { await wait(125); }
    }
    assert.ok(response?.ok, "Build the standalone app with npm run build first");
    const status = await response.json();
    assert.equal(status.accessRequired, Boolean(code));
    assert.equal(status.available, false);
    assert.equal(status.reason, code ? "not_configured" : "live_disabled");
    assert.equal(status.providerCheck, "not_checked");
    assert.ok((await get("/new")).ok);
    for (const route of ["/api/research", "/api/campaign"]) {
      const post = (value) => get(route, {
        method: "POST", body: "{}",
        headers: { "Content-Type": "application/json", ...(value ? { Authorization: "Bearer " + value } : {}) },
      });
      assert.equal((await post()).status, code ? 401 : 503);
      if (code) {
        assert.equal((await post(randomBytes(32).toString("hex"))).status, 401);
        const authorized = await post(code);
        assert.equal(authorized.status, 400); // authorized, deliberately invalid input
        assert.ok(!(await authorized.text()).includes(code));
      }
    }
    console.log("Standalone HTTP smoke passed", code ? "protected" : "demo-only");
  } finally {
    server.kill("SIGTERM");
    await exited;
  }
}

await check("");
await check(randomBytes(32).toString("hex"));
