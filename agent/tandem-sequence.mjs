#!/usr/bin/env node
// tandem-sequence: runs a Sequence (a flowchart of steps) with Claude in one Agent Space.
//
//   agent/tandem-sequence.mjs --file sequence.json --run-dir DIR [--space NAME] [--json] [--step]
//
// A sequence is {name, steps: [{id, kind, text, review, yes, no}]}:
//   kind "do"    Claude does the step in the Space.
//   kind "each"  Claude does the step once for every item the last list-making step found.
//   kind "you"   the person does this step (sign in, pay...): the run pauses with the
//                step's text as instructions until they press Continue.
//   kind "if"    Claude checks the condition; the run goes to `yes` or `no`
//                ("next", "skip" = the step after next, "end", or a step id).
//   review: true pauses after the step until the person presses Continue.
//
// Control commands arrive on stdin, one per line: pause, resume, step, continue, stop.
// Results go to the run folder: steps/NN-ID.json, result.json, result.csv, summary.txt, log.jsonl.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import { runClaude, baseRules, defaultModel } from "./claude-run.mjs";
import { runQwen, structure, qwenModel } from "./qwen-run.mjs";

const opt = { json: false, file: "", runDir: "", space: "", step: false, model: defaultModel(), previous: "", unattended: false };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") opt.json = true;
  else if (a === "--file") opt.file = argv[++i];
  else if (a === "--run-dir") opt.runDir = argv[++i];
  else if (a === "--space") opt.space = argv[++i];
  else if (a === "--step") opt.step = true;
  else if (a === "--model") opt.model = argv[++i];
  else if (a === "--agent") opt.agent = argv[++i];
  else if (a === "--previous") opt.previous = argv[++i]; // an earlier run's folder, to mark what is new
  else if (a === "--unattended") opt.unattended = true; // a scheduled run: nobody is watching
}
if (!opt.file || !opt.runDir) {
  console.error("usage: tandem-sequence.mjs --file sequence.json --run-dir DIR [--space NAME] [--step]");
  process.exit(2);
}
const seq = JSON.parse(fs.readFileSync(opt.file, "utf8"));
const steps = (seq.steps || []).filter((s) => String(s.text || "").trim());
if (!steps.length) {
  console.error("This sequence has no steps.");
  process.exit(2);
}
const agent = (opt.agent || seq.agent) === "qwen" ? "qwen" : "claude";
const space = opt.space || `seq-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
const MAX_STEP_RUNS = 60; // guards against a decision loop that never ends
const MAX_ITEMS = Number(seq.maxItems) || 20;

fs.mkdirSync(path.join(opt.runDir, "steps"), { recursive: true });
const logFile = fs.openSync(path.join(opt.runDir, "log.jsonl"), "a");
function emit(obj) {
  fs.writeSync(logFile, JSON.stringify({ t: new Date().toISOString(), ...obj }) + "\n");
  if (opt.json) process.stdout.write(JSON.stringify(obj) + "\n");
  else if (obj.type === "flow") {}
  else console.log(obj.type === "action" ? `   → ${obj.text}` : `${obj.type}: ${obj.text}`);
}
const say = (type, text) => emit({ type, text });

// ---- flow state, sent to Tandem whenever it changes ----
const flow = {
  name: seq.name || "Sequence",
  steps: steps.map((s) => ({ id: s.id, kind: s.kind || "do", text: s.text, review: Boolean(s.review), yes: s.yes, no: s.no })),
  current: null,
  state: "running",
  done: [],
  skipped: [],
  failed: null,
  item: "",
  runDir: opt.runDir,
};
const sendFlow = () => emit({ type: "flow", flow });

// ---- control from Tandem (stdin) ----
let mode = opt.step ? "step" : "run"; // run | step | pause
let wake = null;
let stopping = false;
let current = null; // the Claude run in progress
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const cmd = line.trim();
  if (cmd === "pause") { mode = "pause"; say("info", "Pausing after the current step."); }
  else if (cmd === "resume" || cmd === "continue") { mode = "run"; wake?.(); }
  else if (cmd === "step") { mode = "step"; wake?.(); }
  else if (cmd === "stop") { stopping = true; current?.stop(); wake?.(); }
});
process.on("SIGTERM", () => { stopping = true; current?.stop(); wake?.(); });

async function waitHere(state, why) {
  flow.state = state;
  sendFlow();
  if (why) say("ask", why);
  await new Promise((r) => (wake = r));
  wake = null;
  if (!stopping) { flow.state = "running"; sendFlow(); }
}

// ---- running steps ----
const resultSchema = {
  type: "object",
  properties: {
    summary: { type: "string", description: "What you did and found in this step, in one to three plain sentences." },
    items: {
      type: "array",
      description: "If the step produced a list (results, listings, links...), one object per entry with short string fields such as title, url, price. Otherwise leave empty.",
      items: { type: "object", additionalProperties: { type: "string" } },
    },
    passed: { type: "boolean", description: "For a check or decision step: true if the condition holds, false if not." },
  },
  required: ["summary"],
};

const sessionId = randomUUID();
let started = false;
const results = []; // {step, kind, summary, items, passed}
let lastItems = [];

const overview = steps.map((s, i) => `${i + 1}. ${s.kind === "each" ? "[for each item] " : s.kind === "if" ? "[check] " : s.kind === "you" ? "[the person does this, not you] " : ""}${s.text}`).join("\n");
const rules = `${baseRules(space)}
- You are running an automated job (a Sequence) step by step. Do only the step you are given, on your own, without asking questions: make reasonable choices and mention assumptions in the summary.
- If a step needs something only the person can do (a password, a payment, sending or posting), do not do it: say so in the summary and set passed to false.
- When the step is finished, return the structured result.`;

const trim = (v, n = 6000) => {
  const s = JSON.stringify(v);
  return s.length > n ? s.slice(0, n) + "…(cut)" : s;
};

// Qwen gets a short plain instruction and answers in words; structure() turns the answer
// into the result shape. Claude returns the shape directly.
let qwenStarted = false;
const fellBack = []; // steps Claude finished after Qwen could not

async function agentStep(prompt, { fresh = false, qwenTask, stepText, kind } = {}) {
  if (agent === "qwen") {
    let shown = qwenStarted;
    const sayQ = (type, text) => {
      say(type, text);
      if (!shown && type === "action") {
        shown = true;
        say("info", `Working in Agent Space "${space}".`); // Tandem shows the Space when it sees this
      }
    };
    const run = runQwen({ task: qwenTask, space, cont: qwenStarted, say: sayQ });
    current = run;
    const r = await run;
    current = null;
    if (!r.ok) {
      // Qwen couldn't finish this step: let Claude try it in the same Space, unless the
      // person is needed (sign-in, takeover) or the run is being stopped.
      if (stopping || r.needsPerson) return { ok: false, error: r.error };
      say("info", `Qwen couldn't finish this step (${String(r.error).slice(0, 120)}). Trying it with Claude.`);
      fellBack.push(stepText);
      return claudeStep(prompt, { fresh: true });
    }
    qwenStarted = true;
    const data = await structure({ step: stepText, kind, answer: r.text, notes: r.notes, schema: resultSchema });
    return { ok: true, text: r.text, data };
  }
  return claudeStep(prompt, { fresh });
}

async function claudeStep(prompt, { fresh = false } = {}) {
  const run = runClaude({
    prompt,
    space,
    sessionId: fresh ? undefined : sessionId,
    resume: fresh ? false : started,
    model: opt.model,
    rules,
    schema: resultSchema,
    say,
    announce: !started && !fresh,
  });
  current = run;
  const r = await run;
  current = null;
  if (!fresh) started = true;
  return r;
}

function target(where, index) {
  if (!where || where === "next") return index + 1;
  if (where === "skip") return index + 2;
  if (where === "end") return steps.length;
  const j = steps.findIndex((s) => s.id === where);
  return j >= 0 ? j : index + 1;
}

async function runStep(s, i) {
  const n = `Step ${i + 1} of ${steps.length}`;
  if (s.kind === "you") {
    await waitHere("review", `Your turn: ${s.text}\nPress Take over to use the Space; press Hand back when you are done and the run continues.${opt.unattended ? " (This scheduled run is waiting for you.)" : ""}`);
    if (stopping) return { summary: "Stopped.", items: [] };
    started && say("info", "Thanks, continuing.");
    return { summary: `Done by you: ${s.text}`, items: [] };
  }
  if (s.kind === "each") {
    const list = lastItems.slice(0, MAX_ITEMS);
    if (!list.length) {
      say("thought", `${n}: there is no list from an earlier step to go through, so this step is skipped.`);
      return { summary: "Skipped: no items from earlier steps.", items: [] };
    }
    if (lastItems.length > MAX_ITEMS) say("info", `Going through the first ${MAX_ITEMS} of ${lastItems.length} items.`);
    const out = [];
    for (let k = 0; k < list.length; k++) {
      if (stopping) break;
      flow.item = `${k + 1}/${list.length}`;
      sendFlow();
      say("info", `${n}, item ${k + 1} of ${list.length}: ${list[k].title || list[k].name || Object.values(list[k])[0] || ""}`.slice(0, 160));
      const r = await agentStep(
        `Job "${flow.name}". The whole job:\n${overview}\n\nYou are on ${n}, for ONE item only.\nStep: ${s.text}\nThis item: ${trim(list[k], 1500)}\n\nDo the step for this item in the Space now. In the structured result, put any new facts about this item as fields of a single object in items.`,
        {
          fresh: true,
          stepText: s.text,
          kind: "each",
          qwenTask: `${s.text}\nDo this for ONE item only: ${trim(list[k], 800)}\nWhen done, answer with the facts you found about this item.`,
        },
      );
      if (!r.ok) {
        say("error", `Item ${k + 1} failed: ${r.error}`);
        out.push({ ...list[k], error: String(r.error).slice(0, 200) });
        continue;
      }
      out.push({ ...list[k], ...(r.data?.items?.[0] || {}), note: r.data?.summary || r.text });
    }
    flow.item = "";
    // show what was found: the fields this step added to each item
    const lines = out.slice(0, 6).map((o, k) => {
      const added = Object.entries(o).filter(([key]) => !(key in list[k]) && key !== "note").map(([key, v]) => `${key}: ${v}`).join(", ");
      const name = list[k].title || list[k].name || `item ${k + 1}`;
      return `${String(name).slice(0, 60)}${added ? ` (${added.slice(0, 80)})` : o.error ? " (failed)" : ""}`;
    });
    return { summary: `Went through ${out.length} items. ${lines.join("; ")}${out.length > 6 ? "; …" : ""}`, items: out };
  }
  const prompt = `${!started ? `You are running the job "${flow.name}". The whole job:\n${overview}\n\n` : ""}Now do ${n}${s.kind === "if" ? " (a check: decide yes or no)" : ""}:
${s.text}
${results.length ? `\nResult of the previous step: ${trim(results[results.length - 1])}` : ""}
${s.kind === "if" ? "\nLook at the Space and the results so far, then set passed to true (yes) or false (no) and explain in the summary." : ""}`;
  const prev = results[results.length - 1];
  const qwenTask = `${s.text}${s.kind === "if" ? "\nThis is a yes/no check: look at the page, then answer starting with Yes or No, and why." : ""}${prev ? `\nWhat the previous step found: ${prev.summary}${prev.items?.length ? `\n${prev.items.slice(0, 10).map((o) => "- " + Object.values(o).join(" | ").slice(0, 160)).join("\n")}` : ""}` : ""}\nWhen done, answer with everything you found${s.kind === "if" ? "" : " (list every item with its details)"}.`;
  const r = await agentStep(prompt, { qwenTask, stepText: s.text, kind: s.kind });
  if (!r.ok) throw new Error(r.error);
  return { summary: r.data?.summary || r.text, items: r.data?.items || [], passed: r.data?.passed };
}

say("info", `▶ Sequence "${flow.name}" with ${agent === "qwen" ? `Qwen (${qwenModel()}, on this computer)` : `Claude (${opt.model})`} in Agent Space "${space}". Results: ${opt.runDir}`);
sendFlow();
let i = 0;
let runs = 0;
let failure = null;
while (i < steps.length && !stopping) {
  if (++runs > MAX_STEP_RUNS) { failure = `Stopped after ${MAX_STEP_RUNS} steps: the decisions seem to loop.`; break; }
  if (mode === "pause") await waitHere("paused", "Paused. Press Continue or Step when you are ready.");
  if (stopping) break;
  const s = steps[i];
  flow.current = s.id;
  flow.state = "running";
  sendFlow();
  say("step", `Step ${i + 1}/${steps.length}${s.kind === "each" ? " (for each)" : s.kind === "if" ? " (check)" : ""}: ${s.text}`);
  let res;
  try {
    res = await runStep(s, i);
  } catch (e) {
    if (stopping) break;
    failure = `Step ${i + 1} failed: ${e.message}`;
    flow.failed = s.id;
    break;
  }
  if (stopping) break;
  const rec = { step: i + 1, id: s.id, kind: s.kind || "do", text: s.text, ...res };
  results.push(rec);
  fs.writeFileSync(path.join(opt.runDir, "steps", `${String(results.length).padStart(2, "0")}-${s.id}.json`), JSON.stringify(rec, null, 2));
  if (res.items?.length) lastItems = res.items;
  flow.done.push(s.id);
  say("note", `Step ${i + 1}: ${res.summary}${res.items?.length ? ` (${res.items.length} items)` : ""}`);

  let next = i + 1;
  if (s.kind === "if") {
    const yes = res.passed === true;
    next = target(yes ? s.yes : s.no || "skip", i);
    say("info", `Check says ${yes ? "yes" : "no"}: ${next >= steps.length ? "ending the run" : `going to step ${next + 1}`}.`);
    for (let k = i + 1; k < next && k < steps.length; k++) if (!flow.skipped.includes(steps[k].id)) flow.skipped.push(steps[k].id);
  }
  i = next;
  if (i < steps.length && !stopping) {
    if (s.review) await waitHere("review", `Step ${rec.step} is done. Look at its result, then press Continue.${opt.unattended ? " (This scheduled run is waiting for you.)" : ""}`);
    else if (mode === "step") await waitHere("paused", "Step done. Press Step for the next one, or Continue to run the rest.");
  }
}

// ---- results ----
fs.writeFileSync(path.join(opt.runDir, "result.json"), JSON.stringify({ name: flow.name, space, finished: !failure && !stopping, steps: results }, null, 2));
// Mark rows that were not in the previous run's final list.
let newCount = null;
if (lastItems.length && opt.previous) {
  try {
    const prev = JSON.parse(fs.readFileSync(path.join(opt.previous, "result.json"), "utf8"));
    const prevItems = [...(prev.steps || [])].reverse().find((r) => r.items?.length)?.items || [];
    const key = (o) => String(o.url || o.link || o.href || o.title || o.name || JSON.stringify(o)).trim().toLowerCase();
    const seen = new Set(prevItems.map(key));
    newCount = 0;
    for (const o of lastItems) {
      o.new_since_last_run = seen.has(key(o)) ? "no" : "yes";
      if (o.new_since_last_run === "yes") newCount++;
    }
  } catch {}
}
if (lastItems.length) {
  const cols = [...new Set(lastItems.flatMap((o) => Object.keys(o)))];
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  fs.writeFileSync(path.join(opt.runDir, "result.csv"), [cols.map(cell).join(","), ...lastItems.map((o) => cols.map((c) => cell(o[c])).join(","))].join("\n") + "\n");
}
const summary = [`${flow.name}`, ...results.map((r) => `Step ${r.step}: ${r.summary}`), ...(newCount != null ? [`${newCount} of ${lastItems.length} rows are new since the last run.`] : []), ...(fellBack.length ? [`Claude did ${fellBack.length} step${fellBack.length === 1 ? "" : "s"} Qwen could not finish: ${fellBack.map((t) => t.slice(0, 60)).join("; ")}`] : []), failure || (stopping ? "Stopped by you." : "Finished.")].join("\n");
fs.writeFileSync(path.join(opt.runDir, "summary.txt"), summary + "\n");

flow.current = null;
flow.state = failure ? "failed" : stopping ? "stopped" : "done";
sendFlow();
if (failure) say("error", failure);
else if (stopping) say("error", "Stopped.");
else say("done", `${results[results.length - 1]?.summary || "Finished."}${lastItems.length ? ` Saved ${lastItems.length} rows to result.csv${newCount != null ? ` (${newCount} new since the last run)` : ""}.` : ""} Results are in the run folder.`);
process.exit(failure ? 1 : 0);
