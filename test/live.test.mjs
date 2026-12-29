// Drives a real Tandem without a window, in its own temporary home, so it never
// touches a Tandem you have open.
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cli = path.join(root, "cli", "tandem-browser.mjs");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-test-"));
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, "c"), XDG_RUNTIME_DIR: path.join(home, "r") };
for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "APPIMAGE", "ELECTRON_RUN_AS_NODE", "TANDEM_MCP_SPACE"]) delete env[k];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await Promise.resolve().then(check).catch(() => null);
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const launch = () => spawn(path.join(root, "node_modules/electron/dist/electron"), [root, "--ozone-platform=headless", "--no-sandbox"], { env, stdio: "ignore" });
const exited = (p) => new Promise((r) => (p.exitCode !== null || p.signalCode ? r(p.exitCode) : p.once("exit", r)));
const run = (args, input = "") =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
    p.stdin.end(input);
  });

const PAGE = `<title>T</title><button id="g">Sign in with Google</button><button id="b">B</button><script>
window.got = {};
function ask() {
  navigator.geolocation.getCurrentPosition(() => (got.geo = "ok"), (e) => (got.geo = "code " + e.code));
  Notification.requestPermission().then((x) => (got.notif = x));
}</script>`;

let app, server, site, debugPort, ui, mcp;

// Evaluate JavaScript in a page through Chromium's own debugging port.
async function attach(match) {
  const t = await until(match, async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((x) => x.url.includes(match)));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  let n = 0;
  return (expression) =>
    new Promise((resolve, reject) => {
      const id = ++n;
      ws.on("message", function on(d) {
        const m = JSON.parse(d);
        if (m.id !== id) return;
        ws.off("message", on);
        const e = m.error || m.result.exceptionDetails;
        e ? reject(new Error(JSON.stringify(e))) : resolve(m.result.result.value);
      });
      ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, userGesture: true } }));
    });
}
const state = async () => JSON.parse(await ui("JSON.stringify(S)"));
const prompt = async () => (await state()).spaces.find((s) => s.name === "Home").permission?.permission ?? null;

function startMcp() {
  const p = spawn(process.execPath, [cli, "mcp"], { env, stdio: ["pipe", "pipe", "ignore"] });
  const waits = new Map();
  let buf = "";
  let id = 0;
  p.stdout.setEncoding("utf8").on("data", (d) => {
    const lines = (buf += d).split("\n");
    buf = lines.pop();
    for (const l of lines) { const m = JSON.parse(l); waits.get(m.id)?.(m.result.content[0].text); }
  });
  return {
    stop: () => p.kill(),
    call: (name, args) => new Promise((r) => { waits.set(++id, r); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) + "\n"); }),
  };
}

before(async () => {
  for (const d of ["c", "r"]) fs.mkdirSync(path.join(home, d), { mode: 0o700 });
  server = http.createServer((_q, s) => s.setHeader("content-type", "text/html").end(PAGE)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  site = `http://127.0.0.1:${server.address().port}`;
  app = launch();
  await until("Tandem to start", async () => (await run(["status"])).code === 0, 20000);
  const dir = fs.readdirSync(env.XDG_CONFIG_HOME).map((d) => path.join(env.XDG_CONFIG_HOME, d, "DevToolsActivePort")).find((f) => fs.existsSync(f));
  debugPort = fs.readFileSync(dir, "utf8").split("\n")[0];
  ui = await attach("ui/index.html");
  await until("the UI", state);
  mcp = startMcp();
});
after(async () => {
  mcp?.stop();
  server?.close();
  server?.closeAllConnections();
  if (app) { app.kill(); await Promise.race([exited(app), sleep(5000).then(() => app.kill("SIGKILL"))]); }
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  setTimeout(() => process.exit(), 200).unref();
});

test("opening Tandem again hands over its link and leaves the bridge alone", async () => {
  const second = spawn(path.join(root, "node_modules/electron/dist/electron"), [root, "--ozone-platform=headless", "--no-sandbox", `${site}/second`], { env, stdio: "ignore" });
  await Promise.race([exited(second), sleep(8000)]);
  second.kill();
  await sleep(300);
  assert.equal(app.exitCode, null);
  assert.equal((await run(["status"])).code, 0);
  await until("the link to open in the first window", async () => (await state()).spaces.some((s) => s.tabs.some((t) => t.url === `${site}/second`)));
});

test("two calls at once share one new Space", async () => {
  await Promise.all(["a", "b"].map((p) => mcp.call("tandem_open", { url: `${site}/${p}`, space: "together" })));
  assert.equal((await state()).spaces.filter((s) => s.name === "together").length, 1);
  assert.match(await mcp.call("tandem_snapshot", { space: "together" }), /\/b\b/); // the later call ran last
});

test("every permission prompt of a page gets an answer", async () => {
  await ui(`api.send("ui:navigate", "${site}/perm")`);
  const page = await attach("/perm");
  await until("the page", () => page("typeof ask === 'function'"));
  await page("ask()");
  const first = await until("the first prompt", prompt);
  await sleep(500);
  assert.equal(await prompt(), first); // the second one waits its turn
  const answer = () => ui(`api.send("ui:permission", { id: S.activeSpaceId, allow: false })`);
  await answer();
  await until("the second prompt", async () => { const p = await prompt(); return p && p !== first; });
  await answer();
  assert.deepEqual(await until("both answers", async () => { const g = await page("window.got"); return g.geo && g.notif && g; }), { geo: "code 1", notif: "denied" });
  await until("the prompt to go away", async () => (await prompt()) === null);

  await page("ask()"); // denied for this page is not remembered: it asks again
  await until("a prompt", prompt);
  await ui(`api.send("ui:navigate", "${site}/elsewhere")`);
  await until("prompts of a left page to go", async () => (await prompt()) === null);
});

test("a selector click on a sign-in button is stopped, other clicks are not", async () => {
  const { selectorCheck } = await import("../agent/sign-in-guard.mjs");
  await mcp.call("tandem_open", { url: `${site}/sign`, space: "sign" });
  const script = (sel) => `const task = await useTaskSpace("sign"); const page = task.page("p1");\ntry { ${selectorCheck(sel)} console.log("ALLOWED"); } catch (e) { console.log("STOPPED " + e.message); }`;
  assert.match((await run(["nodejs"], script("#g"))).out, /STOPPED SIGN_IN_STEP/);
  assert.match((await run(["nodejs"], script("#b"))).out, /ALLOWED/);
});
