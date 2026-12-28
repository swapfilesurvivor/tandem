#!/usr/bin/env node
// tandem-qwen: a local Qwen model (through Ollama) works in its own Tandem
// Agent Space. Each step it reads the page snapshot (a numbered list of
// buttons, links and fields) and picks one action; tandem-browser does it.
//
//   tandem-qwen "find the YC Startup School playlist on YouTube"
//   tandem-qwen --model qwen2.5-coder --steps 30 "goal"
import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const CLI = process.env.TANDEM_BROWSER || (fs.existsSync(path.join(here, "..", "cli", "tandem-browser.mjs")) ? path.join(here, "..", "cli", "tandem-browser.mjs") : "tandem-browser");
const OLLAMA = process.env.OLLAMA_HOST ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, "")}` : "http://127.0.0.1:11434";

// ---- arguments -----------------------------------------------------------------
const args = process.argv.slice(2);
const opt = { model: "qwen3-vl:8b-instruct", steps: 25, start: "https://duckduckgo.com", keep: true, json: false, space: null, cont: false, context: "", finish: true };
const goalParts = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--model") opt.model = args[++i];
  else if (a === "--steps") opt.steps = Number(args[++i]) || opt.steps;
  else if (a === "--start") opt.start = args[++i];
  else if (a === "--close") opt.keep = false;
  else if (a === "--json") opt.json = true; // one JSON event per line (for Tandem's Agent chat)
  else if (a === "--space") opt.space = args[++i];
  else if (a === "--continue") opt.cont = true; // keep working in --space, from its current page
  else if (a === "--context") opt.context = args[++i] || "";
  else if (a === "--no-finish") opt.finish = false; // leave the Space with the agent for follow-ups
  else if (a === "-h" || a === "--help") {
    console.log(`Usage: tandem-qwen [--model NAME] [--steps N] [--start URL] [--close] "goal"

  --model  Ollama model (default qwen3-vl:8b-instruct)
  --steps  most actions before it stops (default 25)
  --start  first page (default https://duckduckgo.com)
  --close  close the Agent Space at the end instead of handing it to you

Needs Tandem running (tandem-browser open) and Ollama with the model pulled.`);
    process.exit(0);
  } else goalParts.push(a);
}
const goal = goalParts.join(" ").trim();
if (!goal) {
  console.error('Give a goal, e.g. tandem-qwen "search Wikipedia for Y Combinator and tell me when it was founded"');
  process.exit(2);
}
const space = opt.space || `qwen-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;

// Progress: readable lines, or JSON events with --json.
function say(type, text) {
  if (opt.json) process.stdout.write(JSON.stringify({ type, text }) + "\n");
  else {
    const icon = { thought: "💭", action: "   →", note: "   📝", error: "   ✗", done: "\n✅ Done:", ask: "\n✋ Needs you:", info: "" }[type] ?? "";
    console.log(`${icon} ${text}`.trim() ? `${icon} ${text}` : text);
  }
}

// ---- tandem-browser rounds -------------------------------------------------------
let current = "p1"; // the tab the agent is working in

function round(body, { follow = true } = {}) {
  const script = `
const task = await useTaskSpace(${JSON.stringify(space)});
const out = { ok: true };
let page;
try { page = task.page(${JSON.stringify(current)}); await page.url(); }
catch {
  // that tab was closed: carry on in another open one, or a new one
  const open = (await task.tabs()).filter((t) => t.label);
  page = open.length ? task.page(open[0].label) : await task.newPage();
  out.note = "Tab ${current} was closed (a sign-in popup closes itself when done); now in " + page.label + ".";
}
const labelsOf = async () => { try { return (await task.tabs()).filter((t) => t.label).map((t) => t.label); } catch { return []; } };
const before = { tabs: await labelsOf(), url: await page.url().catch(() => ""), title: await page.title().catch(() => "") };
try {
${body}
} catch (e) {
  out.ok = false;
  out.error = String(e?.message || e).split("\\n").slice(0, 3).join(" ");
}
${follow ? `// Follow a tab the action opened (a sign-in page, a popup, target=_blank).
let after = await labelsOf();
let fresh = after.filter((l) => !before.tabs.includes(l));
if (!fresh.length && after.length === before.tabs.length) { await page.waitForTimeout(600).catch(() => {}); after = await labelsOf(); fresh = after.filter((l) => !before.tabs.includes(l)); }
if (fresh.length) { page = task.page(fresh[fresh.length - 1]); out.newTab = page.label; }
out.closedTabs = before.tabs.filter((l) => !after.includes(l));` : ""}
try { await page.waitForLoadState("domcontentloaded", { timeout: 8000 }); } catch {}
out.label = page.label;
try {
  out.url = await page.url();
  out.title = await page.title();
  out.snapshot = await page.snapshot();
} catch (e) {
  out.snapshot = "(could not read the page: " + String(e?.message || e).split(String.fromCharCode(10))[0] + ")";
}
out.urlChanged = out.url !== before.url;
out.titleChanged = out.title !== before.title;
// A screenshot when the text is not enough: a new tab, or a page with little text.
if (out.newTab || (out.snapshot || "").length < 400) {
  try { await page.screenshot({ path: ${JSON.stringify(SHOT)} }); out.autoShot = true; } catch {}
}
try { out.tabs = (await task.tabs()).filter(t => t.label).map(t => t.label + ' "' + (t.title || "").slice(0, 60) + '"'); } catch {}
console.log("@@STATE " + JSON.stringify(out));
`;
  return runCli(script);
}

function runCli(script) {
  return new Promise((resolve) => {
    const isJs = CLI.endsWith(".mjs");
    const child = spawn(isJs ? process.execPath : CLI, isJs ? [CLI, "nodejs"] : ["nodejs"], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      const line = stdout.split("\n").find((l) => l.startsWith("@@STATE "));
      if (line) return resolve(JSON.parse(line.slice(8)));
      const text = (stderr || stdout).trim();
      const lines = text.split("\n");
      const msgLine = lines.find((l) => /^\s*(\w*Error|Uncaught|\[tandem-browser\])/.test(l)) || lines.find((l) => l.trim() && !/^\s+at /.test(l) && !/^file:\/\//.test(l) && !/^\s*\^\s*$/.test(l));
      resolve({ ok: false, error: (msgLine || `exit ${code}`).trim().slice(0, 600), detail: text.slice(-2000), fatal: code === 3 });
    });
    child.stdin.end(script);
  });
}

// ---- the model -------------------------------------------------------------------
const SYSTEM = `You control a web browser to reach the user's goal. Each turn you get the
current page as an accessibility snapshot: one element per line, indented, like
  button "Search" [ref=4, ...]
  textbox "Email" value="..." [ref=7]
Refs are the numbers in [ref=N]. Reply with ONE JSON object and nothing else:
{"thought": "short reasoning", "note": "facts found so far (optional)", "action": "...", ...}
Actions:
  {"action":"goto","url":"https://..."}             open an address
  {"action":"click","ref":N}                          click an element
  {"action":"fill","ref":N,"text":"..."}              replace a field's text
  {"action":"fill","ref":N,"text":"...","enter":true} fill then press Enter (to search)
  {"action":"press","key":"Enter"}                    press a key (Enter, Escape, Tab, PageDown)
  {"action":"scroll","direction":"down"}              see more of the page (down or up)
  {"action":"back"}                                   go back one page
  {"action":"read","what":"text"}                     read all visible text of the page at once (best
                                                      way to find facts; no need to scroll)
  {"action":"read","what":"html","selector":"form"}   read the HTML of part of the page (a CSS selector),
                                                      e.g. to find field names or ids for filling
  {"action":"click","selector":"css selector"}        click by CSS selector (from read html)
  {"action":"fill","selector":"#email","text":"..."}  fill by CSS selector
  {"action":"new_tab","url":"https://..."}            open a new tab and work in it
  {"action":"switch_tab","label":"p1"}                work in another open tab (labels in TABS)
  {"action":"look"}                                   get a screenshot of the page, when the text
                                                      snapshot is not enough (images, charts, layout,
                                                      captchas, "what does it look like")
  {"action":"done","answer":"..."}                    goal reached; answer the user plainly
  {"action":"ask","question":"..."}                   stop and ask the user
Rules:
- Use only refs that appear in the latest snapshot.
- Prefer search boxes and visible links over guessing URLs, but goto is fine for well-known sites.
- If the page does not change after an action, try something different.
- Never type passwords, card numbers or personal data, never buy, post, send or delete:
  use "ask" instead, so the user does it.
- When the snapshot already shows the answer, use "done" right away with the facts.
- To find a fact on a long page, use read text instead of scrolling again and again.
- Whenever you learn a fact the goal needs, put it in "note". NOTES are shown to you
  every turn: trust them and do not look the fact up again.
- If the goal names a site (Wikipedia, YouTube...), go to that site.`;

const SHOT = `/tmp/tandem-qwen-${process.getuid?.() ?? "u"}-${process.pid}.png`;

async function chat(messages) {
  const res = await fetch(`${OLLAMA}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: opt.model,
      messages,
      stream: false,
      format: "json",
      options: { temperature: 0.2, num_ctx: 16384 },
      keep_alive: "10m",
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return data.message?.content || "";
}

function parseAction(text) {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {}
    }
  }
  return null;
}

// The task's tabs, where each came from, and which one Qwen is in.
function tabList(st, origins) {
  if (!(st.tabs?.length > 1)) return "";
  const lines = st.tabs.map((t) => {
    const label = t.split(" ")[0];
    return `  ${label === current ? "▶" : " "} ${t}${origins[label] ? ` — ${origins[label]}` : ""}`;
  });
  return `TABS IN THIS TASK (▶ = the one you are in; switch_tab to change):\n${lines.join("\n")}\n`;
}

// What the last action did, beyond the snapshot: new or closed tabs, navigation.
function changeNote(st) {
  const bits = [];
  if (st.newTab) bits.push(`your last action opened a NEW TAB (${st.newTab}); you are now working in it, and the page above is that tab`);
  if (st.closedTabs?.length) bits.push(`tab ${st.closedTabs.join(", ")} closed`);
  if (st.note) bits.push(st.note);
  if (!st.newTab && st.ok && st.urlChanged === false && st.titleChanged === false) bits.push("the address and title did not change");
  return bits.length ? `\nWHAT CHANGED: ${bits.join("; ")}.\n` : "";
}

// Sign-in pages: the person types their own password.
function passwordHint(st) {
  return /(textbox|input)[^\n]*(password|passcode|one-time code|verification code)/i.test(st.snapshot || "")
    ? `\nThis page asks for a password or code. Do not type it. Fill in the username or email if the goal gives one, then use "ask" to tell the user to sign in (they click Take over in Tandem, sign in, and hand back).\n`
    : "";
}

function trimSnapshot(s, max = 9000) {
  if (!s) return "(empty)";
  return s.length > max ? s.slice(0, max) + "\n... (snapshot cut; scroll for more)" : s;
}

function actionScript(a) {
  const ref = (n) => (a.selector ? JSON.stringify("css=" + String(a.selector)) : JSON.stringify("@" + Number(n)));
  switch (a.action) {
    case "goto": {
      let url = String(a.url || "").trim();
      if (!/^[a-z]+:/i.test(url)) url = "https://" + url;
      return `await page.goto(${JSON.stringify(url)});`;
    }
    case "click":
      return `await page.click(${ref(a.ref)});\nawait page.waitForTimeout(700);`;
    case "fill":
      return `await page.fill(${ref(a.ref)}, ${JSON.stringify(String(a.text ?? ""))});` +
        (a.enter ? `\nawait page.keyboard.press("Enter");\nawait page.waitForTimeout(1500);` : "");
    case "press":
      return `await page.keyboard.press(${JSON.stringify(String(a.key || "Enter"))});\nawait page.waitForTimeout(800);`;
    case "scroll":
      return `await page.evaluate((d) => scrollBy(0, (d === "up" ? -1 : 1) * innerHeight * 0.8), ${JSON.stringify(a.direction || "down")});\nawait page.waitForTimeout(400);`;
    case "back":
      return `await page.evaluate(() => history.back());\nawait page.waitForTimeout(1200);`;
    case "look":
      return `await page.screenshot({ path: ${JSON.stringify(SHOT)} });`;
    case "read":
      if (a.what === "html") {
        return `out.read = await page.evaluate((sel) => { const el = sel ? document.querySelector(sel) : document.body; return el ? el.outerHTML.replace(/<(script|style|svg)[\\s\\S]*?<\\/\\1>/gi, "").slice(0, 8000) : "(no element matches " + sel + ")"; }, ${JSON.stringify(a.selector || "")});`;
      }
      return `out.read = await page.evaluate(() => document.body.innerText.replace(/\\n{3,}/g, "\\n\\n").slice(0, 12000));`;
    case "new_tab": {
      let url = String(a.url || "about:blank").trim();
      if (!/^[a-z]+:/i.test(url)) url = "https://" + url;
      return `page = await task.newPage();\nawait page.goto(${JSON.stringify(url)});`;
    }
    case "switch_tab":
      return `page = task.page(${JSON.stringify(String(a.label || "p1"))});`;
    default:
      return null;
  }
}

function describe(a) {
  switch (a.action) {
    case "goto": return `goto ${a.url}`;
    case "click": return `click ${a.selector ? a.selector : "@" + a.ref}`;
    case "fill": return `fill ${a.selector ? a.selector : "@" + a.ref} "${a.text}"${a.enter ? " + Enter" : ""}`;
    case "press": return `press ${a.key}`;
    case "scroll": return `scroll ${a.direction || "down"}`;
    case "look": return "look (screenshot)";
    case "read": return `read ${a.what || "text"}${a.selector ? " " + a.selector : ""}`;
    case "new_tab": return `new tab ${a.url || ""}`;
    case "switch_tab": return `switch to ${a.label}`;
    default: return a.action;
  }
}

// ---- main loop ---------------------------------------------------------------------
async function main() {
  const tags = await fetch(`${OLLAMA}/api/tags`).then((r) => r.json()).catch(() => null);
  if (!tags) {
    say("error", `Ollama is not answering at ${OLLAMA}. Start it with: sudo systemctl start ollama`);
    return 1;
  }
  if (!tags.models?.some((m) => m.name === opt.model || m.name === `${opt.model}:latest`)) {
    say("error", `Model ${opt.model} is not pulled. Run: ollama pull ${opt.model}`);
    return 1;
  }

  const first = opt.cont ? await round("") : await runCli(`
const task = await createTaskSpace(${JSON.stringify(space)});
const page = task.page("p1");
await page.goto(${JSON.stringify(opt.start)});
console.log("@@STATE " + JSON.stringify({ ok: true, url: await page.url(), title: await page.title(), snapshot: await page.snapshot() }));
`);
  if (!first.ok) {
    say("error", first.fatal ? "Tandem is not running. Start it with: tandem-browser open" : `Could not start: ${first.error}`);
    return 1;
  }
  say("info", `▶ ${opt.model} in Agent Space "${space}": ${goal}`);

  const history = [];
  let pendingImage = null;
  let lastRead = null;
  const notes = [];
  // Where each tab came from, so Qwen can tell a sign-in tab from the page that opened it.
  const origins = { p1: "the task's first tab" };
  let state = first;
  for (let step = 1; step <= opt.steps; step++) {
    const last3 = history.slice(-3).map((h) => h.split(" → ")[0]);
    const prevTurn = history.slice(-4).filter((h) => h.startsWith("switch to")).length >= 2
      ? "\nYou are switching tabs back and forth. Check NOTES and finish the goal." : "";
    const repeatHint = last3.length === 3 && new Set(last3).size === 1
      ? "\nYou have repeated the same action 3 times. Do something different (read text, another link, go back, or answer)."
      : "";
    const recent = history.slice(-8).map((h, i) => `${i + 1}. ${h}`).join("\n") || "(none yet)";
    const user = `${opt.context ? `EARLIER IN THIS CHAT:\n${opt.context}\n\n` : ""}GOAL: ${goal}

NOTES: ${notes.length ? notes.join(" | ") : "(none)"}

STEPS SO FAR:
${recent}

${state.ok ? "" : `LAST ACTION FAILED: ${state.error}\n\n`}${tabList(state, origins)}CURRENT PAGE: ${state.title} — ${state.url}
${trimSnapshot(state.snapshot)}
${lastRead ? `\nRESULT OF YOUR READ:\n${lastRead}\n` : ""}${changeNote(state)}${passwordHint(state)}${repeatHint}${prevTurn}

Reply with one JSON action.`;
    const t0 = Date.now();
    const msg = { role: "user", content: user };
    if (pendingImage) {
      msg.content += "\n\nThe attached image is a screenshot of the current page.";
      msg.images = [pendingImage];
      pendingImage = null;
    }
    let a = null;
    for (let tries = 0; tries < 2 && !a; tries++) {
      a = parseAction(await chat([{ role: "system", content: SYSTEM }, msg]));
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    if (!a || !a.action) {
      history.push("(model gave no valid action)");
      say("error", `no valid action from the model (${secs}s)`);
      continue;
    }
    if (a.thought) say("thought", a.thought);
    if (a.note && typeof a.note === "string" && !notes.includes(a.note.trim())) {
      notes.push(a.note.trim().slice(0, 300));
      if (notes.length > 8) notes.shift();
      say("note", a.note.trim());
    }

    if (a.action === "done" || a.action === "ask") {
      const text = a.answer || a.question || "";
      say(a.action, text);
      await finish();
      return 0;
    }
    const body = actionScript(a);
    if (!body) {
      history.push(`unknown action ${JSON.stringify(a.action)}`);
      say("error", `unknown action ${a.action}`);
      continue;
    }
    say("action", `${describe(a)}  (${secs}s)`);
    const before = state.url;
    const from = current;
    state = await round(body, { follow: a.action !== "new_tab" && a.action !== "switch_tab" });
    lastRead = state.read || null;
    if (state.label) current = state.label;
    if (state.newTab) origins[state.newTab] = `opened from ${from} by your action "${describe(a)}"`;
    if (a.action === "new_tab" && state.label && !origins[state.label]) origins[state.label] = "opened by you (new_tab)";
    if (state.fatal) {
      say("error", "Tandem closed or is not running.");
      return 1;
    }
    if ((a.action === "look" && state.ok) || state.autoShot) {
      try {
        pendingImage = fs.readFileSync(SHOT).toString("base64");
        fs.rmSync(SHOT, { force: true });
      } catch {}
    }
    if (state.newTab) say("info", `↪ a new tab opened (${state.newTab}): ${state.title || state.url}. Following it.`);
    const result = state.ok
      ? (a.action === "read" ? "read shown below" : a.action === "look" ? "screenshot attached"
        : state.newTab ? `opened a new tab ${state.newTab} (${state.title}); you are in it now`
        : state.url !== before ? `now at ${state.title}` : state.titleChanged ? "page changed" : "no visible change")
      : `FAILED: ${state.error}`;
    if (!state.ok) say("error", state.error);
    history.push(`${describe(a)} → ${result}${a.thought ? ` (because: ${String(a.thought).slice(0, 140)})` : ""}`);
    if (state.error && /hard stop|user control|USER_IN_CONTROL/i.test(state.error)) {
      say("ask", "You took over the Space, so I stopped. Hand it back and tell me to continue.");
      return 0;
    }
  }
  say("ask", `I stopped after ${opt.steps} steps without finishing. Tell me how to continue.`);
  await finish();
  return 0;
}

async function finish() {
  if (!opt.finish) return;
  // Hand the Space to the user with its page, or close it.
  await runCli(`
const task = await useTaskSpace(${JSON.stringify(space)});
await task.finish({ keep: ${opt.keep ? '["p1"]' : "[]"} });
console.log("@@STATE {}");
`);
  if (opt.keep && !opt.json) console.log(`(The page stays open in Tandem as Space "${space}".)`);
}

process.exitCode = await main();
