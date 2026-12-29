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
import { isSignInClick, lineFor, selectorCheck, SIGN_IN_STOP } from "./sign-in-guard.mjs";

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const CLI = process.env.TANDEM_BROWSER || (fs.existsSync(path.join(here, "..", "cli", "tandem-browser.mjs")) ? path.join(here, "..", "cli", "tandem-browser.mjs") : "tandem-browser");
// 8k tokens of context keeps the 8B model entirely on an 8 GB GPU; 16k spills onto the
// CPU and runs several times slower. Page outlines are trimmed to fit.
const CTX = Number(process.env.TANDEM_QWEN_CTX) || 8192;
const PAGE_CHARS = CTX >= 16384 ? 12000 : 6500;
// Ollama keeps a safety margin and leaves part of the model on the CPU; at 8k context the
// whole model fits an 8 GB GPU, so ask for every layer there (TANDEM_QWEN_GPU_LAYERS=0 to let Ollama decide).
const GPU_LAYERS = process.env.TANDEM_QWEN_GPU_LAYERS !== undefined ? Number(process.env.TANDEM_QWEN_GPU_LAYERS) : CTX <= 8192 ? 999 : 0;
const OLLAMA = process.env.OLLAMA_HOST ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, "")}` : "http://127.0.0.1:11434";

// ---- arguments -----------------------------------------------------------------
const args = process.argv.slice(2);
const opt = { plan: true, model: "qwen3-vl:8b-instruct", steps: 25, start: "https://duckduckgo.com", keep: true, json: false, space: null, cont: false, context: "", finish: true };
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
  else if (a === "--no-finish") opt.finish = false;
  else if (a === "--no-plan") opt.plan = false; // skip the research-and-plan stage // leave the Space with the agent for follow-ups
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
    const icon = { thought: "💭", action: "   →", note: "   📝", error: "   ✗", done: "\n✅ Done:", ask: "\n✋ Needs you:", info: "", plan: "🗺  Plan:\n", search: "🔎" }[type] ?? "";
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
  out.snapshot = await page.snapshot({ scope: "full_page" });
  // Pages built by JavaScript (Workday, many sign-in pages) report "loaded" before
  // their content exists: wait a little for it instead of reporting a blank page.
  for (let i = 0; i < 6 && out.snapshot.split(String.fromCharCode(10)).filter((l) => l.includes("[ref=")).length < 3; i++) {
    await page.waitForTimeout(1000);
    out.snapshot = await page.snapshot({ scope: "full_page" });
  }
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

// ---- recording (off unless TANDEM_RECORD names a folder) ---------------------------
// One private file per task, one line per step: the page, the action and whether it worked.
// Keep the files of tasks that went well and they can train a model. Nothing is uploaded.
const recordFile = process.env.TANDEM_RECORD && path.join(process.env.TANDEM_RECORD, `${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}-${goal.replace(/[^a-z0-9]+/gi, "-").slice(0, 50)}.jsonl`);
function record(state, action, result) {
  if (!recordFile) return;
  fs.mkdirSync(path.dirname(recordFile), { recursive: true, mode: 0o700 });
  fs.appendFileSync(recordFile, JSON.stringify({ j: space, act: `own: ${goal}`, goal, url: state.url, title: state.title, snapshot: state.snapshot, action, ok: result.ok, error: result.error }) + "\n", { mode: 0o600 });
}

// ---- the model -------------------------------------------------------------------
const SYSTEM = `You control a web browser to reach the user's goal. Each turn you get the
current page as an accessibility snapshot of the WHOLE page (not only what is on screen, so
you rarely need to scroll to find something): one element per line, indented, like
  button "Search" [ref=4, ...]
  textbox "Email" value="..." [ref=7]
Refs are the numbers in [ref=N]. Reply with ONE JSON object and nothing else:
{"thought": "short reasoning", "note": "facts found so far (optional)", "action": "...", ...}
Actions:
  {"action":"goto","url":"https://..."}             open an address
  {"action":"click","ref":N}                          click an element from the snapshot
  {"action":"click","text":"Sign In"}                 click the element showing this text (good for
                                                      buttons and links on pages that keep changing)
  {"action":"fill","ref":N,"text":"..."}              replace a field's text
  {"action":"fill","ref":N,"text":"...","enter":true} fill then press Enter (to search)
  {"action":"press","key":"Enter"}                    press a key (Enter, Escape, Tab, PageDown)
  {"action":"scroll","direction":"down"}              see more of the page (down or up)
  {"action":"back"}                                   go back one page
  {"action":"read","what":"text"}                     read all visible text of the page at once (best
                                                      way to find facts; no need to scroll)
  {"action":"read","what":"html","selector":"form"}   read the HTML of part of the page (a CSS selector),
                                                      e.g. to find field names or ids for filling
  {"action":"click","selector":"css selector"}        click by plain CSS selector (from read html)
  {"action":"fill","selector":"#email","text":"..."}  fill by CSS selector
  {"action":"new_tab","url":"https://..."}            open a new tab and work in it
  {"action":"switch_tab","label":"p1"}                work in another open tab (labels in TABS)
  {"action":"look"}                                   get a screenshot of the page, when the text
                                                      snapshot is not enough (images, charts, layout,
                                                      captchas, "what does it look like")
  {"action":"search","query":"..."}                   look something up on the web (Google) without
                                                      leaving the page, e.g. "where is the sign in on X"
  {"action":"replan","why":"..."}                     the PLAN is wrong or you are stuck: make a new one
  {"action":"done","answer":"..."}                    goal reached; answer the user plainly
  {"action":"ask","question":"..."}                   stop and ask the user
Add "step_done": true to your reply when the page shows the current PLAN step is finished;
your action is then for the next step.
Rules:
- Follow the PLAN one step at a time.
- Refs exist only in the latest snapshot. "read" results have no refs: to click something you found
  by reading, use {"action":"click","text":"..."} with its visible text.
- CSS selectors are plain CSS: no :contains() or other made-up pseudo-classes.
- Prefer search boxes and visible links over guessing URLs, but goto is fine for well-known sites.
- If the page does not change after an action, try something different.
- Never type passwords, card numbers or personal data, never buy, post, send or delete:
  use "ask" instead, so the user does it.
- When the snapshot already shows the answer, use "done" right away with the facts.
- After typing into a search box, run the search: press Enter or click its Search button.
- A filter or dropdown button usually opens a list: after clicking it, pick an option from what APPEARED instead of clicking the button again.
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
      options: { temperature: 0.2, num_ctx: CTX, ...(GPU_LAYERS ? { num_gpu: GPU_LAYERS } : {}) },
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
// role + name of each element line of a snapshot (mapped to how to show it, with its ref),
// to see what a click opened or closed. Refs can change on a redraw, so they are not compared.
function elementNames(snapshot) {
  const out = new Map();
  for (const line of String(snapshot || "").split("\n")) {
    const m = /^\s*-?\s*(\w+)\s+"([^"]{1,80})"[^\n]*\[ref=(\d+)/.exec(line);
    if (m && !out.has(`${m[1]} "${m[2]}"`)) out.set(`${m[1]} "${m[2]}"`, `${m[1]} "${m[2]}" [ref=${m[3]}]`);
  }
  return out;
}

function changeNote(st) {
  const bits = [];
  if (st.newTab) bits.push(`your last action opened a NEW TAB (${st.newTab}); you are now working in it, and the page above is that tab`);
  if (st.closedTabs?.length) bits.push(`tab ${st.closedTabs.join(", ")} closed`);
  if (st.note) bits.push(st.note);
  if (st.appeared?.length) bits.push(`these elements APPEARED after your action (a menu, dropdown or dialog may have opened; pick from them next): ${st.appeared.join("; ")}`);
  if (st.disappeared) bits.push(`${st.disappeared} elements disappeared (clicking the same thing again may just close what opened)`);
  if (!st.newTab && st.ok && st.urlChanged === false && st.titleChanged === false && !st.appeared?.length) bits.push("the address and title did not change");
  return bits.length ? `\nWHAT CHANGED: ${bits.join("; ")}.\n` : "";
}

// Sign-in pages: the person types their own password.
function passwordHint(st) {
  return /(textbox|input)[^\n]*(password|passcode|one-time code|verification code)/i.test(st.snapshot || "")
    ? `\nThis page asks for a password or code. Do not type it. Fill in the username or email if the goal gives one, then use "ask" to tell the user to sign in (they click Take over in Tandem, sign in, and hand back).\n`
    : "";
}

function trimSnapshot(s, max = PAGE_CHARS) {
  if (!s) return "(empty)";
  return s.length > max ? s.slice(0, max) + "\n... (snapshot cut here; use read text or search the page for the rest)" : s;
}

// The stable locator the snapshot gives an element ([ref=N, loc=role:link[name="..."]]).
function locFor(snapshot, ref) {
  const m = /loc=(.*)\]\s*$/.exec(lineFor(snapshot, ref));
  return m ? m[1] : null;
}

// What to try, in order, for a click or fill: the ref, then the element's stable
// locator (refs go stale on pages that redraw), then its visible text.
function targetsFor(a, snapshot) {
  const out = [];
  if (a.text && a.action === "click") {
    const t = String(a.text).replace(/"/g, "");
    out.push(`text="${t}"`, `text=${t}`, `text=${t} >> nth=0`);
  }
  if (a.selector) {
    const sel = String(a.selector).replace(/:contains\((['"]?)(.*?)\1\)/g, ':has-text("$2")');
    out.push("css=" + sel);
  }
  if (a.ref != null && !a.selector) {
    out.push("@" + Number(a.ref));
    const loc = locFor(snapshot, a.ref);
    if (loc) out.push("loc=" + loc, "loc=" + loc + " >> nth=0");
    const name = /"([^"]{2,80})"/.exec(lineFor(snapshot, a.ref));
    if (name && a.action === "click") out.push(`text="${name[1]}"`);
  }
  return out;
}

// Try each target until one works; only element-finding errors move on to the next.
function tryTargets(targets, call) {
  return `{
  const targets = ${JSON.stringify(targets)};
  let lastErr = null;
  for (const t of targets) {
    try { ${call}; out.via = t; lastErr = null; break; }
    catch (e) { lastErr = e; if (!/ref|snapshot|match|element|selector|found|visible|strict|resolve/i.test(String(e?.message))) throw e; }
  }
  if (lastErr) throw lastErr;
}`;
}

function actionScript(a, snapshot) {
  switch (a.action) {
    case "goto": {
      let url = String(a.url || "").trim();
      if (!/^[a-z]+:/i.test(url)) url = "https://" + url;
      return `await page.goto(${JSON.stringify(url)}, { timeout: 30000 });`;
    }
    case "click":
      return (a.selector ? selectorCheck(a.selector) : "") + tryTargets(targetsFor(a, snapshot), "await page.click(t)") + `\nawait page.waitForTimeout(700);`;
    case "fill":
      return tryTargets(targetsFor(a, snapshot), `await page.fill(t, ${JSON.stringify(String(a.text ?? ""))})`) +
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
      return `out.read = await page.evaluate(() => document.body.innerText.replace(/\\n{3,}/g, "\\n\\n").slice(0, ${PAGE_CHARS}));`;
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
    case "click": return `click ${a.text ? `"${a.text}"` : a.selector ? a.selector : "@" + a.ref}`;
    case "search": return `search "${a.query}"`;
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

// ---- research and planning ---------------------------------------------------------
// A Google search in a short-lived tab of the agent's Space (a real browser, so
// search engines answer it), read as text: results, "People also ask", and the
// AI overview when Google shows one. The agent's working tab is not touched.
async function research(query) {
  const r = await runCli(`
let task;
try { task = await useTaskSpace(${JSON.stringify(space)}); } catch { task = await createTaskSpace(${JSON.stringify(space)}); }
const p = await task.newPage();
let text = "";
try {
  await p.goto("https://www.google.com/search?hl=en&q=" + encodeURIComponent(${JSON.stringify(String(query))}));
  await p.waitForTimeout(800);
  text = await p.evaluate(() => {
    const main = document.querySelector("#center_col") || document.querySelector("#search") || document.body;
    return main.innerText.replace(/\\n{2,}/g, "\\n").slice(0, 3500);
  });
} finally { try { await p.close(); } catch {} }
console.log("@@STATE " + JSON.stringify({ ok: true, text }));
`);
  return r.ok ? r.text : `(search failed: ${r.error})`;
}

const PLAN_SYSTEM = `You plan browser tasks for an agent that controls a web browser.
Reply with ONE JSON object and nothing else.`;

// Research the goal on the web, then write a numbered plan the agent follows.
async function makePlan(progress = "") {
  const q = parseAction(await chat([
    { role: "system", content: PLAN_SYSTEM },
    { role: "user", content: `GOAL: ${goal}\n${opt.context ? `EARLIER IN THIS CHAT:\n${opt.context}\n` : ""}${progress}\nWhat ONE web search would best help plan this (the right website, where its buttons are, how its sign-in works)? Reply {"query": "..."}, or {"query": ""} if none is needed.` },
  ]));
  let found = "";
  if (q?.query) {
    say("search", `Looking up: ${q.query}`);
    found = await research(q.query);
  }
  const plan = parseAction(await chat([
    { role: "system", content: PLAN_SYSTEM },
    { role: "user", content: `GOAL: ${goal}\n${opt.context ? `EARLIER IN THIS CHAT:\n${opt.context}\n` : ""}${progress}
${found ? `WEB SEARCH RESULTS for "${q.query}":\n${found}\n` : ""}
Write a short plan (3 to 8 steps) the browser agent will follow. Each step is one thing to do on a page and how to tell it worked.
Use facts from the search results: the exact website address, the names of buttons and links. The agent never types passwords: a sign-in step ends with the user signing in.
Reply {"start_url": "https://... (the best first page)", "steps": ["...", "..."], "facts": ["useful facts from the search, short"]}` },
  ]));
  if (!plan?.steps?.length) return null;
  return {
    start: typeof plan.start_url === "string" && /^https?:\/\//.test(plan.start_url) ? plan.start_url : null,
    steps: plan.steps.slice(0, 8).map((t) => ({ text: String(t), done: false })),
    facts: (plan.facts || []).slice(0, 6).map(String),
  };
}

function planText(plan) {
  if (!plan) return "";
  const cur = plan.steps.findIndex((st) => !st.done);
  const lines = plan.steps.map((st, i) => `  ${st.done ? "✓" : i === cur ? "▶" : " "} ${i + 1}. ${st.text}`);
  return `PLAN (▶ = the step you are on):\n${lines.join("\n")}\n${plan.facts.length ? `FACTS FROM RESEARCH: ${plan.facts.join(" | ")}\n` : ""}`;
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

  say("info", `▶ ${opt.model} in Agent Space "${space}": ${goal}`);
  let plan = opt.plan ? await makePlan() : null;
  if (plan) say("plan", plan.steps.map((st, i) => `${i + 1}. ${st.text}`).join("\n"));
  const startUrl = plan?.start || opt.start;
  const first = opt.cont ? await round("") : await runCli(`
let task;
try { task = await useTaskSpace(${JSON.stringify(space)}); } catch { task = await createTaskSpace(${JSON.stringify(space)}); }
const page = task.page("p1");
let loadNote = "";
try { await page.goto(${JSON.stringify(startUrl)}, { timeout: 30000 }); }
catch (e) { loadNote = "The first page loaded slowly or not fully: " + String(e?.message || e).split(String.fromCharCode(10))[0].slice(0, 160); }
let snap = await page.snapshot({ scope: "full_page" });
for (let i = 0; i < 6 && snap.split(String.fromCharCode(10)).filter((l) => l.includes("[ref=")).length < 3; i++) {
  await page.waitForTimeout(1000);
  snap = await page.snapshot({ scope: "full_page" });
}
console.log("@@STATE " + JSON.stringify({ ok: true, note: loadNote || undefined, url: await page.url(), title: await page.title(), snapshot: snap }));
`);
  if (!first.ok) {
    say("error", first.fatal ? "Tandem is not running. Start it with: tandem-browser open" : `Could not start: ${first.error}`);
    return 1;
  }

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
    const lastTwo = history.slice(-2);
    const unreachable = lastTwo.length === 2 && lastTwo.every((h) => h.startsWith("goto ") && /FAILED: .*(timed out|ERR_)/.test(h)) && lastTwo[0].split(" → ")[0] === lastTwo[1].split(" → ")[0]
      ? "\nThat address did not load twice in a row: the site is not reachable right now. Do not try it again. Use search to find another address for what you need (for example the site's help or sign-in page on another domain), or ask the user."
      : "";
    const reads = history.slice(-2).filter((h) => h.startsWith("read ")).length === 2
      ? '\nYou have read the page twice already. To click something you saw in the text, use {"action":"click","text":"<its exact visible text>"} now.'
      : "";
    const kinds = history.slice(-4).map((h) => h.split(" ")[0]);
    const pingPong = kinds.length === 4 && kinds[1] === "back" && kinds[3] === "back" && kinds[0] === kinds[2]
      ? "\nYou keep opening something and going back. Stop doing that. If NOTES or the page already answer the goal, use done now; otherwise pick a different element (for example a link whose text is the thing you need, like \"25 comments\")."
      : "";
    const repeatHint = pingPong || reads || unreachable || (last3.length === 3 && new Set(last3).size === 1
      ? "\nYou have repeated the same action 3 times. Do something different (read text, another link, go back, or answer)."
      : "");
    const recent = history.slice(-8).map((h, i) => `${i + 1}. ${h}`).join("\n") || "(none yet)";
    const user = `${opt.context ? `EARLIER IN THIS CHAT:\n${opt.context}\n\n` : ""}GOAL: ${goal}

${planText(plan)}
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

    if (a.step_done && plan) {
      const cur = plan.steps.find((st) => !st.done);
      if (cur) { cur.done = true; say("info", `✓ step done: ${cur.text}`); }
    }
    if (a.action === "search") {
      say("search", `Looking up: ${a.query}`);
      lastRead = `RESULTS FOR "${a.query}":\n${await research(a.query || goal)}`;
      history.push(`search "${a.query}" → results shown below`);
      continue;
    }
    if (a.action === "replan") {
      say("info", `Replanning: ${a.why || "stuck"}`);
      const progress = `PROGRESS SO FAR (current page: ${state.title} — ${state.url}):\n${history.slice(-8).join("\n")}\nThe old plan did not work${a.why ? ` (${a.why})` : ""}.`;
      plan = (await makePlan(progress)) || plan;
      if (plan) say("plan", plan.steps.map((st, i) => `${i + 1}. ${st.text}`).join("\n"));
      history.push(`replan → new plan`);
      continue;
    }
    if (a.action === "done" || a.action === "ask") {
      const text = a.answer || a.question || "";
      record(state, a, { ok: true });
      say(a.action, text);
      await finish();
      return 0;
    }
    if (isSignInClick(a, state.snapshot)) return signInIsYours();
    // The same action three times in a row is refused: make Qwen try something else.
    const sig = describe(a);
    const lastSigs = history.slice(-3).map((h) => h.split(" → ")[0]);
    const last6 = history.slice(-6).map((h) => h.split(" → ")[0]);
    if ((lastSigs.length === 3 && lastSigs.every((x) => x === sig)) || (a.action === "click" && last6.filter((x) => x === sig).length >= 3)) {
      history.push(`${sig} → REFUSED: you already did exactly this 3 times in a row and it did not help. Choose a DIFFERENT action (another element, pressing Enter, a different button, or done/ask).`);
      say("info", `Refused a 4th "${sig}" in a row; asking for a different action.`);
      continue;
    }
    const body = actionScript(a, state.snapshot);
    if (!body) {
      history.push(`unknown action ${JSON.stringify(a.action)}`);
      say("error", `unknown action ${a.action}`);
      continue;
    }
    say("action", `${describe(a)}  (${secs}s)`);
    const before = state.url;
    const from = current;
    const oldElems = elementNames(state.snapshot);
    const seen = state;
    state = await round(body, { follow: a.action !== "new_tab" && a.action !== "switch_tab" });
    record(seen, a, state);
    if (state.ok && !state.newTab && state.url === before) {
      const now = elementNames(state.snapshot);
      const fresh = [...now].filter(([k]) => !oldElems.has(k)).map(([, v]) => v);
      const gone = [...oldElems.keys()].filter((k) => !now.has(k));
      if (fresh.length) state.appeared = fresh.slice(0, 15);
      if (gone.length) state.disappeared = gone.length;
    }
    if (state.error?.includes(SIGN_IN_STOP)) return signInIsYours();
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

async function signInIsYours() {
  say("ask", "Signing in is your step: I don't press sign-in buttons. Take over, sign in, hand the Space back and tell me to continue.");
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
