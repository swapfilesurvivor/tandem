#!/usr/bin/env node
// tandem-claude: Claude Code driving an Agent Space through Tandem's MCP server.
// Same arguments and JSON events as tandem-qwen, so Tandem's Agent chat can run either.
//
//   agent/tandem-claude.mjs [--json] [--space NAME] [--continue] [--context TEXT] [--model M] "task"
//
// Claude sees only the Tandem tools (no shell, no files, none of your other MCP servers).
// It uses your own Claude Code sign-in and plan.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const opt = { json: false, space: "", cont: false, context: "", model: process.env.TANDEM_CLAUDE_MODEL || "sonnet", task: [] };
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

// The chat shows plain text, so drop markdown emphasis and heading marks.
const plain = (t) => String(t).replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/^#{1,6}\s+/gm, "").replace(/`([^`\n]+)`/g, "$1");
function say(type, text) {
  if (type === "thought" || type === "done") text = plain(text);
  if (opt.json) process.stdout.write(JSON.stringify({ type, text }) + "\n");
  else console.log(type === "action" ? `   ${text}` : type === "thought" ? `💭 ${text}` : type === "done" ? `\n✅ ${text}` : `${type}: ${text}`);
}

// Claude Code session per Space, so a follow-up keeps the conversation.
const dir = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `tandem-${process.getuid?.() ?? "user"}`);
const sessFile = path.join(dir, "claude-sessions.json");
let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(sessFile, "utf8")); } catch {}
const resume = opt.cont && sessions[space];
const sessionId = resume || randomUUID();
if (!resume) {
  sessions[space] = sessionId;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(sessFile, JSON.stringify(sessions), { mode: 0o600 });
}

const mcp = {
  mcpServers: {
    tandem: {
      command: process.execPath,
      args: [path.join(here, "..", "cli", process.env.TANDEM_BROWSER ? path.basename(process.env.TANDEM_BROWSER) : "tandem-browser.mjs"), "mcp"],
      env: { ...(process.env.ELECTRON_RUN_AS_NODE ? { ELECTRON_RUN_AS_NODE: "1" } : {}), TANDEM_MCP_SPACE: space },
    },
  },
};

const rules = `You are the agent inside Tandem, a browser. You work only in the Agent Space "${space}" using the tandem_* tools; the person watches it live in the window next to this chat.
- Never pass a different space name; the default space is yours.
- Start with tandem_open. Use tandem_snapshot refs for clicks and fills; take a new snapshot when a ref goes stale. Use tandem_screenshot when the outline is not enough.
- If an action opens a new tab, use tandem_switch_tab to follow it.
- Never type passwords, one-time codes or payment details, and never buy, post, send or delete: stop and ask the person to do that step in the Space (they press Take over), then continue when they say so.
- Do not call tandem_finish; the person keeps the Space.
- The chat shows plain text: no markdown (no **, #, tables or bullets made of symbols).
- Keep replies short. End with the answer, or with one clear question if you need the person.`;

const prompt = opt.context && !resume ? `Earlier in this chat:\n${opt.context}\n\nNew request: ${task}` : task;
const args = [
  "-p", prompt,
  "--output-format", "stream-json", "--verbose",
  "--model", opt.model,
  "--strict-mcp-config", "--mcp-config", JSON.stringify(mcp),
  "--tools", "",
  "--allowedTools", "mcp__tandem",
  "--permission-mode", "dontAsk",
  "--append-system-prompt", rules,
  ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
];

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE; // claude is a normal program
const claudeBin = process.env.TANDEM_CLAUDE_BIN || "claude";
const started = Date.now();
say("info", `▶ Claude (${opt.model}) in Agent Space "${space}": ${task}`);
const proc = spawn(claudeBin, args, { env, stdio: ["ignore", "pipe", "pipe"] });
proc.on("error", (e) => {
  say("error", e.code === "ENOENT" ? "Claude Code is not installed (the claude command was not found)." : e.message);
  process.exit(1);
});
const stop = () => proc.kill("SIGTERM");
process.on("SIGTERM", stop);
process.on("SIGINT", stop);

const pending = new Map(); // tool_use id -> {text, t}
let announced = Boolean(resume);
let buf = "";
let err = "";
let finished = false;
let heldText = ""; // the latest text: a thought if more work follows, else the answer itself
const flush = () => { if (heldText) say("thought", heldText); heldText = ""; };
proc.stderr.on("data", (d) => (err += d));
proc.stdout.on("data", (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    handle(ev);
  }
});

function describe(name, input = {}) {
  const n = name.replace(/^mcp__tandem__tandem_/, "");
  const arg = input.url || input.ref || input.text || input.key || input.query || input.direction || input.tab || "";
  const extra = n === "fill" && input.value !== undefined ? ` "${String(input.value).slice(0, 40)}"` : "";
  return `${n}${arg ? " " + String(arg).slice(0, 80) : ""}${extra}`;
}

function handle(ev) {
  if (ev.type === "assistant") {
    for (const c of ev.message?.content || []) {
      if (c.type === "text" && c.text.trim()) { flush(); heldText = c.text.trim(); }
      if (c.type === "tool_use") flush(), pending.set(c.id, { text: describe(c.name, c.input), t: Date.now() });
    }
  } else if (ev.type === "user") {
    for (const c of ev.message?.content || []) {
      if (c.type !== "tool_result") continue;
      const p = pending.get(c.tool_use_id);
      pending.delete(c.tool_use_id);
      if (p) say("action", `${p.text}  (${((Date.now() - p.t) / 1000).toFixed(1)}s)${c.is_error ? "  ✗" : ""}`);
      if (!announced) {
        announced = true;
        say("info", `Working in Agent Space "${space}".`); // Tandem shows the Space when it sees this
      }
    }
  } else if (ev.type === "result") {
    finished = true;
    const secs = ((Date.now() - started) / 1000).toFixed(0);
    if (ev.is_error || ev.subtype !== "success") say("error", `Claude stopped: ${ev.result || ev.subtype} (${secs}s)`);
    else {
      if (heldText && heldText.trim() !== String(ev.result || "").trim()) flush();
      say("done", ev.result || heldText || "Done.");
    }
  }
}

proc.on("close", (code) => {
  if (!finished) {
    const tail = err.trim().split("\n").slice(-3).join(" ");
    say("error", tail || `Claude exited (${code}).`);
  }
  process.exit(finished ? 0 : 1);
});
