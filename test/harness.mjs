// Starts a real Tandem without a window, in its own temporary home, so tests never
// touch a Tandem you have open.
import { before, after } from "node:test";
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
for (const k of ["DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "APPIMAGE", "ELECTRON_RUN_AS_NODE", "TANDEM_MCP_SPACE", "TANDEM_AGENT_KEY"]) delete env[k];
if (process.env.TANDEM_TEST_BUS) env.DBUS_SESSION_BUS_ADDRESS = process.env.TANDEM_TEST_BUS; // a test's own message bus
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const v = await Promise.resolve().then(check).catch(() => null);
    if (v) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}
const launch = () => spawn(path.join(root, "node_modules/electron/dist/electron"), [root, "--ozone-platform=headless", "--no-sandbox", "--enable-unsafe-swiftshader", ...(process.env.TANDEM_TEST_ARGS?.split("\n") || [])], { env, stdio: process.env.TANDEM_TEST_LOG ? ["ignore", fs.openSync(process.env.TANDEM_TEST_LOG, "a"), fs.openSync(process.env.TANDEM_TEST_LOG, "a")] : "ignore" });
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
async function uiShot() {
  const t = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((x) => x.url.includes("ui/index.html"));
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot" }));
  const m = await new Promise((r) => ws.once("message", (d) => r(JSON.parse(d))));
  ws.close();
  return Buffer.from(m.result.data, "base64");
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
    for (const l of lines) { const m = JSON.parse(l); waits.get(m.id)?.(m.result.content?.[0].text); }
  });
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { clientInfo: { name: "claude-code" } } }) + "\n");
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


export { root, cli, env, home, sleep, until, run, exited, attach, uiShot, state, prompt, startMcp, app, site, debugPort, ui, mcp };
