#!/usr/bin/env node
// tandem-mcp: an MCP server (stdio) that lets any MCP client — Claude Code, the
// Claude app, Cursor, VS Code, the OpenAI Agents SDK — browse in Tandem. Each
// client works in its own Agent Space, so it never sees your tabs, and you can
// watch it, take over, or hand it back from Tandem's sidebar.
//
//   claude mcp add tandem -- tandem-browser mcp
//
// The tools only word the request and the reply. The work, the sign-in rules and the
// page reading are in agent/, shared with the built-in Qwen agent.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PERSON_HAS_CONTROL, Session, runScript } from "../agent/tandem.mjs";

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const VERSION = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version;
const DEFAULT_SPACE = process.env.TANDEM_MCP_SPACE || `mcp-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
let client = ""; // the app that connected (Claude Code, Cursor...), shown in Tandem's sidebar
const env = () => ({ TANDEM_CLIENT_VIA: "MCP", TANDEM_CLIENT_NAME: client });

const sessions = new Map(); // the Space name the client uses -> its Session
function session(name) {
  if (!sessions.has(name)) sessions.set(name, new Session(name, { env }));
  return sessions.get(name);
}

// Run an action and reply with the page. `say` is put above it when the action worked.
async function act(space, action, { fresh, full, say } = {}) {
  const s = session(space);
  const r = await s.run(action, { fresh });
  let text = s.report(r, { full, say: r.ok ? say : "" });
  if (r.refused || r.error === PERSON_HAS_CONTROL) text = text.replace(r.error, `${r.error} Use tandem_ask_person for that.`);
  return text;
}

// Hand the Space to the person and wait until they hand it back.
const WAIT_MS = 45000; // many clients give up on a call after a minute
async function askPerson(space, what) {
  const s = session(space);
  const r = await runScript(`
const say = (r) => console.log("@@STATE " + JSON.stringify(r));
const name = ${JSON.stringify(s.space)};
const found = (await listTaskSpaces()).find((s) => s.name === name);
if (!found) return say({ ok: false, error: "There is no Space to hand over. Open the page first, with tandem_open." });
if (found.ownership === "user") return say({ ok: false, error: "This Space is finished and belongs to the person already." });
await ego.useTaskSpace(found.id);
const mine = async () => !(await ego.takeOverTaskSpace())?.error; // has the agent got control?
if (await mine()) {
  const task = await useTaskSpace(name);
  await ego.setAgentTaskState(${JSON.stringify(what)});
  await task.handOff();
}
for (const end = Date.now() + ${WAIT_MS}; !(await mine());) {
  if (!(await listTaskSpaces()).some((s) => s.id === found.id && s.ownership !== "user")) return say({ ok: false, error: "The person closed this Space." });
  if (Date.now() > end) return say({ ok: true, waiting: true });
  await new Promise((r) => setTimeout(r, 400));
}
const task = await takeOverTaskSpace(name);
await ego.setAgentTaskState("");
let label = null;
try { label = task.userPage()?.label || null; } catch {}
say({ ok: true, label });`, env());
  if (r.ok === false || r.fatal) return s.report(r);
  if (r.waiting) return "The person still has control. Tell them what you need if you have not, then call tandem_ask_person again to keep waiting.";
  if (r.label) s.tab = r.label;
  return act(space, { do: "look" }, { say: "The person handed the Space back." });
}

// The element a tool is about: ref or selector, never neither.
function el(a) {
  if (a.selector == null && a.ref == null) throw new Error("Give ref (from the page) or selector (CSS).");
  return a.selector != null ? { selector: String(a.selector) } : { ref: Number(a.ref) };
}

// One call at a time per Space. Calls sent together would otherwise both create the
// Space, or act on element numbers the other call has just replaced.
const queues = new Map(); // space name -> the last call's promise
function inOrder(space, run) {
  const mine = (queues.get(space) || Promise.resolve()).then(run);
  const settled = mine.catch(() => {});
  queues.set(space, settled);
  settled.then(() => { if (queues.get(space) === settled) queues.delete(space); });
  return mine;
}

// ---- tools --------------------------------------------------------------------------
const SPACE = { type: "string", description: `Agent Space to work in. Leave out to use this session's Space ("${DEFAULT_SPACE}").` };
const REF = { type: "integer", description: "Element number, the N in [ref=N]. It stays the same while the element exists." };
const SEL = { type: "string", description: "CSS selector, instead of ref." };

const TOOLS = [
  {
    name: "tandem_open",
    description: "Open a web page in your own Agent Space in the Tandem browser (created on first use). The user can watch it in Tandem's sidebar. Returns what is on screen: one element per line, with [ref=N] numbers to click or fill. Short pages come whole; for the rest of a long one use tandem_find or tandem_more.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "Address to open." }, space: SPACE }, required: ["url"] },
    run: (a, sp) => act(sp, { do: "goto", url: a.url }, { fresh: true }),
  },
  {
    name: "tandem_snapshot",
    description: "Read the page again: what is on screen now, with [ref=N] numbers. full=true gives the page from the top instead, up to 20,000 characters.",
    inputSchema: { type: "object", properties: { full: { type: "boolean" }, space: SPACE } },
    run: (a, sp) => act(sp, { do: "look" }, { full: a.full === true }),
  },
  {
    name: "tandem_find",
    description: "Find words anywhere on the page, also below what is on screen. Returns the matching lines with their [ref=N], ready to click or fill, and the heading each stands under. The quickest way to a link, button or field on a long page.",
    inputSchema: { type: "object", properties: { text: { type: "string", description: "A word or phrase to look for." }, space: SPACE }, required: ["text"] },
    run: (a, sp) => session(sp).find(a.text),
  },
  {
    name: "tandem_more",
    description: "Get the next part of a long page, after the part you were shown last. The page does not scroll. Call it again for the part after that.",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: (a, sp) => session(sp).more(),
  },
  {
    name: "tandem_click",
    description: "Click an element by ref or by CSS selector. Returns what changed and what is on screen. If the click opens a new tab, you are moved to it.",
    inputSchema: { type: "object", properties: { ref: REF, selector: SEL, space: SPACE } },
    run: (a, sp) => act(sp, { do: "click", ...el(a) }),
  },
  {
    name: "tandem_fill",
    description: "Replace the text of a field, by ref or CSS selector. Set enter to press Enter afterwards (to search or submit). Refused for password and code fields: those are the person's.",
    inputSchema: { type: "object", properties: { ref: REF, selector: SEL, text: { type: "string" }, enter: { type: "boolean" }, space: SPACE }, required: ["text"] },
    run: (a, sp) => act(sp, { do: "fill", ...el(a), value: String(a.text ?? ""), enter: Boolean(a.enter) }),
  },
  {
    name: "tandem_select",
    description: "Choose an option in a native <select> dropdown, by its visible label (or value). For custom dropdowns, click them and pick from what appears instead.",
    inputSchema: { type: "object", properties: { ref: REF, selector: SEL, option: { type: "string", description: "Visible label or value of the option." }, space: SPACE }, required: ["option"] },
    run: (a, sp) => act(sp, { do: "select", ...el(a), option: String(a.option) }),
  },
  {
    name: "tandem_upload",
    description: "Attach a file from this computer to a file field (a resume, a cover letter). Give the field (input[type=file]) or the button that opens the file picker, by ref or selector; without either, the page's first file field is used. path must be absolute.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Absolute path of the file." }, ref: REF, selector: SEL, space: SPACE }, required: ["path"] },
    run: (a, sp) => {
      const file = String(a.path || "");
      if (!path.isAbsolute(file) || !fs.existsSync(file)) return `FAILED: no file at ${file} (give an absolute path)`;
      return act(sp, { do: "upload", path: file, ...(a.ref == null && a.selector == null ? {} : el(a)) }, { say: `Attached ${path.basename(file)}.` });
    },
  },
  {
    name: "tandem_press",
    description: "Press a key on the page: Enter, Escape, Tab, PageDown, ArrowDown, or a combination like Control+a.",
    inputSchema: { type: "object", properties: { key: { type: "string" }, space: SPACE }, required: ["key"] },
    run: (a, sp) => act(sp, { do: "press", key: String(a.key) }),
  },
  {
    name: "tandem_scroll",
    description: "Scroll the page up or down by most of a screen. To only read further, tandem_more and tandem_find are quicker; scroll when a page loads more as you go down.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["down", "up"] }, space: SPACE } },
    run: (a, sp) => act(sp, { do: "scroll", direction: a.direction || "down" }),
  },
  {
    name: "tandem_back",
    description: "Go back one page.",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: (a, sp) => act(sp, { do: "back" }),
  },
  {
    name: "tandem_read",
    description: "Read the page's visible text (what=text, the fastest way to find facts on a long page) or the HTML of part of it (what=html with a CSS selector, e.g. to find field names).",
    inputSchema: { type: "object", properties: { what: { type: "string", enum: ["text", "html"] }, selector: { type: "string" }, space: SPACE } },
    run: async (a, sp) => {
      const r = await session(sp).run({ do: "read", what: a.what, selector: a.selector, max: a.what === "html" ? 30000 : 40000 });
      return r.ok === false || r.fatal ? session(sp).report(r) : `Tab ${r.label}: ${r.title} — ${r.url}\n\n${r.read}`;
    },
  },
  {
    name: "tandem_screenshot",
    description: "Take a screenshot of the visible page, for when the text is not enough (images, charts, layout).",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: async (a, sp) => {
      const file = path.join(os.tmpdir(), `tandem-mcp-${process.pid}-${Date.now()}.png`);
      const r = await session(sp).run({ do: "screenshot", path: file });
      if (r.ok === false || r.fatal || !fs.existsSync(file)) return session(sp).report(r);
      const data = fs.readFileSync(file).toString("base64");
      fs.rmSync(file, { force: true });
      return [{ type: "text", text: `Tab ${r.label}: ${r.title} — ${r.url}` }, { type: "image", data, mimeType: "image/png" }];
    },
  },
  {
    name: "tandem_new_tab",
    description: "Open a new tab in your Space and work in it from now on.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, space: SPACE } },
    run: (a, sp) => act(sp, { do: "new_tab", url: a.url }, { fresh: true }),
  },
  {
    name: "tandem_switch_tab",
    description: "Work in another open tab of your Space, by its label (p1, p2… as listed under Open tabs).",
    inputSchema: { type: "object", properties: { label: { type: "string" }, space: SPACE }, required: ["label"] },
    run: (a, sp) => act(sp, { do: "switch_tab", label: String(a.label) }),
  },
  {
    name: "tandem_sign_in",
    description: "Sign in on this page with a password the person saved in Tandem, on the sites where they let you. Open the site's sign-in page first. Tandem fills in the username and password and sends the form; you are never shown the password. Refused where the person did not allow it: then use tandem_ask_person.",
    inputSchema: { type: "object", properties: { user: { type: "string", description: "Which username, when there is more than one." }, space: SPACE } },
    run: (a, sp) => act(sp, { do: "sign_in", user: String(a.user || "") }),
  },
  {
    name: "tandem_ask_person",
    description: "Hand your Space to the person for a step only they can do (sign in, a CAPTCHA, a code, a payment) and wait until they press Hand back. They see `what` above the page. You see nothing of the Space meanwhile. Returns the page they left you on, or says they are not done yet: then call it again to keep waiting.",
    inputSchema: { type: "object", properties: { what: { type: "string", description: "What you need them to do, in one short sentence." }, space: SPACE }, required: ["what"] },
    run: (a, sp) => askPerson(sp, String(a.what || "").slice(0, 160)),
  },
  {
    name: "tandem_finish",
    description: "Finish with your Space: hand its pages to the user (keep=true, the default) or close it (keep=false). Call this when the task is done.",
    inputSchema: { type: "object", properties: { keep: { type: "boolean" }, space: SPACE } },
    run: async (a, sp) => {
      const s = session(sp);
      const r = await runScript(`const found = (await listTaskSpaces()).find((s) => s.name === ${JSON.stringify(s.space)});
if (!found || found.ownership === "user") return console.log("@@STATE " + JSON.stringify({ ok: false, error: found ? "This Space is finished already." : "There is no such Space." }));
const task = await useTaskSpace(found.name);
const tabs = (await task.tabs()).filter((t) => t.label).map((t) => t.label);
await task.finish({ keep: ${a.keep === false ? "[]" : "tabs"} });
console.log("@@STATE {}");`, env());
      if (r.ok === false || r.fatal) return s.report(r);
      if (a.keep === false) sessions.delete(sp);
      else s.ended();
      return a.keep === false ? `Closed Space "${sp}".` : `Handed Space "${sp}" to the user; its pages stay open in Tandem.`;
    },
  },
  {
    name: "tandem_cdp_url",
    description: "Get a Chrome DevTools Protocol address for your Space, to drive it with Playwright, Puppeteer or browser-use (chromium.connectOverCDP(url)). It only sees this Space's tabs.",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: async (a, sp) => {
      const s = session(sp);
      const r = await s.run({ do: "look" });
      if (r.ok === false || r.fatal) return s.report(r);
      const file = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `tandem-${process.getuid?.() ?? "user"}`, "cdp.json");
      try {
        const { base } = JSON.parse(fs.readFileSync(file, "utf8"));
        return `${base}${encodeURIComponent(s.space)}/\n\nKeep this address private: it gives control of the Space.`;
      } catch {
        return "This Tandem version has no CDP endpoint. Update and restart Tandem.";
      }
    },
  },
];

// ---- MCP over stdio (newline-delimited JSON-RPC) -------------------------------------
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");

async function handle(msg) {
  const { id, method, params = {} } = msg;
  if (id === undefined) return; // notifications: initialized, cancelled
  try {
    if (method === "initialize") {
      client = String(params.clientInfo?.title || params.clientInfo?.name || "");
      return send({
        id,
        result: {
          protocolVersion: VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : VERSIONS[1],
          capabilities: { tools: {} },
          serverInfo: { name: "tandem", version: VERSION },
          instructions:
            "Browse the web in the Tandem browser. You get your own Agent Space, separate from the user's tabs; start with tandem_open. " +
            "You get what is on screen, one element per line, where [ref=N] marks elements to click or fill, and after an action what it changed. Use tandem_find to get straight to something on a long page, and tandem_more to read on. " +
            "Never type passwords or payment details, never solve a CAPTCHA, and never buy, post, send or delete: hand those steps to the user with tandem_ask_person. Signing in is theirs too, unless the reply says Auto sign-in is on for the site, or that you may use tandem_sign_in there. Call tandem_finish when done.",
        },
      });
    }
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
    if (method === "tools/call") {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return send({ id, error: { code: -32602, message: `Unknown tool ${params.name}` } });
      const a = params.arguments || {};
      let content;
      let isError = false;
      try {
        const sp = String(a.space || DEFAULT_SPACE);
        const out = await inOrder(sp, () => tool.run(a, sp));
        content = typeof out === "string" ? [{ type: "text", text: out }] : out;
        isError = typeof out === "string" && /^(FAILED|Tandem is not running)/.test(out);
      } catch (e) {
        content = [{ type: "text", text: `FAILED: ${e?.message || e}` }];
        isError = true;
      }
      return send({ id, result: { content, isError } });
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ id, error: { code: -32603, message: String(e?.message || e) } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      continue;
    }
    handle(msg);
  }
});
process.stdin.on("end", () => process.exit(0));
