#!/usr/bin/env node
// tandem-claude: Claude Code driving an Agent Space through Tandem's MCP server.
// Same arguments and JSON events as tandem-qwen, so Tandem's Agent chat can run either.
//
//   agent/tandem-claude.mjs [--json] [--space NAME] [--continue] [--context TEXT] [--model M] "task"
//
// Claude sees only the Tandem tools (no shell, no files, none of your other MCP servers).
// It uses your own Claude Code sign-in and plan.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runClaude, baseRules, defaultModel } from "./claude-run.mjs";

const opt = { json: false, space: "", cont: false, context: "", model: defaultModel(), task: [] };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--json") opt.json = true;
  else if (a === "--space") opt.space = argv[++i];
  else if (a === "--continue") opt.cont = true;
  else if (a === "--context") opt.context = argv[++i];
  else if (a === "--model") opt.model = argv[++i];
  else if (a === "--no-finish" || a === "--close") {} // accepted for compatibility with tandem-qwen
  else opt.task.push(a);
}
const task = opt.task.join(" ").trim();
if (!task) {
  console.error('usage: tandem-claude.mjs [--space NAME] [--model M] "task"');
  process.exit(2);
}
const space = opt.space || `claude-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;

function say(type, text) {
  if (opt.json) process.stdout.write(JSON.stringify({ type, text }) + "\n");
  else console.log(type === "action" ? `   → ${text}` : type === "thought" ? `💭 ${text}` : type === "done" ? `\n✅ ${text}` : `${type}: ${text}`);
}

// Claude Code session per Space, so a follow-up keeps the conversation.
const dir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `tandem-${process.getuid?.() ?? "user"}`);
const sessFile = path.join(dir, "claude-sessions.json");
let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(sessFile, "utf8")); } catch {}
const resume = Boolean(opt.cont && sessions[space]);
const sessionId = resume ? sessions[space] : randomUUID();
if (!resume) {
  sessions[space] = sessionId;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sessFile, JSON.stringify(sessions), { mode: 0o600 });
}

const rules = `${baseRules(space)}
- Work on your own: make reasonable choices (which result, which button, whether to go to the next page) and say what you assumed, instead of asking. Ask only when you truly cannot continue, or for the person-only steps above (they press Take over, then tell you to continue).
- Start with tandem_open unless the Space already shows the right page.
- Keep replies short. End with the answer, or with one clear question if you need the person.`;

const prompt = opt.context && !resume ? `Earlier in this chat:\n${opt.context}\n\nNew request: ${task}` : task;
say("info", `▶ Claude (${opt.model}) in Agent Space "${space}": ${task}`);
const run = runClaude({ prompt, space, sessionId, resume, model: opt.model, rules, say, announce: !resume });
process.on("SIGTERM", () => run.stop());
process.on("SIGINT", () => run.stop());
const r = await run;
if (r.ok) say("done", r.text || "Done.");
else say("error", `Claude stopped: ${r.error}`);
process.exit(r.ok ? 0 : 1);
