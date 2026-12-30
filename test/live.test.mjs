// Bugs that were once real, checked in a running Tandem.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";
import { root, env, sleep, until, run, exited, attach, uiShot, state, prompt, app, site, debugPort, ui, mcp } from "./harness.mjs";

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

test("a page that asks for location or notifications gets a no from an agent's Space and does not stop the agent", async () => {
  await mcp.call("tandem_open", { url: `${site}/asks-agent`, space: "asked" });
  const page = await attach("/asks-agent");
  await until("the page", () => page("typeof ask === 'function'"));
  await page("ask()");
  assert.deepEqual(await until("both answers", async () => { const g = await page("window.got"); return g.geo && g.notif && g; }), { geo: "code 1", notif: "denied" });
  assert.equal((await state()).spaces.find((s) => s.name === "asked").control, "agent");
  assert.match(await mcp.call("tandem_snapshot", { space: "asked" }), /asks-agent/);
});

test("Always allow and Always block are remembered for a site, also in an agent Space", async () => {
  const answer = (allow) => ui(`api.send("ui:permission", { id: S.activeSpaceId, allow: ${allow}, always: true })`);
  const saved = () => JSON.parse(fs.readFileSync(path.join(env.XDG_CONFIG_HOME, "Tandem", "state.json"), "utf8")).sitePermissions;
  await ui(`api.send("ui:navigate", "${site}/perm2")`);
  const page = await attach("/perm2");
  await until("the page", () => page("typeof ask === 'function'"));
  await page("ask()");
  assert.equal(await until("the location prompt", prompt), "location");
  await answer(true);
  await until("the notification prompt", async () => (await prompt()) === "notifications");
  await answer(false);
  await until("both answers", async () => { const g = await page("window.got"); return g.geo && g.notif === "denied"; });
  assert.deepEqual(await until("it to be saved", () => saved()?.["127.0.0.1"]?.notifications && saved()), { "127.0.0.1": { location: "allow", notifications: "block" } });
  assert.equal(await page(`navigator.permissions.query({ name: "geolocation" }).then((p) => p.state)`), "granted");

  await mcp.call("tandem_open", { url: `${site}/perm3`, space: "decided" });
  const there = await attach("/perm3");
  await until("the agent's page", () => there("typeof ask === 'function'"));
  await there("ask()");
  const got = await until("answers without a prompt", async () => { const g = await there("window.got"); return g.geo && g.notif && g; });
  assert.notEqual(got.geo, "code 1"); // 1 is "denied"; without a location service it can still be 2, "unavailable"
  assert.equal(got.notif, "denied");
  assert.equal((await state()).spaces.find((s) => s.name === "decided").permission, null);
  assert.doesNotMatch(await mcp.call("tandem_snapshot", { space: "decided" }), /FAILED|permission prompt/);
  await mcp.call("tandem_finish", { space: "decided", keep: false });

  await ui(`api.send("ui:sitePermission", { site: "127.0.0.1", permission: "location", decision: "ask" })`);
  await ui(`api.send("ui:sitePermission", { site: "127.0.0.1", permission: "notifications", decision: "ask" })`);
  await until("an empty list", () => Object.keys(saved()).length === 0);
  await ui(`api.send("ui:showSpace", S.spaces.find((s) => s.name === "Home").id)`);
  await ui(`api.send("ui:navigate", "${site}/perm4")`);
  const again = await attach("/perm4");
  await until("the page", () => again("typeof ask === 'function'"));
  await again("ask()");
  await until("it asks again", prompt);
  await ui(`api.send("ui:navigate", "${site}/elsewhere")`);
  await until("the prompt to go", async () => (await prompt()) === null);
});

test("the sidebar says which agent works in a Space and how it is connected", async () => {
  const agent = async (name) => (await state()).spaces.find((s) => s.name === name)?.agent;
  await mcp.call("tandem_open", { url: `${site}/who`, space: "via-mcp" });
  assert.deepEqual(await until("the MCP agent", () => agent("via-mcp")), { name: "Claude Code", via: "MCP" });
  await run(["nodejs"], 'await createTaskSpace("via-script");');
  assert.deepEqual(await until("the script", () => agent("via-script")), { name: "Outside agent", via: "script" });
  const address = (await run(["cdp", "via-script"])).out.trim();
  const { webSocketDebuggerUrl } = await (await fetch(`${address}json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  ws.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  await until("the CDP agent", async () => (await agent("via-script")).via === "CDP");
  ws.close();
  await ui(`api.send("ui:showSpace", S.spaces.find((s) => s.name === "via-mcp").id)`);
  await until("the banner", async () => /^Claude Code \(MCP\) is working here/.test(await ui(`document.getElementById("banner-text").textContent`)));
  assert.match(await ui(`document.getElementById("agent-spaces").innerText`), /Claude Code\s*MCP/);
  if (process.env.TANDEM_TEST_SHOT) fs.writeFileSync(process.env.TANDEM_TEST_SHOT, await uiShot());
});

test("your own tabs: prompt() shows a box, and fullscreen fills the window", async () => {
  await ui(`api.send("ui:showSpace", S.spaces.find((s) => s.name === "Home").id)`);
  await ui(`api.send("ui:navigate", "${site}/yours")`);
  const page = await attach("/yours");
  await until("the page", () => page("document.readyState === 'complete'"));
  const answer = page("prompt('Your name?', 'Ada')");
  const box = await attach("data:text/html");
  assert.equal(await until("the question", () => box("m.textContent")), "Your name?");
  await until("the suggested answer", () => box("v.value === 'Ada'"));
  await box("v.value = 'Grace'; document.forms[0].requestSubmit()").catch(() => {});
  assert.equal(await answer, "Grace");
  const before = await page("innerWidth");
  await page("document.documentElement.requestFullscreen()");
  assert.ok(await until("a wider page", () => page(`innerWidth >= ${before} + 300`)));
  await page("document.exitFullscreen()");
  assert.ok(await until("the old size", () => page(`innerWidth === ${before}`)));
});

test("the agent's cursor is drawn where it clicks, whatever the page does to its body, and above dialogs", async () => {
  await mcp.call("tandem_open", { url: `${site}/cursor` });
  const page = await attach("/cursor");
  // a body that is scaled and transformed, as careers sites and dialogs do it, with the button far down
  await page(`document.body.style.cssText = 'zoom:1.3;height:3000px;transform:translateZ(0)';
    document.getElementById('b').style.cssText = 'position:absolute;top:1800px;left:20px;width:150px;height:40px'`);
  const ref = (await mcp.call("tandem_snapshot", { full: true })).match(/button "B" \[ref=(\d+)/)[1];
  await mcp.call("tandem_click", { ref: Number(ref) });
  const want = await page(`(() => { const r = document.getElementById('b').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);

  const target = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()).find((x) => x.url.includes("/cursor"));
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => ws.once("open", r).once("error", j));
  let n = 0;
  const cdp = (method, params = {}) => new Promise((resolve) => {
    const id = ++n;
    ws.on("message", function on(d) { const m = JSON.parse(d); if (m.id === id) { ws.off("message", on); resolve(m.result); } });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const find = (node, name) => node.nodeName === name ? node : [...(node.shadowRoots || []), ...(node.children || [])].map((c) => find(c, name)).find(Boolean);
  const { root: doc } = await cdp("DOM.getDocument", { depth: -1, pierce: true });
  const drawing = find(doc, "svg"); // in the cursor's closed shadow root: the page has no other
  const [x, y] = (await cdp("DOM.getBoxModel", { backendNodeId: drawing.backendNodeId })).model.content;
  ws.close();
  assert.ok(Math.abs(x + 2 - want[0]) < 1.5 && Math.abs(y + 2 - want[1]) < 1.5, `tip at ${[x + 2, y + 2]}, clicked at ${want}`);
  assert.equal(await page(`document.getElementById('__tandem_agent_cursor').matches(':popover-open')`), true);
});
