#!/usr/bin/env node
// tandem-browser: the agent's command line for the Tandem browser.
//   tandem-browser skill            print the usage guide
//   tandem-browser nodejs <<'JS'    run an automation script (also: no subcommand)
//   tandem-browser status           is the browser running?
//   tandem-browser open             start the browser if it is not running
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { launchCommand } from "./launch.mjs";

const root = path.resolve(path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))), "..");
const SDK = process.env.TANDEM_SDK_PATH || path.join(root, "sdk", "index.js");
const GUIDE = path.join(path.dirname(SDK), "guide", "SKILL.md");
const VERSION = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;

function socketPath() {
  const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(base, `tandem-${process.getuid?.() ?? "user"}`, "bridge.sock");
}

const USAGE = `tandem-browser ${VERSION}

Usage:
  tandem-browser skill           Print the usage guide for this Tandem version
  tandem-browser nodejs <<'JS'   Run a browser automation script from stdin
  tandem-browser status          Show whether the Tandem browser is running
  tandem-browser open            Start the Tandem browser if it is not running
  tandem-browser mcp             Run the MCP server (for Claude, Cursor, Codex, ...)
  tandem-browser cdp SPACE       Print a CDP address for an Agent Space (Playwright, Puppeteer)
  tandem-browser help            Show this help
`;

function connect() {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath());
    sock.once("connect", () => resolve(sock));
    sock.once("error", reject);
  });
}

async function waitForBrowser(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const s = await connect();
      s.destroy();
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  return false;
}

function launchBrowser() {
  const launch = launchCommand(root);
  if (!launch) {
    process.stderr.write("[tandem-browser] Could not find the Tandem program. Open Tandem from your applications menu, or run `npm install` in its source folder.\n");
    return false;
  }
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(launch.cmd, launch.args, { detached: true, stdio: "ignore", env });
  child.on("error", (e) => process.stderr.write(`[tandem-browser] Could not start Tandem: ${e.message}\n`));
  child.unref();
  return true;
}

function invalid(message) {
  const e = new TypeError(message);
  e.error_code = "EGO_INVALID_ARGUMENT";
  return e;
}

function noArgs(name, args) {
  if (args.length) throw invalid(`${name} takes no arguments`);
}

// globalThis.ego for the harness, backed by the browser's local socket.
function createEgo(sock) {
  let nextId = 1;
  let selected = undefined;
  const waits = new Map();
  let onCDP = null;
  let onCDPError = null;
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.t === "result") {
        const w = waits.get(msg.id);
        waits.delete(msg.id);
        if (!w) continue;
        if (msg.reject && msg.value?.error) {
          const e = new Error(msg.value.error);
          e.error_code = msg.value.error_code;
          w.reject(e);
        } else w.resolve(msg.value);
      } else if (msg.t === "cdp") {
        setImmediate(() => onCDP?.(msg.msg)); // it may be gone by then: the script can end first
      } else if (msg.t === "cdpError") {
        setImmediate(() => onCDPError?.(msg.message, msg.code));
      }
    }
  });
  sock.on("close", () => {
    for (const w of waits.values()) {
      const e = new Error("The Tandem browser closed the connection");
      e.error_code = "EGO_TASK_HOST_DISCONNECTED";
      w.reject(e);
    }
    waits.clear();
  });

  const call = (method, args = [], space = selected) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      waits.set(id, { resolve, reject });
      sock.write(JSON.stringify({ t: "call", id, method, space, args }) + "\n");
    });

  const isNum = (v) => typeof v === "number" && Number.isFinite(v);
  const ego = {
    getBrowserVersion: (...a) => (noArgs("getBrowserVersion", a), call("getBrowserVersion")),
    useTaskSpace(...a) {
      if (a.length !== 1 || !isNum(a[0])) throw invalid("useTaskSpace(id) needs one numeric task-space id");
      selected = a[0];
      return selected;
    },
    listProfiles: (...a) => (noArgs("listProfiles", a), call("listProfiles")),
    listTaskSpaces: (...a) => (noArgs("listTaskSpaces", a), call("listTaskSpaces")),
    createTaskSpace(...a) {
      if (a.length < 1 || a.length > 2 || typeof a[0] !== "string" || !a[0]) throw invalid("createTaskSpace(name, profileId?) needs a non-empty name");
      if (a.length === 2 && a[1] !== undefined && typeof a[1] !== "string") throw invalid("profileId must be a string");
      return call("createTaskSpace", a);
    },
    claimTaskSpace(...a) {
      if (a.length < 1 || a.length > 2 || !isNum(a[0])) throw invalid("claimTaskSpace(id, name?) needs a numeric id");
      if (a.length === 2 && a[1] !== undefined && typeof a[1] !== "string") throw invalid("name must be a string");
      return call("claimTaskSpace", a);
    },
    createTab(...a) {
      if (a.length !== 1 || typeof a[0] !== "string") throw invalid("createTab(url) needs a url string");
      return call("createTab", a);
    },
    listTabs: (...a) => (noArgs("listTabs", a), call("listTabs")),
    snapshot(...a) {
      if (a.length > 1 || (a[0] !== undefined && (typeof a[0] !== "object" || a[0] === null))) throw invalid("snapshot(options?) takes one options object");
      if (selected === undefined) {
        const e = new Error("Task space not selected");
        e.error_code = "EGO_TASK_SPACE_NOT_SELECTED";
        return Promise.reject(e);
      }
      return call("snapshot", a);
    },
    closeTaskSpace: (...a) => (noArgs("closeTaskSpace", a), call("closeTaskSpace")),
    completeTaskSpace: (...a) => (noArgs("completeTaskSpace", a), call("completeTaskSpace")),
    handOffTaskSpace: (...a) => (noArgs("handOffTaskSpace", a), call("handOffTaskSpace")),
    takeOverTaskSpace: (...a) => (noArgs("takeOverTaskSpace", a), call("takeOverTaskSpace")),
    setAgentTaskState(...a) {
      if (a.length !== 1 || typeof a[0] !== "string") throw invalid("setAgentTaskState(state) needs a string");
      return call("setAgentTaskState", a);
    },
    animationHighlightMouseToPosition(...a) {
      if (a.length !== 2 || !isNum(a[0]) || !isNum(a[1])) throw invalid("animationHighlightMouseToPosition(x, y) needs two numbers");
      return call("animationHighlightMouseToPosition", a);
    },
    sendCDPMessage(...a) {
      if (a.length !== 1 || typeof a[0] !== "string") throw invalid("sendCDPMessage(message) needs a JSON string");
      if (sock.destroyed) {
        const e = new TypeError("CDP channel is not connected");
        e.error_code = "EGO_CDP_CHANNEL_UNAVAILABLE";
        throw e;
      }
      if (selected === undefined) {
        if (onCDPError) setImmediate(() => onCDPError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED"));
        return undefined;
      }
      sock.write(JSON.stringify({ t: "cdp", space: selected, msg: a[0] }) + "\n");
      return undefined;
    },
  };
  Object.defineProperty(ego, "__call", { enumerable: false, value: call });
  Object.defineProperty(ego, "onCDPMessage", {
    enumerable: false,
    get: () => onCDP,
    set: (fn) => { onCDP = typeof fn === "function" ? fn : null; },
  });
  Object.defineProperty(ego, "onSendCDPMessageError", {
    enumerable: false,
    get: () => onCDPError,
    set: (fn) => { onCDPError = typeof fn === "function" ? fn : null; },
  });
  return ego;
}

async function runScript() {
  let sock;
  try {
    sock = await connect();
  } catch {
    process.stderr.write(
      "[tandem-browser] The Tandem browser is not running. Open Tandem, or run `tandem-browser open`, then retry.\n",
    );
    return 3;
  }
  process.env.EGO_BROWSER_STATE_DIR ||= path.join(os.homedir(), ".local", "state", "tandem-browser");
  process.env.EGO_BROWSER_AGENT_WORKSPACE ||= path.join(root, "skill", "tandem-browser");
  globalThis.ego = createEgo(sock);
  // The harness keys its Page ledger by the browser's pid (see build-sdk.mjs).
  const hello = await globalThis.ego.__call("hello", [{ via: process.env.TANDEM_CLIENT_VIA || "script", name: process.env.TANDEM_CLIENT_NAME || "", key: process.env.TANDEM_AGENT_KEY || "" }]);
  if (hello?.pid) process.env.TANDEM_BROWSER_PID = String(hello.pid);
  const sdk = await import(pathToFileURL(SDK).href);
  let code = 1;
  try {
    code = await sdk.runMain({ argv: [] });
  } finally {
    try {
      await sdk.disposeEgoSdk?.();
    } catch {}
    sock.destroy();
  }
  return code;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    process.stdout.write(USAGE);
    return 0;
  }
  if (cmd === "skill") {
    if (rest.length) {
      process.stderr.write(USAGE);
      return 2;
    }
    if (!fs.existsSync(GUIDE)) {
      process.stderr.write(`[tandem-browser] usage guide not found: ${GUIDE}\n`);
      return 1;
    }
    process.stdout.write(fs.readFileSync(GUIDE, "utf8"));
    return 0;
  }
  if (cmd === "status") {
    const up = await waitForBrowser(500);
    process.stdout.write(up ? `Tandem ${VERSION} is running (${socketPath()})\n` : "Tandem is not running\n");
    return up ? 0 : 1;
  }
  if (cmd === "open") {
    if (await waitForBrowser(300)) {
      process.stdout.write("Tandem is already running\n");
      return 0;
    }
    if (!launchBrowser()) return 1;
    const up = await waitForBrowser(20000);
    process.stdout.write(up ? "Tandem is running\n" : "Tandem did not start within 20 s\n");
    return up ? 0 : 1;
  }
  if (cmd === "mcp") {
    await import(pathToFileURL(path.join(root, "mcp", "tandem-mcp.mjs")).href);
    return new Promise(() => {}); // runs until the client closes stdin
  }
  if (cmd === "cdp") {
    if (rest.length !== 1) {
      process.stderr.write("Usage: tandem-browser cdp SPACE   (the Space is created by tandem-browser or the MCP server)\n");
      return 2;
    }
    try {
      const { base } = JSON.parse(fs.readFileSync(path.join(path.dirname(socketPath()), "cdp.json"), "utf8"));
      process.stdout.write(`${base}${encodeURIComponent(rest[0])}/\n`);
      return 0;
    } catch {
      process.stderr.write("[tandem-browser] No CDP endpoint: is Tandem running (and up to date)?\n");
      return 3;
    }
  }
  if (cmd === undefined || cmd === "nodejs") {
    if (rest.length) {
      process.stderr.write(USAGE);
      return 2;
    }
    return runScript();
  }
  process.stderr.write(`Unknown command: ${cmd}\n${USAGE}`);
  return 2;
}

process.exitCode = await main();
