#!/usr/bin/env node
// tandem-mcp: an MCP server (stdio) that lets any MCP client — Claude Code, the
// Claude app, Cursor, VS Code, the OpenAI Agents SDK — browse in Tandem. Each
// client works in its own Agent Space, so it never sees your tabs, and you can
// watch it, take over, or hand it back from Tandem's sidebar.
//
//   claude mcp add tandem -- tandem-browser mcp
//
// Every tool call runs one short tandem-browser script, the same way the
// built-in Qwen agent does.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const CLI = process.env.TANDEM_BROWSER || path.join(here, "..", "cli", "tandem-browser.mjs");
const VERSION = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version;
const DEFAULT_SPACE = process.env.TANDEM_MCP_SPACE || `mcp-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
const current = new Map(); // space name -> tab label the client is working in
let client = ""; // the app that connected (Claude Code, Cursor...), shown in Tandem's sidebar

// ---- tandem-browser --------------------------------------------------------------
function runCli(script) {
  return new Promise((resolve) => {
    const isJs = CLI.endsWith(".mjs");
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", TANDEM_CLIENT_VIA: "MCP", TANDEM_CLIENT_NAME: client };
    const child = spawn(isJs ? process.execPath : CLI, isJs ? [CLI, "nodejs"] : ["nodejs"], { stdio: ["pipe", "pipe", "pipe"], env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      const line = stdout.split("\n").find((l) => l.startsWith("@@STATE "));
      if (line) {
        const r = JSON.parse(line.slice(8));
        return resolve(r.error ? { ...r, error: plainly(r.error) } : r);
      }
      const lines = (stderr || stdout).trim().split("\n");
      const msg = lines.find((l) => /^\s*(\w*Error|Uncaught|\[tandem-browser\])/.test(l)) || lines.find((l) => l.trim() && !/^\s+at /.test(l));
      resolve({ ok: false, error: plainly((msg || `exit ${code}`).trim().slice(0, 600)), fatal: code === 3 });
    });
    child.stdin.end(script);
  });
}

// Space names the client uses -> the Space's real name. They differ once a finished Space's
// name is taken: its pages are the person's, so a new Space gets a number.
const names = new Map();

// Runs in every script. The browser library ends a script on some errors, even caught ones,
// so the scripts look before they act, and runCli words what still comes out.
const WHY = `
const why = (e) => String(e?.message || e).split(String.fromCharCode(10)).slice(0, 3).join(" ");
const stop = (error) => console.log("@@STATE " + JSON.stringify({ ok: false, error }));`;

// In words that tell the agent what to do.
const plainly = (error) =>
  /Control of this task space is with the user/.test(error)
    ? "The person has control of this Space, so you cannot act in it or see its pages. Only they can give it back, by pressing Hand back. To wait for that, call tandem_ask_person; otherwise stop."
    : error;

// One step in a Space: open it (creating it the first time), pick the tab, run
// `body` with `task`, `page` and `out` in scope, then report the page.
// A Space that ended is not quietly made again: only a call that opens a page (`fresh`) starts a new one.
function step(space, body, { snapshot = true, fresh = false } = {}) {
  const tab = current.get(space) || "p1";
  const script = `${WHY}
let name = ${JSON.stringify(names.get(space) || space)};
const all = await listTaskSpaces();
const found = all.find((s) => s.name === name);
if (!${fresh} && !found && ${names.has(space)}) return stop("This Space is gone: the person closed it, or Tandem was restarted. If they still want this, call tandem_open to start a fresh one.");
if (!${fresh} && found?.ownership === "user") return stop("This Space is finished and its pages belong to the person now. Call tandem_open to start a fresh one.");
let task;
if (found && found.ownership !== "user") task = await useTaskSpace(name);
else {
  for (let n = 2; all.some((s) => s.name === name); n++) name = ${JSON.stringify(space)} + "-" + n;
  task = await createTaskSpace(name);
}
const out = { ok: true, space: name };
let page;
try { page = task.page(${JSON.stringify(tab)}); await page.url(); }
catch {
  try {
    const open = (await task.tabs()).filter((t) => t.label);
    page = open.length ? task.page(open[0].label) : await task.newPage();
  } catch (e) { return stop(why(e)); }
}
try {
${body}
} catch (e) {
  out.ok = false;
  out.error = why(e);
}
try { await page.waitForLoadState("domcontentloaded", { timeout: 8000 }); } catch {}
out.label = page.label;
try { out.url = await page.url(); out.title = await page.title(); } catch {}
${snapshot ? `try { out.snapshot = await page.snapshot({ scope: "full_page" }); } catch (e) { out.snapshot = "(could not read the page: " + why(e) + ")"; }` : ""}
try { out.tabs = (await task.tabs()).filter((t) => t.label).map((t) => t.label + ' "' + (t.title || "").slice(0, 60) + '"'); } catch {}
console.log("@@STATE " + JSON.stringify(out));
`;
  return runCli(script).then((r) => {
    if (r.space) names.set(space, r.space);
    if (r.label) current.set(space, r.label);
    return r;
  });
}

// Hand the Space to the person and wait until they hand it back.
const WAIT_MS = 45000; // many clients give up on a call after a minute
async function askPerson(space, what) {
  const name = names.get(space) || space;
  const r = await runCli(`${WHY}
const name = ${JSON.stringify(name)};
const found = (await listTaskSpaces()).find((s) => s.name === name);
if (!found) return stop("There is no Space to hand over. Open the page first, with tandem_open.");
if (found.ownership === "user") return stop("This Space is finished and belongs to the person already.");
await ego.useTaskSpace(found.id);
const mine = async () => !(await ego.takeOverTaskSpace())?.error; // has the agent got control?
if (await mine()) {
  const task = await useTaskSpace(name);
  await ego.setAgentTaskState(${JSON.stringify(what)});
  await task.handOff();
}
for (const end = Date.now() + ${WAIT_MS}; !(await mine());) {
  if (!(await listTaskSpaces()).some((s) => s.id === found.id && s.ownership !== "user")) return stop("The person closed this Space.");
  if (Date.now() > end) return console.log("@@STATE " + JSON.stringify({ ok: true, waiting: true }));
  await new Promise((r) => setTimeout(r, 400));
}
const task = await takeOverTaskSpace(name);
await ego.setAgentTaskState("");
let label = null;
try { label = task.userPage()?.label || null; } catch {}
console.log("@@STATE " + JSON.stringify({ ok: true, label }));`);
  if (r.ok === false || r.fatal) return pageText(r);
  if (r.waiting) return "The person still has control. Tell them what you need if you have not, then call tandem_ask_person again to keep waiting.";
  if (r.label) current.set(space, r.label);
  return pageText(await step(space, ""), "The person handed the Space back.");
}

function pageText(r, extra = "") {
  if (r.fatal) return "Tandem is not running. Start it (tandem-browser open) and try again.";
  const parts = [];
  if (r.ok === false) parts.push(`FAILED: ${r.error}`);
  if (extra) parts.push(extra);
  if (r.url) parts.push(`Tab ${r.label}: ${r.title || "(no title)"} — ${r.url}`);
  if (r.tabs?.length > 1) parts.push(`Open tabs: ${r.tabs.join(", ")}`);
  if (r.snapshot) {
    const s = String(r.snapshot);
    parts.push(s.length > 20000 ? s.slice(0, 20000) + "\n… (snapshot cut; use tandem_read for the full text)" : s);
  }
  return parts.join("\n\n");
}

const target = (a) => (a.selector ? JSON.stringify("css=" + String(a.selector)) : JSON.stringify("@" + Number(a.ref)));
const url = (u) => {
  u = String(u || "").trim();
  return /^[a-z]+:/i.test(u) ? u : "https://" + u;
};
const needTarget = (a) => {
  if (a.selector == null && a.ref == null) throw new Error("Give ref (from the snapshot) or selector (CSS).");
};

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
const REF = { type: "integer", description: "Element number from the snapshot, the N in [ref=N]." };
const SEL = { type: "string", description: "CSS selector, instead of ref." };

const TOOLS = [
  {
    name: "tandem_open",
    description: "Open a web page in your own Agent Space in the Tandem browser (created on first use). The user can watch it in Tandem's sidebar. Returns the page as an accessibility snapshot: one element per line with [ref=N] numbers to click or fill.",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "Address to open." }, space: SPACE }, required: ["url"] },
    run: (a, sp) => step(sp, `await page.goto(${JSON.stringify(url(a.url))});`, { fresh: true }).then((r) => pageText(r)),
  },
  {
    name: "tandem_snapshot",
    description: "Read the current page again as an accessibility snapshot (elements with [ref=N]).",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: (a, sp) => step(sp, "").then((r) => pageText(r)),
  },
  {
    name: "tandem_click",
    description: "Click an element by ref (from the latest snapshot) or by CSS selector. Returns the new snapshot.",
    inputSchema: { type: "object", properties: { ref: REF, selector: SEL, space: SPACE } },
    run: (a, sp) => (needTarget(a), step(sp, `await page.click(${target(a)});\nawait page.waitForTimeout(700);`).then((r) => pageText(r))),
  },
  {
    name: "tandem_fill",
    description: "Replace the text of a field, by ref or CSS selector. Set enter to press Enter afterwards (to search or submit).",
    inputSchema: { type: "object", properties: { ref: REF, selector: SEL, text: { type: "string" }, enter: { type: "boolean" }, space: SPACE }, required: ["text"] },
    run: (a, sp) => (needTarget(a), step(sp, `await page.fill(${target(a)}, ${JSON.stringify(String(a.text ?? ""))});` + (a.enter ? `\nawait page.keyboard.press("Enter");\nawait page.waitForTimeout(1500);` : "")).then((r) => pageText(r))),
  },
  {
    name: "tandem_select",
    description: "Choose an option in a native <select> dropdown, by its visible label (or value). For custom dropdowns, click them and pick from what appears instead.",
    inputSchema: { type: "object", properties: { ref: REF, selector: SEL, option: { type: "string", description: "Visible label or value of the option." }, space: SPACE }, required: ["option"] },
    run: (a, sp) => (needTarget(a), step(sp, `try { await page.selectOption(${target(a)}, { label: ${JSON.stringify(String(a.option))} }); }\ncatch { await page.selectOption(${target(a)}, ${JSON.stringify(String(a.option))}); }\nawait page.waitForTimeout(500);`).then((r) => pageText(r))),
  },
  {
    name: "tandem_upload",
    description: "Attach a file from this computer to a file field (a resume, a cover letter). Give the field (input[type=file]) or the button that opens the file picker, by ref or selector; without either, the page's first file field is used. path must be absolute.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "Absolute path of the file." }, ref: REF, selector: SEL, space: SPACE }, required: ["path"] },
    run: (a, sp) => {
      const file = String(a.path || "");
      if (!path.isAbsolute(file) || !fs.existsSync(file)) return Promise.resolve(`FAILED: no file at ${file} (give an absolute path)`);
      const t = a.ref == null && a.selector == null ? JSON.stringify("css=input[type=file]") : target(a);
      return step(sp, `try { await page.setInputFiles(${t}, [${JSON.stringify(file)}]); }
catch (e) {
  const chooser = page.waitForFileChooser({ timeout: 8000 });
  await page.click(${t});
  await (await chooser).setFiles(${JSON.stringify(file)});
}
await page.waitForTimeout(1500);`).then((r) => pageText(r, r.ok === false ? "" : `Attached ${path.basename(file)}.`));
    },
  },
  {
    name: "tandem_press",
    description: "Press a key on the page: Enter, Escape, Tab, PageDown, ArrowDown, or a combination like Control+a.",
    inputSchema: { type: "object", properties: { key: { type: "string" }, space: SPACE }, required: ["key"] },
    run: (a, sp) => step(sp, `await page.keyboard.press(${JSON.stringify(String(a.key))});\nawait page.waitForTimeout(800);`).then((r) => pageText(r)),
  },
  {
    name: "tandem_scroll",
    description: "Scroll the page up or down by most of a screen.",
    inputSchema: { type: "object", properties: { direction: { type: "string", enum: ["down", "up"] }, space: SPACE } },
    run: (a, sp) => step(sp, `await page.evaluate((d) => scrollBy(0, (d === "up" ? -1 : 1) * innerHeight * 0.8), ${JSON.stringify(a.direction || "down")});\nawait page.waitForTimeout(400);`).then((r) => pageText(r)),
  },
  {
    name: "tandem_back",
    description: "Go back one page.",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: (a, sp) => step(sp, `await page.evaluate(() => history.back());\nawait page.waitForTimeout(1200);`).then((r) => pageText(r)),
  },
  {
    name: "tandem_read",
    description: "Read the page's visible text (what=text, the fastest way to find facts on a long page) or the HTML of part of it (what=html with a CSS selector, e.g. to find field names).",
    inputSchema: { type: "object", properties: { what: { type: "string", enum: ["text", "html"] }, selector: { type: "string" }, space: SPACE } },
    run: (a, sp) => {
      const body = a.what === "html"
        ? `out.read = await page.evaluate((sel) => { const el = sel ? document.querySelector(sel) : document.body; return el ? el.outerHTML.replace(/<(script|style|svg)[\\s\\S]*?<\\/\\1>/gi, "").slice(0, 30000) : "(no element matches " + sel + ")"; }, ${JSON.stringify(a.selector || "")});`
        : `out.read = await page.evaluate((sel) => { const el = sel ? document.querySelector(sel) : document.body; return el ? el.innerText.replace(/\\n{3,}/g, "\\n\\n").slice(0, 40000) : "(no element matches " + sel + ")"; }, ${JSON.stringify(a.selector || "")});`;
      return step(sp, body, { snapshot: false }).then((r) => (r.ok === false || r.fatal ? pageText(r) : `Tab ${r.label}: ${r.title} — ${r.url}\n\n${r.read}`));
    },
  },
  {
    name: "tandem_screenshot",
    description: "Take a screenshot of the visible page, for when the text snapshot is not enough (images, charts, layout).",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: async (a, sp) => {
      const file = path.join(os.tmpdir(), `tandem-mcp-${process.pid}-${Date.now()}.png`);
      const r = await step(sp, `await page.screenshot({ path: ${JSON.stringify(file)} });`, { snapshot: false });
      if (r.ok === false || r.fatal || !fs.existsSync(file)) return pageText(r);
      const data = fs.readFileSync(file).toString("base64");
      fs.rmSync(file, { force: true });
      return [{ type: "text", text: `Tab ${r.label}: ${r.title} — ${r.url}` }, { type: "image", data, mimeType: "image/png" }];
    },
  },
  {
    name: "tandem_new_tab",
    description: "Open a new tab in your Space and work in it from now on.",
    inputSchema: { type: "object", properties: { url: { type: "string" }, space: SPACE } },
    run: (a, sp) => step(sp, `page = await task.newPage();\nawait page.goto(${JSON.stringify(url(a.url || "about:blank"))});`, { fresh: true }).then((r) => pageText(r)),
  },
  {
    name: "tandem_switch_tab",
    description: "Work in another open tab of your Space, by its label (p1, p2… as listed under Open tabs).",
    inputSchema: { type: "object", properties: { label: { type: "string" }, space: SPACE }, required: ["label"] },
    run: (a, sp) => step(sp, `page = task.page(${JSON.stringify(String(a.label))}); await page.url();`).then((r) => pageText(r)),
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
      const r = await runCli(`${WHY}\nlet task;\ntry { task = await useTaskSpace(${JSON.stringify(names.get(sp) || sp)}); await task.tabs(); } catch (e) { return stop(why(e)); }\nawait task.finish({ keep: ${a.keep === false ? "[]" : "(await task.tabs()).filter((t) => t.label).map((t) => t.label)"} });\nconsole.log("@@STATE {}");`);
      if (r.ok === false) return `FAILED: ${r.error}`;
      current.delete(sp);
      if (a.keep === false) names.delete(sp);
      return a.keep === false ? `Closed Space "${sp}".` : `Handed Space "${sp}" to the user; its pages stay open in Tandem.`;
    },
  },
  {
    name: "tandem_cdp_url",
    description: "Get a Chrome DevTools Protocol address for your Space, to drive it with Playwright, Puppeteer or browser-use (chromium.connectOverCDP(url)). It only sees this Space's tabs.",
    inputSchema: { type: "object", properties: { space: SPACE } },
    run: async (a, sp) => {
      const r = await step(sp, "", { snapshot: false });
      if (r.ok === false || r.fatal) return pageText(r);
      const file = path.join(process.env.XDG_RUNTIME_DIR || os.tmpdir(), `tandem-${process.getuid?.() ?? "user"}`, "cdp.json");
      try {
        const { base } = JSON.parse(fs.readFileSync(file, "utf8"));
        return `${base}${encodeURIComponent(names.get(sp) || sp)}/\n\nKeep this address private: it gives control of the Space.`;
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
            "Pages come back as snapshots where [ref=N] marks elements to click or fill. Never type passwords or payment details and never buy, post, send or delete: hand those steps to the user with tandem_ask_person. Call tandem_finish when done.",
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
        content = [{ type: "text", text: String(e?.message || e) }];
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
