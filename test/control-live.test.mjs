// Take over, Hand back and claims, in a running Tandem.
import test from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { sleep, until, run, attach, state, site, ui, mcp } from "./harness.mjs";

const space = async (name) => (await state()).spaces.find((s) => s.name === name);
const press = async (button, name) => ui(`api.send("ui:${button}", ${(await space(name)).id})`);
const banner = () => ui(`document.getElementById("banner").hidden ? "" : document.getElementById("banner").innerText`);

// A plain CDP client with one page attached, like Playwright or Puppeteer.
async function cdpClient(name, { auto = false } = {}) {
  const base = (await run(["cdp", name])).out.trim();
  const { webSocketDebuggerUrl } = await (await fetch(`${base}json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  const events = [];
  const waits = new Map();
  let id = 0;
  ws.on("message", (d) => { const m = JSON.parse(d); m.id ? waits.get(m.id)(m) : events.push(m); });
  const send = (method, params = {}, sessionId) => new Promise((r) => { waits.set(++id, r); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const pages = async () => (await fetch(`${base}json/list`)).json();
  if (auto) await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const session = auto
    ? (await until("the page", () => events.find((e) => e.method === "Target.attachedToTarget"))).params.sessionId
    : (await send("Target.attachToTarget", { targetId: (await pages())[0].id, flatten: true })).result.sessionId;
  return { ws, events, send, pages, session };
}

test("after Take over an agent sees and does nothing, until Hand back", async () => {
  await mcp.call("tandem_open", { url: `${site}/?signin`, space: "private" });
  const c = await cdpClient("private", { auto: true });
  await c.send("Network.enable", {}, c.session);
  const typed = c.send("Runtime.evaluate", { awaitPromise: true, returnByValue: true, expression: "new Promise((r) => { window.leak = r })" }, c.session);
  const page = await attach("?signin");
  await press("takeOver", "private");
  await until("the person's control", async () => (await space("private")).control === "user");
  assert.match((await typed).error.message, /person has control/); // what it was waiting for ends here
  const before = c.events.length;
  await page(`leak("secret"); console.log("secret"); document.title = "secret"; fetch("/login", { method: "POST", body: "secret" }).then((r) => r.text()).then(() => 1)`);
  await sleep(400);
  assert.deepEqual(c.events.slice(before).filter((e) => e.method !== "Target.detachedFromTarget"), []);
  assert.ok(!JSON.stringify(c.events).includes("secret"));
  assert.deepEqual(await c.pages(), []);
  for (const [method, params, session] of [["Runtime.evaluate", { expression: "document.title" }, c.session], ["Target.getTargets"], ["Target.createTarget", { url: "about:blank" }]]) {
    assert.match((await c.send(method, params, session)).error.message, /person has control/, method);
  }
  // no other route sees or returns it either
  assert.match(await mcp.call("tandem_snapshot", { space: "private" }), /^FAILED: The person has control.*Hand back/);
  assert.match(await mcp.call("tandem_finish", { space: "private", keep: false }), /^FAILED: The person has control/);
  const script = (await run(["nodejs"], `const s = (await listTaskSpaces()).find((s) => s.name === "private"); console.log(JSON.stringify(s)); await ego.useTaskSpace(s.id);
for (const f of ["takeOverTaskSpace", "closeTaskSpace", "completeTaskSpace", "listTabs"]) console.log(JSON.stringify(await ego[f]())); console.log(JSON.stringify(await ego.claimTaskSpace(s.id)));`)).out;
  assert.ok(!script.includes("secret"), script);
  assert.equal(script.match(/USER_IN_CONTROL/g)?.length, 5, script);
  assert.match((await run(["nodejs"], `await takeOverTaskSpace("private");`)).out, /pressing Hand back in Tandem/);
  assert.equal(c.ws.readyState, WebSocket.OPEN);

  await press("handBack", "private");
  const back = await until("the page to come back", () => c.events.slice(before).find((e) => e.method === "Target.attachedToTarget"));
  const r = await c.send("Runtime.evaluate", { expression: "1 + 1", returnByValue: true }, back.params.sessionId);
  assert.equal(r.result.result.value, 2);
  assert.match(await mcp.call("tandem_snapshot", { space: "private" }), /^Tab p1/);
  c.ws.close();
});

test("a client cannot use one Space to act in another that the person controls", async () => {
  await run(["nodejs"], 'await createTaskSpace("mine"); await createTaskSpace("theirs");');
  const theirs = await until("the Spaces", () => space("theirs"));
  const out = (await run(["nodejs"], `const ids = {}; for (const s of await listTaskSpaces()) ids[s.name] = s.id;
const waits = new Map(); let n = 0; ego.onCDPMessage = (m) => { m = JSON.parse(m); waits.get(m.id)?.(m); };
const raw = (method, params, sessionId) => new Promise((r) => { waits.set(++n, r); ego.sendCDPMessage(JSON.stringify({ id: n, method, params, sessionId })); setTimeout(() => r({ timeout: method }), 3000); });
await ego.useTaskSpace(ids.theirs);
const target = (await ego.listTabs()).tabs[0].targetId;
const { result: { sessionId } } = await raw("Target.attachToTarget", { targetId: target, flatten: true });
await ego.handOffTaskSpace();
await ego.useTaskSpace(ids.mine);
for (const r of [await raw("Runtime.evaluate", { expression: "1" }, sessionId), await raw("Target.attachToTarget", { targetId: target, flatten: true }), await raw("Target.closeTarget", { targetId: target })]) console.log("ERROR " + r.error?.message);`)).out;
  assert.equal(out.match(/ERROR .*(not found|No target)/gi)?.length, 3, out);
  assert.equal((await space("theirs")).tabs.length, theirs.tabs.length);
});

test("an agent asks before it uses your Space, and cannot close it", async () => {
  const mine = `const home = (await listTaskSpaces()).find((s) => s.name === "Home");`;
  assert.match((await run(["nodejs"], `${mine} console.log(JSON.stringify(home.recentTabTitles)); await ego.useTaskSpace(home.id); for (const f of ["closeTaskSpace", "handOffTaskSpace", "completeTaskSpace", "takeOverTaskSpace"]) console.log(JSON.stringify(await ego[f]()));`)).out, /^\[\]\n(.*UNAVAILABLE.*\n){4}/);
  const claim = (more) => run(["nodejs"], `try { const task = await claimTaskSpace("Home"); console.log("ALLOWED"); ${more} } catch (e) { console.log("REFUSED " + e.message); }`);

  let last = 0;
  const answer = async (button) => {
    last = await until("a new question", async () => { const c = (await state()).claims[0]; return c?.id > last && c.id; });
    await ui(`document.getElementById("banner-${button}").click()`);
  };
  const no = claim("");
  await until("the question", async () => /wants to use your Space "Home"[\s\S]*Allow[\s\S]*Don't allow/.test(await banner()));
  assert.equal((await space("Home")).ownership, "user");
  await answer("deny");
  assert.match((await no).out, /REFUSED .*did not allow/);

  const tabs = (await space("Home")).tabs.length;
  const yes = claim(`const p = await task.newPage(); await p.goto("${site}/?agents-own"); console.log(JSON.stringify(await ego.closeTaskSpace()));`);
  await answer("allow");
  assert.match((await yes).out, /ALLOWED[\s\S]*stays open/);
  await until("only the agent's tab to close", async () => { const h = await space("Home"); return h?.ownership === "user" && h.tabs.length === tabs; });

  const kept = claim("");
  await answer("allow");
  await kept;
  assert.equal((await space("Home")).borrowed, true);
  await press("takeOver", "Home");
  await until("your Space back", async () => (await space("Home")).ownership === "user");
});

test("an MCP agent hears that its Space ended, and opening a page starts a fresh one", async () => {
  await mcp.call("tandem_open", { url: `${site}/?one`, space: "ends" });
  await ui(`api.send("ui:closeSpace", ${(await space("ends")).id})`);
  await until("the Space to close", async () => !(await space("ends")));
  assert.match(await mcp.call("tandem_click", { selector: "#b", space: "ends" }), /^FAILED: This Space is gone/);
  assert.equal(await space("ends"), undefined); // nothing was made behind the person's back
  assert.match(await mcp.call("tandem_open", { url: `${site}/?two`, space: "ends" }), /\?two/);

  await mcp.call("tandem_finish", { space: "ends" });
  assert.match(await mcp.call("tandem_snapshot", { space: "ends" }), /^FAILED: This Space is finished/);
  assert.match(await mcp.call("tandem_open", { url: `${site}/?three`, space: "ends" }), /\?three/);
  assert.match((await space("ends")).tabs[0].url, /\?two/); // the person's pages are left alone
  assert.match(await mcp.call("tandem_snapshot", { space: "ends" }), /\?three/);
  assert.match((await space("ends-2")).tabs[0].url, /\?three/);
});

test("an MCP agent can ask the person and goes on after Hand back", async () => {
  await mcp.call("tandem_open", { url: `${site}/?ask`, space: "ask" });
  const asked = mcp.call("tandem_ask_person", { what: "Please sign in", space: "ask" });
  await until("the request", async () => (await space("ask")).handedOff);
  await ui(`api.send("ui:showSpace", ${(await space("ask")).id})`);
  await until("the banner", async () => /needs you here: Please sign in/.test(await banner()));
  await press("handBack", "ask");
  assert.match(await asked, /^The person handed the Space back\.[\s\S]*\?ask/);
  assert.equal((await space("ask")).control, "agent");
});
