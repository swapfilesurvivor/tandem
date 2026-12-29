// Saved passwords: the encrypted file, saving and filling in, and agents signing in with one.
// The live part has a keyring of its own; the person's is never touched.
import test, { describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import WebSocket from "ws";
import { PasswordStore, hashKey, keyringCrypto, siteKey, typedSite } from "../app/passwords.js";

test("a password belongs to one https site, or one on this computer", () => {
  assert.equal(siteKey("https://www.example.com/login?x"), "https://example.com");
  assert.equal(siteKey("https://login.example.com"), "https://login.example.com");
  assert.equal(siteKey("http://example.com"), null);
  assert.equal(siteKey("http://localhost:3000/a"), "http://localhost:3000");
  assert.equal(siteKey("data:text/html,x"), null);
  assert.equal(typedSite("example.com"), "https://example.com");
  assert.equal(typedSite("localhost:3000"), "http://localhost:3000");
  assert.equal(typedSite("http://example.com"), null);
  assert.equal(typedSite("two words"), null);
});

test("without a keyring nothing counts as encrypted", async () => {
  const fake = (mark) => keyringCrypto({ encryptStringAsync: async (t) => Buffer.from(mark + t) });
  await assert.rejects(fake("v10").encrypt("x"), /no keyring/);
  assert.ok(await fake("v11").encrypt("x"));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pw-")), "p.enc");
  const store = new PasswordStore(file, fake("v10"));
  await store.open();
  assert.equal(store.problem, "keyring");
  await assert.rejects(store.save({ site: "https://a.com", user: "u", password: "p" }));
  assert.ok(!fs.existsSync(file));
});

test("the store: update, many changes at once, a wrong key leaves the file alone", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-pw-")), "p.enc");
  const cipher = (key) => ({ encrypt: async (t) => Buffer.from(key + Buffer.from(t).toString("base64")), decrypt: async (b) => { if (!String(b).startsWith(key)) throw new Error("bad key"); return Buffer.from(String(b).slice(key.length), "base64").toString(); } });
  const store = new PasswordStore(file, cipher("A"));
  await store.open();
  await Promise.all([1, 2, 3].map((n) => store.save({ site: "https://a.com", user: "u" + n, password: "p" + n })));
  assert.equal(store.list.length, 3);
  assert.ok(!JSON.stringify(store.list).includes("p1"));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(await store.compare({ site: "https://a.com", user: "u1", password: "p1" }), null);
  assert.equal((await store.compare({ site: "https://a.com", user: "u1", password: "new" })).kind, "update");
  assert.equal((await store.compare({ site: "https://a.com", user: "u9", password: "x" })).kind, "save");
  const key = await store.addAgent("Bot");
  assert.equal(store.agents[0].hash, hashKey(key));
  await store.allow(store.list[0].id, [store.agents[0].id]);
  await store.save({ site: "https://a.com", user: "u1", password: "new" });
  assert.deepEqual(store.list[0].agents, [store.agents[0].id]); // a new password keeps who may use it
  await store.removeAgent(store.agents[0].id);
  assert.deepEqual(store.list[0].agents, []);
  const before = fs.readFileSync(file);
  const other = new PasswordStore(file, cipher("B"));
  await other.open();
  assert.equal(other.problem, "locked");
  await assert.rejects(other.save({ site: "https://b.com", user: "u", password: "p" }));
  assert.deepEqual(fs.readFileSync(file), before);
});

// ---- in a running Tandem ----
const has = (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0;
const canRun = has("dbus-daemon") && has("gnome-keyring-daemon");
const SECRET = "correct-horse-7";
const FORM = (action, note = "") => `<title>Login</title><p>${note}</p><form method="post" action="${action}"><input name="email" type="email" aria-label="Email"><input name="pw" type="password" aria-label="Password"><button type="button">Sign in with Google</button><button>Sign in</button></form>`;
let posts = [];
const site = http.createServer((q, r) => {
  let body = "";
  q.on("data", (d) => (body += d)).on("end", () => {
    const at = new URL(q.url, "http://x").pathname;
    const f = new URLSearchParams(body);
    if (q.method === "POST") posts.push(`${at} ${f.get("email")} ${f.get("pw")}`);
    r.setHeader("content-type", "text/html");
    if (at === "/in") return r.end(f.get("pw") === SECRET ? "<title>Home</title><h1>Welcome back</h1><button>One</button><button>Two</button><button>Three</button>" : FORM("/in", "Wrong password"));
    if (at === "/two") return r.end(`<title>Two</title><form method="post" action="/two2"><input name="email" type="email"><button>Next</button></form>`);
    if (at === "/two2") return r.end(`<title>Two2</title><form method="post" action="/in"><input name="pw" type="password"><button>Sign in</button></form>`);
    if (at === "/app") return r.end(`<title>App</title><form id="f"><input id="u" type="email"><input id="p" type="password"><button>Log in</button></form><script>f.onsubmit = (e) => { e.preventDefault(); window.sent = p.value; setTimeout(() => { f.remove(); document.body.innerHTML = "<h1>Hello</h1><button>One</button><button>Two</button><button>Three</button>"; }, 300); };</script>`);
    if (at === "/plain") return r.end("<title>Plain</title><h1>Nothing here</h1><button>One</button><button>Two</button><button>Three</button>");
    r.end(FORM("/in"));
  });
});
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

if (canRun) {
  await new Promise((r) => site.listen(0, "127.0.0.1", r));
  site.unref();
  const inspect = await freePort();
  // a message bus with nothing on it but a new keyring, before Tandem starts
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-ring-"));
  fs.mkdirSync(path.join(dir, "r"), { mode: 0o700 });
  const conf = path.join(dir, "bus.conf");
  fs.writeFileSync(conf, `<busconfig><type>session</type><listen>unix:dir=${dir}</listen><auth>EXTERNAL</auth><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>`);
  const bus = spawn("dbus-daemon", [`--config-file=${conf}`, "--nofork", "--print-address"], { stdio: ["ignore", "pipe", "ignore"] });
  const address = await new Promise((r) => bus.stdout.once("data", (d) => r(String(d).trim())));
  const ring = spawn("gnome-keyring-daemon", ["--foreground", "--unlock", "--components=secrets"], { env: { PATH: process.env.PATH, HOME: dir, XDG_DATA_HOME: path.join(dir, "d"), XDG_RUNTIME_DIR: path.join(dir, "r"), DBUS_SESSION_BUS_ADDRESS: address }, stdio: ["pipe", "ignore", "ignore"] });
  ring.stdin.end("test");
  for (let i = 0; i < 50 && !fs.existsSync(path.join(dir, "d", "keyrings", "login.keyring")); i++) await new Promise((r) => setTimeout(r, 100));
  process.on("exit", () => { ring.kill(); bus.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const p of [ring, bus, bus.stdout]) p.unref();

  Object.assign(process.env, { TANDEM_TEST_BUS: address, XDG_CURRENT_DESKTOP: "GNOME", TANDEM_TEST_ARGS: `--inspect=127.0.0.1:${inspect}` });
  const h = await import("./harness.mjs");
  const acme = `http://acme.localhost:${site.address().port}`;
  const other = `http://other.localhost:${site.address().port}`;

  // Electron's own process: press system menus and windows the way a person does.
  let n = 0;
  let dev;
  const main = async (expression) => {
    if (!dev) {
      const [t] = await (await fetch(`http://127.0.0.1:${inspect}/json/list`)).json();
      dev = new WebSocket(t.webSocketDebuggerUrl);
      await new Promise((r) => dev.once("open", r));
    }
    const id = ++n;
    dev.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression: `(() => { const E = process.getBuiltinModule("module").createRequire(process.cwd() + "/x.js")("electron"); ${expression} })()`, awaitPromise: true, returnByValue: true } }));
    const m = await new Promise((r) => dev.on("message", function on(d) { const x = JSON.parse(d); if (x.id === id) { dev.off("message", on); r(x); } }));
    if (m.result?.exceptionDetails) throw new Error(JSON.stringify(m.result.exceptionDetails));
    return m.result.result.value;
  };
  const watchSystem = () => main(`globalThis.menus = []; globalThis.boxes = []; globalThis.answer = 0;
    E.Menu.prototype.popup = function () { menus.push(this); };
    E.dialog.showMessageBox = async (_w, o) => { boxes.push(o); return { response: answer }; };`);
  const menu = async (label) => {
    await h.until(`the menu with ${label}`, () => main(`return menus.length > 0`));
    return main(`const m = menus.pop(); menus.length = 0; const i = m.items.find((x) => x.label === ${JSON.stringify(label)}); i?.click(); return i ? "ok" : m.items.map((x) => x.label).join("|");`);
  };
  const box = async () => { await h.until("the system window", () => main(`return boxes.length > 0`)); return JSON.parse(await main(`return JSON.stringify(boxes.pop())`)); };
  const ready = async (match) => { const page = await h.attach(match); await h.until("the page", () => page(`document.readyState === "complete" && location.href.includes(${JSON.stringify(match)})`)); return page; };
  const go = async (url) => { await h.ui(`api.send("ui:navigate", ${JSON.stringify(url)})`); return ready(url); };
  const space = async (name) => (await h.state()).spaces.find((s) => s.name === name);
  const typeIn = (page, user, pw) => page(`(() => { for (const [s, v] of [["[type=email]", ${JSON.stringify(user)}], ["[type=password]", ${JSON.stringify(pw)}]]) { const e = document.querySelector(s); if (!e || v == null) continue; e.value = v; for (const t of ["input", "change"]) e.dispatchEvent(new Event(t, { bubbles: true })); } document.querySelector("form").requestSubmit(document.querySelector("button:not([type])")); })()`);
  const showing = (name) => h.ui(`api.send("ui:showSpace", S.spaces.find((s) => s.name === ${JSON.stringify(name)}).id)`);
  const file = path.join(h.env.XDG_CONFIG_HOME, "Tandem", "passwords.enc");
  const access = async (label) => {
    await h.ui(`api.send("ui:pwAccess", S.passwords.list.find((e) => e.site.includes("acme")).id)`);
    assert.equal(await menu(label), "ok");
  };
  const allowed = () => h.ui(`JSON.stringify(S.passwords.list.find((e) => e.site.includes("acme")).agents)`);

  describe("in a running Tandem", () => {
    after(() => { dev?.terminate(); site.closeAllConnections(); }); // Tandem waits for its debugger before it closes
    test("asks after a sign-in, and keeps the password encrypted", async () => {
      await watchSystem();
      await h.until("the keyring", async () => (await h.state()).passwords.problem === null);
      await typeIn(await go(`${acme}/login`), "me@acme.com", SECRET);
      const offer = await h.until("the question", async () => (await space("Home")).offer);
      assert.deepEqual([offer.kind, offer.user], ["save", "me@acme.com"]);
      assert.ok(!(await h.ui("JSON.stringify(S)")).includes(SECRET), "the window's page never has it");
      assert.match(await h.ui(`document.getElementById("banner-text").textContent`), /^Save the password for me@acme\.com on acme\.localhost/);
      assert.ok(!fs.existsSync(file));
      if (process.env.TANDEM_TEST_SHOT) fs.writeFileSync(process.env.TANDEM_TEST_SHOT + "-banner.png", await h.uiShot());
      await h.ui(`document.getElementById("banner-allow").click()`);
      await h.until("the list", async () => (await h.state()).passwords.list.length === 1);
      const raw = fs.readFileSync(file).toString("latin1");
      assert.match(raw, /^v1[12]/);
      for (const word of [SECRET, "acme", "entries"]) assert.ok(!raw.includes(word), word);
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      // the same one again: no question. A changed one: update.
      await typeIn(await go(`${acme}/login?2`), "me@acme.com", SECRET);
      await h.sleep(1200);
      assert.equal((await space("Home")).offer, null);
      await typeIn(await go(`${acme}/login?3`), "me@acme.com", "changed");
      assert.equal((await h.until("the question", async () => (await space("Home")).offer)).kind, "update");
      await h.ui(`document.getElementById("banner-deny").click()`);
      await h.until("no question", async () => !(await space("Home")).offer);
    });

    test("finds the username on the page before, and pages that never reload", async () => {
      const page = await go(`${other}/two`);
      await typeIn(page, "two@x.com", null);
      await typeIn(await ready("/two2"), null, "pw-two");
      const a = await h.until("the question", async () => (await space("Home")).offer);
      assert.equal(a.user, "two@x.com");
      await h.ui(`document.getElementById("banner-action").click()`); // Never here
      await h.until("the site to be left alone", async () => (await h.state()).passwords.never.length === 1);
      await typeIn(await go(`${other}/app`), "app@x.com", "pw-app");
      await h.sleep(1500);
      assert.equal((await space("Home")).offer, null);
      await h.ui(`api.send("ui:pwAsk", S.passwords.never[0])`);
      await h.until("the site to be asked about", async () => !(await h.state()).passwords.never.length);
      await typeIn(await go(`${other}/app?2`), "app@x.com", "pw-app");
      assert.equal((await h.until("the question", async () => (await space("Home")).offer)).user, "app@x.com");
      await h.ui(`document.getElementById("banner-deny").click()`);
    });

    test("fills in only what the person picks, and only on its own site", async () => {
      const wrong = await go(`${other}/login`);
      assert.equal((await space("Home")).canFill, 0);
      const page = await go(`${acme}/login?fill`);
      await h.until("the button", () => h.ui(`!document.getElementById("fill-password").hidden`));
      await h.ui(`document.getElementById("fill-password").click()`);
      assert.equal(await page(`document.querySelector("[type=password]").value`), "");
      assert.equal(await menu("me@acme.com"), "ok");
      await h.until("the password", async () => (await page(`document.querySelector("[type=password]").value`)) === SECRET);
      assert.equal(await page(`document.querySelector("[type=email]").value`), "me@acme.com");
      // shown in a system window only
      await h.ui(`api.send("ui:pwShow", S.passwords.list[0].id)`);
      assert.equal((await box()).message, SECRET);
      void wrong;
    });

    test("an agent signs in only where the person allowed it, and never sees the password", async () => {
      const call = (tool, args = {}) => h.mcp.call(`tandem_${tool}`, { space: "agent", ...args });
      const seen = [];
      const say = async (...a) => { const t = await call(...a); seen.push(t); return t; };
      assert.ok(!(await say("open", { url: `${acme}/login` })).includes("tandem_sign_in"));
      assert.match(await say("sign_in"), /^FAILED: The person has not let you use a saved password on acme\.localhost.*Use tandem_ask_person/s);
      await access("All agents");
      await h.until("the change", async () => (await allowed()) === '"all"');
      assert.match(await say("snapshot"), /The person lets you sign in to acme\.localhost as me@acme\.com: tandem_sign_in/);
      posts = [];
      assert.match(await say("sign_in"), /filled in the saved password for me@acme\.com[\s\S]*Welcome back/);
      assert.deepEqual(posts, [`/in me@acme.com ${SECRET}`]);
      assert.ok(!(await h.ui("JSON.stringify(S)")).includes('"offer":{')); // nothing to save
      // username first, password on the next page; and a page that never reloads
      await say("open", { url: `${acme}/two` });
      assert.match(await say("sign_in"), /Welcome back/);
      await say("open", { url: `${acme}/app` });
      assert.match(await say("sign_in"), /Hello/);
      // no form, and another site
      await say("open", { url: `${acme}/plain` });
      assert.match(await say("sign_in"), /^FAILED: There is no sign-in form/);
      await say("open", { url: `${other}/login` });
      assert.match(await say("sign_in"), /^FAILED: The person has not let you/);
      assert.ok(seen.every((t) => !t.includes(SECRET)), "no reply has the password");
    });

    test("an Agent ID gives one agent access, until it is deleted", async () => {
      await h.ui(`api.ask("ui:pwAgentAdd", "Job agent")`);
      const key = /tandem_[\w-]+/.exec((await box()).detail)[0];
      assert.ok(!(await h.ui("JSON.stringify(S)")).includes(key));
      await access("Only me");
      await h.until("the change", async () => (await allowed()) === "[]");
      await access("Job agent");
      await h.until("the change", async () => (await allowed()) === '["Job agent"]');
      const start = (k) => { h.env.TANDEM_AGENT_KEY = k; const m = h.startMcp(); delete h.env.TANDEM_AGENT_KEY; return m; };
      const [mine, fake] = [start(key), start("tandem_made-up")];
      const signIn = async (m, sp) => { await m.call("tandem_open", { url: `${acme}/login`, space: sp }); return m.call("tandem_sign_in", { space: sp }); };
      const [a, b, c] = await Promise.all([signIn(mine, "with-id"), signIn(fake, "fake-id"), signIn(h.mcp, "no-id")]);
      assert.match(a, /Welcome back/);
      for (const t of [b, c]) assert.match(t, /^FAILED: The person has not let you/);
      await h.ui(`document.getElementById("open-passwords").click()`);
      await h.sleep(200);
      if (process.env.TANDEM_TEST_SHOT) fs.writeFileSync(process.env.TANDEM_TEST_SHOT + "-list.png", await h.uiShot());
      await h.ui(`document.getElementById("password-close").click()`);
      await h.ui(`api.send("ui:pwAgentRemove", S.passwords.agents[0].id)`);
      await h.until("the ID to go", async () => !(await h.state()).passwords.agents.length);
      assert.match(await signIn(mine, "with-id"), /^FAILED: The person has not let you/);
      mine.stop();
      fake.stop();
    });

    test("a password that is wrong, or not sent yet, is not left behind for an agent", async () => {
      await h.ui(`api.ask("ui:pwAdd", { site: ${JSON.stringify(acme)}, user: "me@acme.com", password: "stale-pass" })`);
      await access("All agents");
      await h.until("the change", async () => (await allowed()) === '"all"');
      const call = (tool, args = {}) => h.mcp.call(`tandem_${tool}`, { space: "stale", ...args });
      await call("open", { url: `${acme}/login?stale` });
      const t = await call("sign_in");
      assert.match(t, /Wrong password/);
      assert.ok(!t.includes("stale-pass"));
      // the person fills it in, then hands back without sending
      await call("open", { url: `${acme}/login?back` });
      await showing("stale");
      await h.ui(`api.send("ui:takeOver", S.spaces.find((s) => s.name === "stale").id)`);
      await h.until("the button", async () => (await space("stale")).canFill === 1);
      await h.ui(`api.send("ui:pwMenu")`);
      assert.equal(await menu("me@acme.com"), "ok");
      const page = await h.attach("login?back");
      const value = () => page(`document.querySelector("[type=password]").value`);
      await h.until("the password", async () => (await value()) === "stale-pass");
      await h.ui(`api.send("ui:handBack", S.spaces.find((s) => s.name === "stale").id)`);
      await h.until("the agent to have control", async () => (await space("stale")).control === "agent");
      assert.equal(await value(), "");
      // while an agent drives, nobody can fill in from the window
      assert.equal((await space("stale")).canFill, 0);
    });
  });
} else test("saved passwords in a running Tandem", { skip: "needs dbus-daemon and gnome-keyring-daemon" }, () => {});
