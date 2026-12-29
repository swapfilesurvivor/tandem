// Local socket the tandem-browser CLI talks to. It serves the `ego` native
// bindings (documented in ego-lite's docs/native-bindings-api.md) and a CDP
// channel filtered so an agent only ever sees the tabs of its own task space.
import net from "node:net";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import { EgoError } from "./state.js";
import { takeSnapshot } from "./snapshot.js";
import { PERSON_HAS_CONTROL } from "./control.js";

export function socketPath() {
  const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  return path.join(base, `tandem-${process.getuid?.() ?? "user"}`, "bridge.sock");
}

async function browserWsUrl(userData) {
  const file = path.join(userData, "DevToolsActivePort");
  for (let i = 0; i < 100; i++) {
    try {
      const [port, p] = fs.readFileSync(file, "utf8").trim().split("\n");
      if (port && p) return `ws://127.0.0.1:${port}${p}`;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("DevToolsActivePort not found");
}

// Browser-level CDP methods an agent may send. Everything else is refused, so a
// task space cannot reach other tabs, other profiles or browser-wide settings.
const FORWARD = new Set([
  "Browser.getVersion",
  "Browser.setDownloadBehavior",
  "Browser.cancelDownload",
  "Target.setDiscoverTargets",
  "Target.getTargets",
  "Target.attachToTarget",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
  "Target.getBrowserContexts",
  "SystemInfo.getInfo",
]);

export async function startBridge(api, userData) {
  const wsUrl = await browserWsUrl(userData);
  api.controlChanged = (space) => { for (const c of connections) c.controlChanged(space); };
  const sock = socketPath();
  fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
  try { fs.unlinkSync(sock); } catch {}
  const server = net.createServer((conn) => new Connection(conn, api, wsUrl));
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(sock, resolve);
  });
  fs.chmodSync(sock, 0o600);
  const cdp = await startCdpServer(api, wsUrl, path.dirname(sock));
  return { socketPath: sock, server, cdp };
}

// ---- CDP endpoint per Space ----------------------------------------------------
// Playwright, Puppeteer, browser-use and friends connect to
//   http://127.0.0.1:<port>/<token>/<space>/      (or the ws:// URL /json/version gives)
// and see an ordinary Chrome that holds only that Space's tabs. Everything goes
// through the same filtered Connection as the CLI. The token lives in cdp.json
// (mode 600) next to the bridge socket, so web pages and other users can't connect.
export async function startCdpServer(api, wsUrl, dir) {
  const token = crypto.randomBytes(18).toString("base64url");
  const findSpace = (key) => {
    const k = decodeURIComponent(key);
    // Only Agent Spaces: your own Spaces are never reachable this way.
    for (const s of api.state.spaces.values()) if ((String(s.id) === k || s.name === k) && s.ownership === "agent") return s;
    return null;
  };
  const parse = (url) => {
    const m = /^\/([^/]+)\/([^/]+)(\/.*)?$/.exec(new URL(url, "http://x").pathname);
    if (!m || m[1].length !== token.length || !crypto.timingSafeEqual(Buffer.from(m[1]), Buffer.from(token))) return null;
    return { space: findSpace(m[2]), key: m[2], rest: (m[3] || "/").replace(/\/+$/, "") || "/" };
  };
  const server = http.createServer((req, res) => {
    const r = req.headers.origin ? null : parse(req.url);
    const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (!r) return json(403, { error: "forbidden" });
    if (!r.space) return json(404, { error: `No Agent Space named ${decodeURIComponent(r.key)}. Create it first (with tandem-browser, or the MCP tool tandem_open).` });
    const host = req.headers.host || `127.0.0.1:${server.address().port}`;
    const ws = `ws://${host}/${token}/${r.key}`;
    if (r.rest === "/json/version") return json(200, { Browser: `Tandem/${api.version}`, "Protocol-Version": "1.3", webSocketDebuggerUrl: ws });
    if (r.rest === "/json" || r.rest === "/json/list") {
      return json(200, !api.maySee(r.space) ? [] : r.space.tabs.map((t) => ({ id: t.targetId, type: "page", title: t.title(), url: t.wc.getURL() })));
    }
    json(404, { error: "not found" });
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    const r = req.headers.origin ? null : parse(req.url);
    if (!r || !r.space) { socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, (client) => {
      const spaceId = r.space.id;
      // The Connection speaks the bridge's line protocol; adapt it to plain CDP frames.
      const adapter = {
        get destroyed() { return client.readyState !== WebSocket.OPEN; },
        write(line) {
          const m = JSON.parse(line);
          if (m.t === "cdp") client.send(m.msg);
          else if (m.t === "cdpError") client.close(1011, String(m.message).slice(0, 120));
        },
        setEncoding() {},
        on() {},
      };
      const conn = new Connection(adapter, api, wsUrl);
      conn.client = { via: "CDP", name: "" };
      conn.plain = true;
      client.on("message", (data) => conn.onCdp({ space: spaceId, msg: data.toString() }));
      client.on("close", () => conn.close());
      client.on("error", () => conn.close());
    });
  });
  const port = Number(process.env.TANDEM_CDP_PORT) || 0;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const info = { port: server.address().port, token, base: `http://127.0.0.1:${server.address().port}/${token}/` };
  const file = path.join(dir, "cdp.json");
  fs.writeFileSync(file, JSON.stringify(info), { mode: 0o600 });
  return { ...info, file, server };
}

// Answer a page's prompt() through the agent connected to it. Chromium knows nothing
// of this dialog, so the bridge plays its CDP part: an opening event, an answer, a closing event.
const connections = new Set();
export function askAgent(targetId, url, message, defaultPrompt) {
  const asked = [...connections].filter((c) => c.pageSessionsOf(targetId).length);
  if (!asked.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(null), 30000);
    const finish = (text) => {
      clearTimeout(timer);
      for (const c of asked) {
        c.prompts.delete(targetId);
        c.pageEvent(targetId, "Page.javascriptDialogClosed", { result: text !== null, userInput: text ?? "" });
      }
      resolve(text);
    };
    for (const c of asked) {
      c.prompts.set(targetId, finish);
      c.pageEvent(targetId, "Page.javascriptDialogOpening", { url, message, type: "prompt", hasBrowserHandler: false, defaultPrompt });
    }
  });
}

class Connection {
  constructor(conn, api, wsUrl) {
    this.conn = conn;
    this.api = api;
    this.wsUrl = wsUrl;
    this.client = null; // {via: "MCP" | "CDP" | "script", name}: who is on the other end
    this.ws = null;
    this.wsQueue = [];
    this.sessions = new Map(); // sessionId -> targetId of the page that owns it
    this.pending = new Map(); // CDP id -> {method, params, space}
    this.spaces = new Set(); // task spaces this connection has driven
    this.announced = new Set(); // targetIds this client has been told about
    this.prompts = new Map(); // targetId -> answer(text | null) for an open prompt()
    this.pageSessions = new Map(); // sessionId -> targetId, for the pages themselves (not their frames)
    this.attached = new Map(); // targetId -> promise of an auto-attach, so callers can wait for it
    this.downloads = new Map(); // guid -> promise: may this client hear about it?
    this.frames = new Map(); // targetId of a frame with its own session -> targetId of its page
    this.plain = false; // an ordinary CDP client: errors go to the command that caused them
    this.gone = new AbortController(); // the client left: stop waiting on its behalf
    connections.add(this);
    let buf = "";
    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) this.onLine(line);
      }
    });
    conn.on("close", () => this.close());
    conn.on("error", () => this.close());
  }

  close() {
    connections.delete(this);
    this.gone.abort();
    for (const answer of [...this.prompts.values()]) answer(null);
    this.ws?.close();
  }

  pageSessionsOf(targetId) {
    return [...this.pageSessions].filter(([s, t]) => t === targetId && this.sessions.has(s)).map(([s]) => s);
  }

  pageEvent(targetId, method, params) {
    for (const sessionId of this.pageSessionsOf(targetId)) this.send({ t: "cdp", msg: JSON.stringify({ method, params, sessionId }) });
  }

  send(obj) {
    if (!this.conn.destroyed) this.conn.write(JSON.stringify(obj) + "\n");
  }

  async onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.t === "call") return this.onCall(msg);
    if (msg.t === "cdp") return this.onCdp(msg);
  }

  async onCall({ id, method, space, args = [] }) {
    try {
      const value = await this.call(method, space, args);
      this.send({ t: "result", id, value });
    } catch (e) {
      if (e instanceof EgoError) {
        // ego resolves most failures as {error, error_code}; snapshot rejects.
        this.send({ t: "result", id, value: { error: e.message, error_code: e.error_code }, reject: method === "snapshot" });
      } else {
        this.send({ t: "result", id, value: { error: String(e?.message || e), error_code: "EGO_OPERATION_FAILED" }, reject: method === "snapshot" });
      }
    }
  }

  requireSpace(space) {
    if (space == null) throw new EgoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    return this.api.state.getSpace(space);
  }

  async call(method, spaceId, args) {
    const api = this.api;
    const state = api.state;
    switch (method) {
      case "hello":
        if (args[0]) this.client = { via: ["MCP", "script"].includes(args[0].via) ? args[0].via : "script", name: String(args[0].name || "").slice(0, 40) };
        this.agent = api.hashKey(args[0]?.key); // its Agent ID, if the person gave it one
        if (this.client && !this.client.name) this.client.name = api.agentName(this.agent) || "";
        return { pid: process.pid, version: api.version };
      case "getBrowserVersion":
        return { currentVersion: api.version, updateAvailable: false };
      case "listProfiles":
        return state.listProfiles();
      case "maySignIn": // has the person turned on Auto sign-in for this site?
        return api.maySignIn(String(args[0] || ""));
      case "savedLogins": // the usernames this agent may sign in with on this page
        return api.savedLogins(String(args[0] || ""), this.agent);
      case "listTaskSpaces":
        return state.listTaskSpaces();
      case "createTaskSpace": {
        const r = api.createTaskSpace(args[0], args[1]);
        this.spaces.add(r.id);
        api.noteClient(r.id, this.client);
        return r;
      }
      case "claimTaskSpace": {
        const r = await api.claimTaskSpace(args[0], this.client, this.gone.signal);
        this.spaces.add(r.id);
        api.noteClient(r.id, this.client);
        return r;
      }
    }
    const space = this.requireSpace(spaceId);
    this.spaces.add(space.id);
    api.noteClient(space.id, this.client);
    switch (method) {
      case "createTab":
        return api.createTab(space.id, args[0]);
      case "listTabs":
        return api.listTabs(space.id);
      case "snapshot": {
        api.requireAgentControl(space);
        const tab = space.activeTab;
        if (!tab || tab.wc.isDestroyed()) throw new EgoError("No page in task space", "EGO_WEB_CONTENTS_UNAVAILABLE");
        try {
          const shot = await takeSnapshot(tab.wc, args[0] || {});
          api.requireAgentControl(space); // the person may have taken over meanwhile
          return shot;
        } catch (e) {
          if (e instanceof EgoError) throw e;
          throw new EgoError(String(e?.message || e), "EGO_SNAPSHOT_FAILED");
        }
      }
      case "signIn": // with a saved password, which the agent never gets
        return api.signIn(space, this.agent, args[0] ? String(args[0]) : "");
      case "closeTaskSpace":
        return api.closeTaskSpace(space.id);
      case "completeTaskSpace":
        return api.completeTaskSpace(space.id);
      case "handOffTaskSpace":
        return api.handOffTaskSpace(space.id);
      case "takeOverTaskSpace":
        return api.takeOverTaskSpace(space.id);
      case "setAgentTaskState":
        return api.setAgentTaskState(space.id, args[0]);
      case "animationHighlightMouseToPosition":
        return api.highlight(space.id, args[0], args[1]);
      default:
        throw new EgoError(`Unknown method ${method}`, "EGO_INVALID_ARGUMENT");
    }
  }

  // ---- CDP -----------------------------------------------------------------

  cdpError(message, code) {
    this.send({ t: "cdpError", message, code });
  }

  reply(msg, result, error) {
    const out = { id: msg.id };
    if (msg.sessionId) out.sessionId = msg.sessionId;
    if (error) out.error = { code: -32000, message: error };
    else out.result = result;
    this.send({ t: "cdp", msg: JSON.stringify(out) });
  }

  ownsTarget(targetId) {
    const tab = this.api.tabForTarget(targetId);
    return Boolean(tab && this.spaces.has(tab.space.id) && tab.space.ownership === "agent");
  }

  // Its pages, and not while the person works in them.
  seesTarget(targetId) {
    return this.ownsTarget(targetId) && this.api.maySee(this.api.tabForTarget(targetId).space);
  }

  // Control of a Space moved. When the person takes it, this client is detached from the pages:
  // whatever it was listening to (network, console, scripts it added) ends there. After Hand back
  // it can attach again; a client that attaches by itself sees the pages come back.
  controlChanged(space) {
    if (!this.spaces.has(space.id)) return;
    if (this.api.maySee(space)) {
      if (this.autoAttach) for (const tab of space.tabs) if (tab.targetId) this.attachTarget(tab.targetId);
      return;
    }
    const targets = new Set(space.tabs.map((t) => t.targetId));
    let cut = false;
    for (const [k, req] of [...this.pending]) {
      if (!targets.has(this.sessions.get(req.sessionId))) continue;
      cut = true;
      this.pending.delete(k);
      if (this.plain) this.reply({ id: req.id, sessionId: req.sessionId }, null, PERSON_HAS_CONTROL);
    }
    if (cut && !this.plain) this.cdpError(space.controlReason || "manual_takeover", "EGO_TASK_SPACE_USER_IN_CONTROL");
    for (const [sessionId, targetId] of [...this.pageSessions]) if (targets.has(targetId)) this.detachPage(sessionId, targetId);
    for (const [sessionId, targetId] of [...this.sessions]) if (targets.has(targetId)) this.sessions.delete(sessionId);
    for (const t of targets) this.attached.delete(t);
  }

  detachPage(sessionId, targetId) {
    this.pageSessions.delete(sessionId);
    this.sessions.delete(sessionId);
    this.internal("Target.detachFromTarget", { sessionId }).catch(() => {});
    this.send({ t: "cdp", msg: JSON.stringify({ method: "Target.detachedFromTarget", params: { sessionId, targetId } }) });
  }

  openWs() {
    if (this.ws) return;
    this.ws = new WebSocket(this.wsUrl, { perMessageDeflate: false, maxPayload: 512 * 1024 * 1024 });
    this.ws.on("open", () => {
      for (const m of this.wsQueue) this.ws.send(m);
      this.wsQueue = [];
    });
    this.ws.on("message", (data) => this.onBrowserMessage(data.toString()));
    this.ws.on("close", () => {
      this.cdpError("The browser-side CDP agent host is no longer available", "EGO_TASK_HOST_DISCONNECTED");
    });
    this.ws.on("error", () => {});
  }

  toBrowser(obj) {
    const text = JSON.stringify(obj);
    this.openWs();
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(text);
    else this.wsQueue.push(text);
  }

  onCdp({ space: spaceId, msg: raw }) {
    let space;
    try {
      space = this.requireSpace(spaceId);
      this.api.requireAgentControl(space);
    } catch (e) {
      if (this.plain && e.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL") {
        try { return this.reply(JSON.parse(raw), null, PERSON_HAS_CONTROL); } catch {}
      }
      return this.cdpError(e.message, e.error_code || "EGO_CDP_SEND_FAILED");
    }
    this.spaces.add(space.id);
    this.api.noteClient(space.id, this.client);
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return this.cdpError("Invalid CDP message", "EGO_INVALID_ARGUMENT");
    }
    const { method, params = {} } = msg;

    if (msg.sessionId) {
      const owner = this.sessions.get(msg.sessionId);
      if (!owner || !this.seesTarget(owner)) return this.reply(msg, null, "Session with given id not found.");
      if (method === "Page.handleJavaScriptDialog" && this.prompts.has(owner)) {
        this.reply(msg, {});
        return this.prompts.get(owner)(params.accept ? params.promptText ?? "" : null);
      }
      if (method.startsWith("Input.")) this.api.wakeTab?.(this.api.tabForTarget(owner));
      if (method === "Input.dispatchMouseEvent" && (params.type === "mouseMoved" || params.type === "mousePressed")) {
        // Draw the agent's cursor where it points (page sessions only, not frames).
        const tab = this.api.tabForTarget(owner);
        if (tab && this.isPageSession(msg.sessionId, owner)) this.api.showCursor(tab, params.x, params.y, params.type === "mousePressed");
      }
      this.pending.set(this.key(msg), { method, params, id: msg.id, sessionId: msg.sessionId });
      return this.toBrowser(msg);
    }

    try {
      switch (method) {
        case "Target.createTarget": {
          const tab = this.api.createTabForTarget(space.id, params.url);
          this.announced.add(tab.targetId);
          // Like Chrome, announce the auto-attached page before answering.
          if (!this.autoAttach) return this.reply(msg, { targetId: tab.targetId });
          return this.attachTarget(tab.targetId).finally(() => this.reply(msg, { targetId: tab.targetId }));
        }
        case "Target.activateTarget": {
          const tab = this.api.tabForTarget(params.targetId);
          if (!tab || !this.seesTarget(params.targetId)) return this.reply(msg, null, "No target with given id found");
          this.api.activateTab(tab);
          return this.reply(msg, {});
        }
        case "Target.closeTarget": {
          const tab = this.api.tabForTarget(params.targetId);
          if (!tab || !this.seesTarget(params.targetId)) return this.reply(msg, null, "No target with given id found");
          this.api.closeTab(tab);
          return this.reply(msg, { success: true });
        }
        case "Target.setAutoAttach":
          // Browser-wide auto-attach would reach the user's tabs too, so emulate it
          // for this Space only (Playwright and Puppeteer rely on it).
          this.autoAttach = Boolean(params.autoAttach);
          this.reply(msg, {});
          if (this.autoAttach) this.startAutoAttach(space);
          return;
        case "Target.setDiscoverTargets":
          this.clientDiscover = Boolean(params.discover);
          if (!params.discover && this.autoAttach) return this.reply(msg, {}); // keep our own discovery on
          break;
        case "Target.attachToTarget":
          if (!this.seesTarget(params.targetId)) return this.reply(msg, null, "No target with given id found");
          if (params.flatten === false) return this.reply(msg, null, "Only flattened sessions are supported");
          break;
        case "Target.getTargetInfo":
          if (params.targetId && !this.seesTarget(params.targetId)) return this.reply(msg, null, "No target with given id found");
          break;
        case "Target.detachFromTarget":
          if (params.sessionId && !this.sessions.has(params.sessionId)) return this.reply(msg, null, "No session with given id found");
          break;
        default:
          if (!FORWARD.has(method)) return this.reply(msg, null, `${method} is not available to a Tandem task space`);
      }
    } catch (e) {
      return this.reply(msg, null, String(e?.message || e));
    }
    this.pending.set(this.key(msg), { method, params, id: msg.id, sessionId: msg.sessionId });
    this.toBrowser(msg);
  }

  // Requests the bridge sends on its own behalf; replies never reach the client.
  internal(method, params = {}, sessionId) {
    this.internalId ??= 1_000_000_000;
    const id = ++this.internalId;
    (this.internalWaits ||= new Map());
    return new Promise((resolve, reject) => {
      this.internalWaits.set(id, { resolve, reject });
      this.toBrowser(sessionId ? { id, method, params, sessionId } : { id, method, params });
    });
  }

  async startAutoAttach(space) {
    if (!this.discovering) {
      this.discovering = true;
      if (!this.clientDiscover) await this.internal("Target.setDiscoverTargets", { discover: true }).catch(() => {});
    }
    for (const tab of space.tabs) if (tab.targetId) this.attachTarget(tab.targetId);
  }

  attachTarget(targetId) {
    if (!this.attached.has(targetId)) {
      if (!this.seesTarget(targetId)) return Promise.resolve();
      this.attached.set(targetId, this.doAttach(targetId));
    }
    return this.attached.get(targetId);
  }

  async doAttach(targetId) {
    try {
      const { targetInfo } = await this.internal("Target.getTargetInfo", { targetId });
      if (targetInfo.type !== "page") return;
      const { sessionId } = await this.internal("Target.attachToTarget", { targetId, flatten: true });
      if (!this.seesTarget(targetId)) return void this.internal("Target.detachFromTarget", { sessionId }).catch(() => {});
      this.sessions.set(sessionId, targetId);
      this.pageSessions.set(sessionId, targetId);
      this.emulateFocus(sessionId);
      this.announced.add(targetId);
      this.send({ t: "cdp", msg: JSON.stringify({ method: "Target.attachedToTarget", params: { sessionId, targetInfo: { ...targetInfo, attached: true }, waitingForDebugger: false } }) });
    } catch {
      this.attached.delete(targetId);
    }
  }

  // An agent tab is rarely the window's focused view, and Chromium then drops
  // synthetic mouse presses (moves still arrive). Tell the page it has focus, as
  // Playwright does for every page, so clicks land. Sent before the attach reply,
  // so it is in place before the client's first input.
  emulateFocus(sessionId) {
    this.internal("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId).catch(() => {});
  }

  isPageSession(sessionId, owner) {
    return this.pageSessions.get(sessionId) === owner;
  }

  key(msg) {
    return `${msg.sessionId || ""}:${msg.id}`;
  }

  onBrowserMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.internalWaits?.has(msg.id)) {
      const w = this.internalWaits.get(msg.id);
      this.internalWaits.delete(msg.id);
      return msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result);
    }
    if (msg.id !== undefined) {
      const k = this.key(msg);
      const req = this.pending.get(k);
      this.pending.delete(k);
      if (!req) return;
      if (["Target.attachToTarget", "Target.getTargetInfo"].includes(req.method) && req.params.targetId && !this.seesTarget(req.params.targetId)) {
        // the person took over while Chromium answered
        if (msg.result?.sessionId) this.internal("Target.detachFromTarget", { sessionId: msg.result.sessionId }).catch(() => {});
        return this.reply(msg, null, PERSON_HAS_CONTROL);
      }
      if (req.method === "Target.getTargets" && msg.result?.targetInfos) {
        msg.result.targetInfos = msg.result.targetInfos.filter((t) => this.seesTarget(t.targetId));
        for (const t of msg.result.targetInfos) this.announced.add(t.targetId);
      }
      if (req.method === "Target.attachToTarget" && msg.result?.sessionId) {
        this.sessions.set(msg.result.sessionId, req.params.targetId);
        this.pageSessions.set(msg.result.sessionId, req.params.targetId);
        this.emulateFocus(msg.result.sessionId);
      }
      if (req.method === "Target.detachFromTarget" && req.params.sessionId) {
        this.sessions.delete(req.params.sessionId);
        this.pageSessions.delete(req.params.sessionId);
      }
      if (req.method === "Target.getTargetInfo" && !req.params.targetId) {
        // The browser target itself: harmless, pass through.
      }
      return this.send({ t: "cdp", msg: JSON.stringify(msg) });
    }

    // Events.
    if (msg.sessionId) {
      const owner = this.sessions.get(msg.sessionId);
      if (!owner || !this.seesTarget(owner)) return;
      if (msg.method === "Target.attachedToTarget" && msg.params?.sessionId) {
        // A child of a page we own (an OOPIF or worker): it belongs to the same page.
        this.sessions.set(msg.params.sessionId, owner);
        this.frames.set(msg.params.targetInfo?.targetId, owner);
      }
      if (msg.method === "Target.detachedFromTarget" && msg.params?.sessionId) {
        this.sessions.delete(msg.params.sessionId);
      }
      return this.send({ t: "cdp", msg: text === undefined ? JSON.stringify(msg) : JSON.stringify(msg) });
    }

    const m = msg.method || "";
    if (m === "Target.targetCreated" || m === "Target.targetInfoChanged") {
      const id = msg.params?.targetInfo?.targetId;
      const deliver = () => {
        if (this.seesTarget(id)) {
          this.announced.add(id);
          if (this.clientDiscover || !this.discovering) this.send({ t: "cdp", msg: JSON.stringify(msg) });
          if (this.autoAttach && m === "Target.targetCreated") this.attachTarget(id);
          return true;
        }
        return false;
      };
      // A popup's tab is registered as it opens; give it a moment before deciding.
      if (!deliver() && m === "Target.targetCreated") setTimeout(deliver, 250);
      return;
    }
    if (m === "Target.targetDestroyed" || m === "Target.targetCrashed") {
      const id = msg.params?.targetId;
      if (this.announced.has(id)) {
        this.announced.delete(id);
        this.send({ t: "cdp", msg: JSON.stringify(msg) });
      }
      return;
    }
    if (m === "Target.detachedFromTarget") {
      const sid = msg.params?.sessionId;
      if (this.sessions.has(sid)) {
        this.sessions.delete(sid);
        this.pageSessions.delete(sid);
        this.send({ t: "cdp", msg: JSON.stringify(msg) });
      }
      return;
    }
    if (m === "Target.attachedToTarget") return; // only page-level auto-attach is allowed
    if (m.startsWith("Browser.download")) return this.onDownload(msg);
  }

  // Chromium reports every download in the browser. Pass on those of this client's own pages.
  async onDownload(msg) {
    const { guid, frameId } = msg.params || {};
    if (msg.method === "Browser.downloadWillBegin") this.downloads.set(guid, this.ownsFrame(frameId));
    const own = this.downloads.get(guid);
    if (["completed", "canceled"].includes(msg.params?.state)) this.downloads.delete(guid);
    if (await own) this.send({ t: "cdp", msg: JSON.stringify(msg) });
  }

  async ownsFrame(frameId) {
    if (this.api.tabForTarget(frameId)) return this.seesTarget(frameId);
    if (this.frames.has(frameId)) return this.seesTarget(this.frames.get(frameId));
    const has = (tree) => tree.frame.id === frameId || (tree.childFrames || []).some(has);
    for (const [sessionId, targetId] of this.pageSessions) {
      if (!this.seesTarget(targetId)) continue;
      const tree = await this.internal("Page.getFrameTree", {}, sessionId).catch(() => null);
      if (tree && has(tree.frameTree)) return true;
    }
    return false;
  }
}
