#!/usr/bin/env node
// tandem-qwen: a local Qwen model (through Ollama) works in its own Tandem
// Agent Space. Each step it reads the page (a numbered list of buttons, links
// and fields) and picks one action. Acting, reading and the sign-in rules are
// in tandem.mjs, shared with the MCP server.
//
//   tandem-qwen "find the YC Startup School playlist on YouTube"
//   tandem-qwen --model qwen2.5-coder --steps 30 "goal"
import path from "node:path";
import fs from "node:fs";
import { PERSON_HAS_CONTROL, Session, runScript } from "./tandem.mjs";
import { hostOf, isSecretLine, noSignIn } from "./sign-in-guard.mjs";

// 8k tokens of context keeps the 8B model entirely on an 8 GB GPU; 16k spills onto the
// CPU and runs several times slower. Page outlines are trimmed to fit.
const CTX = Number(process.env.TANDEM_QWEN_CTX) || 8192;
const PAGE_CHARS = CTX >= 16384 ? 12000 : 6500;
// Ollama keeps a safety margin and leaves part of the model on the CPU; at 8k context the
// whole model fits an 8 GB GPU, so ask for every layer there (TANDEM_QWEN_GPU_LAYERS=0 to let Ollama decide).
let gpuLayers = process.env.TANDEM_QWEN_GPU_LAYERS !== undefined ? Number(process.env.TANDEM_QWEN_GPU_LAYERS) : CTX <= 8192 ? 999 : 0;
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

// ---- the browser -------------------------------------------------------------------
const session = new Session(space, { max: PAGE_CHARS });
const NAMES = { signIn: '{"action":"sign_in"}', more: '{"action":"more"}', search: '{"action":"find"}' };

// Qwen's words for an action -> the shared one (see actions.mjs).
function toAction(a) {
  const el = a.selector ? { selector: String(a.selector) } : { ref: Number(a.ref) };
  switch (a.action) {
    case "goto": return { do: "goto", url: a.url };
    case "click": return { do: "click", ...(a.text && a.ref == null && !a.selector ? { text: String(a.text) } : el) };
    case "fill": return { do: "fill", ...el, value: String(a.text ?? ""), enter: Boolean(a.enter) };
    case "press": return { do: "press", key: String(a.key || "Enter") };
    case "scroll": return { do: "scroll", direction: a.direction };
    case "back": return { do: "back" };
    case "sign_in": return { do: "sign_in", user: String(a.user || "") };
    case "wait":
    case "look": return { do: "look", shot: SHOT, shotAlways: true };
    case "read": return { do: "read", what: a.what, selector: a.what === "html" ? a.selector : "", max: a.what === "html" ? 8000 : PAGE_CHARS };
    case "new_tab": return { do: "new_tab", url: a.url };
    case "switch_tab": return { do: "switch_tab", label: String(a.label || "p1") };
    default: return null;
  }
}

// One action; the result also holds the page as Qwen gets to see it.
let pageText = "";
async function round(action, opts) {
  const r = await session.run({ shot: SHOT, ...action }, opts);
  r.notes = session.notes(r, NAMES); // before the page is worded: it says what changed
  if (r.page != null) pageText = session.view(NAMES);
  else if (r.read == null) pageText = `(could not read the page: ${r.unread || r.error || "no page"})`;
  r.snapshot = pageText;
  return r;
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
current page: all of a short page, or the part of a long one that is on screen. One element
per line, indented, like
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
  {"action":"find","text":"Careers"}                  find words anywhere on a long page, with the refs to
                                                      click (the quickest way to a link, button or field)
  {"action":"more"}                                   show the next part of a long page
  {"action":"scroll","direction":"down"}              scroll, for pages that load more as you go down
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
- A ref keeps its number while the element exists. "read" results have no refs: to click something you found
  by reading, use {"action":"click","text":"..."} with its visible text.
- CSS selectors are plain CSS: no :contains() or other made-up pseudo-classes.
- Prefer search boxes and visible links over guessing URLs, but goto is fine for well-known sites.
- If the page does not change after an action, try something different.
- Ignore cookie banners and go on with the goal. Never accept optional cookies.
- Never type passwords, card numbers or personal data, never buy, post, send or delete:
  use "ask" instead, so the user does it. "Sign in with ..." buttons are the user's too, unless
  the page says Auto sign-in is on.
- When the snapshot already shows the answer, use "done" right away with the facts.
- To type in a box use "fill" straight away; clicking it first does nothing. Then run the search: "enter": true, or its Search button.
- Numbers and lists on the page before your search are not its results. Finish only when the search was run.
- A filter or dropdown button usually opens a list: after clicking it, pick an option from what is new instead of clicking the button again.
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
      options: { temperature: 0.2, num_ctx: CTX, ...(gpuLayers ? { num_gpu: gpuLayers } : {}) },
      keep_alive: "10m",
    }),
  });
  if (!res.ok) {
    const problem = (await res.text()).slice(0, 300);
    if (gpuLayers && /out of memory|insufficient memory|unable to allocate/i.test(problem)) {
      gpuLayers = 0; // other programs use the graphics card too: let Ollama decide what fits
      say("info", "The graphics card is out of memory, so Qwen runs partly on the processor now. That is slower.");
      return chat(messages);
    }
    throw new Error(`Ollama ${res.status}: ${problem}`);
  }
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
    return `  ${label === session.tab ? "▶" : " "} ${t}${origins[label] ? ` — ${origins[label]}` : ""}`;
  });
  return `TABS IN THIS TASK (▶ = the one you are in; switch_tab to change):\n${lines.join("\n")}\n`;
}

// Sign-in pages: the person types their own password.
function passwordHint() {
  if (session.savedLogins) return ""; // the page's note says how to sign in
  return session.lines.some((l) => isSecretLine(l.text))
    ? `\nThis page asks for a password or code. Do not type it. Fill in the username or email if the goal gives one, then use "ask" to tell the user to sign in (they click Take over in Tandem, sign in, and hand back).\n`
    : "";
}

function describe(a) {
  switch (a.action) {
    case "goto": return `goto ${a.url}`;
    case "click": return `click ${a.text ? `"${a.text}"` : a.selector ? a.selector : "@" + a.ref}`;
    case "search": return `search "${a.query}"`;
    case "fill": return `fill ${a.selector ? a.selector : "@" + a.ref} "${a.text}"${a.enter ? " + Enter" : ""}`;
    case "press": return `press ${a.key}`;
    case "sign_in": return "sign in with the saved password";
    case "scroll": return `scroll ${a.direction || "down"}`;
    case "look": return "look (screenshot)";
    case "read": return `read ${a.what || "text"}${a.selector ? " " + a.selector : ""}`;
    case "find": return `find "${a.text}"`;
    case "more": return "more of the page";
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
  const r = await runScript(`
const name = ${JSON.stringify(session.space)};
const there = (await listTaskSpaces()).some((s) => s.name === name);
const task = there ? await useTaskSpace(name) : await createTaskSpace(name);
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
  const first = opt.cont ? await round({ do: "look" }) : await round({ do: "goto", url: startUrl }, { fresh: true });
  if (first.fatal || !first.url) {
    say("error", first.fatal ? "Tandem is not running. Start it with: tandem-browser open" : `Could not start: ${first.error}`);
    return 1;
  }

  const history = [];
  let sentBack = 0;
  let nudge = "";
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
${state.snapshot}
${lastRead ? `\nRESULT OF YOUR READ:\n${lastRead}\n` : ""}${state.notes ? `\n${state.notes}\n` : ""}${passwordHint()}${repeatHint}${prevTurn}${nudge}

Reply with one JSON action.`;
    nudge = "";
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
    // Small models like to answer with what the page shows before their search was run.
    const box = session.lines.find((l) => l.ref && /^(textbox|searchbox|combobox)$/.test(l.role) && /search/i.test(l.name));
    if (a.action === "done" && box && sentBack < 2 && /\bsearch/i.test(goal) && !history.some((h) => /^(fill|search|find) |^goto \S*[?&]/.test(h))) {
      sentBack++;
      notes.length = 0; // they are about the page before the search
      say("info", "It has not searched yet, so it goes on.");
      history.push("done → REFUSED: the search has not been run");
      nudge = `\nYou answered too early: the search has not been run, so what the page shows is NOT the result. Your next action must be:\n{"action":"fill","ref":${box.ref},"text":"<the words to search for>","enter":true}\n`;
      continue;
    }
    if (a.action === "done" || a.action === "ask") {
      const text = a.answer || a.question || "";
      record(state, a, { ok: true });
      say(a.action, text);
      await finish();
      return 0;
    }
    // The same action three times in a row is refused: make Qwen try something else.
    const sig = describe(a);
    const lastSigs = history.slice(-3).map((h) => h.split(" → ")[0]);
    const last6 = history.slice(-6).map((h) => h.split(" → ")[0]);
    if ((lastSigs.length === 3 && lastSigs.every((x) => x === sig)) || (a.action === "click" && last6.filter((x) => x === sig).length >= 3)) {
      history.push(`${sig} → REFUSED: you already did exactly this 3 times in a row and it did not help. Choose a DIFFERENT action (another element, pressing Enter, a different button, or done/ask).`);
      say("info", `Refused a 4th "${sig}" in a row; asking for a different action.`);
      continue;
    }
    if (a.action === "find" || a.action === "more") {
      say("action", `${sig}  (${secs}s)`);
      const text = a.action === "find" ? await session.find(a.text) : await session.more();
      if (a.action === "find") lastRead = text.slice(0, 2500);
      else state = { ...state, ok: true, notes: "", snapshot: text };
      history.push(`${sig} → ${text.startsWith("FAILED") ? text.split("\n")[0] : "shown below"}`);
      continue;
    }
    const action = toAction(a);
    if (!action) {
      history.push(`unknown action ${JSON.stringify(a.action)}`);
      say("error", `unknown action ${a.action}`);
      continue;
    }
    say("action", `${describe(a)}  (${secs}s)`);
    const before = state.url;
    const from = session.tab;
    const seen = state;
    state = await round(action);
    record(seen, a, state);
    if (state.refused && state.error === noSignIn(hostOf(before))) return signInIsYours();
    lastRead = state.read || null;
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
        : state.url !== before ? `now at ${state.title}` : /WHAT CHANGED: nothing/.test(state.notes) ? "no visible change" : "page changed")
      : `FAILED: ${state.error}`;
    if (!state.ok) say("error", state.error);
    history.push(`${describe(a)} → ${result}${a.thought ? ` (because: ${String(a.thought).slice(0, 140)})` : ""}`);
    if (state.error === PERSON_HAS_CONTROL) {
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
  await runScript(`
const task = await useTaskSpace(${JSON.stringify(session.space)});
await task.finish({ keep: ${opt.keep ? '["p1"]' : "[]"} });
console.log("@@STATE {}");
`);
  if (opt.keep && !opt.json) console.log(`(The page stays open in Tandem as Space "${space}".)`);
}

process.exitCode = await main();
