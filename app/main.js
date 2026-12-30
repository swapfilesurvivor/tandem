// Tandem: a Linux browser where you and your AI agents browse side by side.
import { app, BrowserWindow, WebContentsView, ipcMain, session, webContents, Menu, dialog, shell, Notification, clipboard, safeStorage } from "electron";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { State, EgoError } from "./state.js";
import { SpaceControl } from "./control.js";
import { startBridge, askAgent } from "./bridge.js";
import { listBrowserProfiles, readBrowserCookies, storeCookies, isBrowserRunning } from "./chrome-import.js";
import { installSkill } from "./skill-install.js";
import { takeSnap, writeMail } from "./bug-report.js";
import { CHAT_AGENTS, Passwords, PasswordStore, hashKey, keyringCrypto } from "./passwords.js";
import { spawn } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));

// `Tandem.AppImage --cli ...` runs the tandem-browser command instead of the browser.
if (process.argv.includes("--cli")) {
  const i = process.argv.indexOf("--cli");
  process.argv = [process.argv[0], path.join(here, "..", "cli", "tandem-browser.mjs"), ...process.argv.slice(i + 1)];
  app.dock?.hide?.();
  try {
    await import("../cli/tandem-browser.mjs");
  } catch (e) {
    console.error(e?.stack || e);
    process.exitCode = 1;
  }
  // The CLI sets exitCode when its work settles; leave once stdout drains.
  const done = () => process.stdout.write("", () => app.exit(process.exitCode ?? 0));
  setInterval(() => { if (process.exitCode !== undefined) done(); }, 50);
  await new Promise(() => {});
}
const VERSION = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8")).version;

app.setName("Tandem");
app.commandLine.appendSwitch("remote-debugging-port", "0");
app.commandLine.appendSwitch("remote-debugging-address", "127.0.0.1");
// Chromium drops keys and clicks sent before a page's first paint; a fast agent would lose them.
app.commandLine.appendSwitch("allow-pre-commit-input");
// Look like plain Chrome, so sites do not refuse sign-in to an "embedded" browser.
const chromeUA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
app.userAgentFallback = chromeUA;

// Tandem is already open: it gets our links (second-instance) and this copy stops here.
// Going on would replace the open window's bridge socket and cut its agents off.
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
  await new Promise(() => {});
}

const SIDEBAR = 300;
let topOffset = 88; // reported by the UI
let win = null; // the user's window
let state = null;
let passwords = null; // saved passwords (passwords.js)
const tabs = new Map(); // webContents.id -> Tab
// White, but not quite opaque: Chromium stops drawing whatever a fully opaque tab covers,
// and the agent tabs underneath must keep running at full speed.
const PAPER = "rgba(255, 255, 255, 0.996)";
// A page without a background of its own is see-through in such a tab. This blank page lies
// under the shown tab, so the tabs below do not show through it. (A plain View is painted
// below every page, so it would hide nothing.)
let sheet = null;
const permissionWaits = new Map(); // space.id -> [{permission, origin, wc, callbacks}], oldest first (the one shown)

// Who controls each Space. Agents' connections follow it through browserApi.controlChanged.
const control = new SpaceControl({
  promptOpen: (space) => permissionWaits.has(space.id),
  changed: (space) => {
    if (space.ownership === "user") {
      space.agentState = "";
      for (const t of space.tabs) t.openedBy = "user";
    }
    state.save();
    placeViews();
    browserApi.controlChanged?.(space);
    pushUi();
  },
});

const PERMISSION_KEYS = {
  notifications: "notifications",
  geolocation: "location",
  media: "camera",
  midi: "midi",
  midiSysex: "midi",
  "clipboard-read": "clipboard",
  "clipboard-sanitized-write": null, // harmless, allowed
  fullscreen: null, // handled in createTab
  pointerLock: null, // games; Esc always frees the mouse, as in Chrome
  "window-management": "window_management",
  "local-fonts": "local_fonts",
  "storage-access": "storage_access",
  "top-level-storage-access": "storage_access",
  hid: "hid",
  serial: "serial",
  usb: "usb",
  bluetooth: "bluetooth",
};

// ---- Storage allow list ---------------------------------------------------------
// Sites listed here get storage access (their cookies and storage when embedded
// in another site) without a prompt. An entry covers the site and its subdomains:
// "google.com" matches www.google.com and accounts.google.com.

function siteOf(input) {
  let h = String(input || "").trim().toLowerCase();
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//.test(h)) h = new URL(h).hostname;
  } catch {}
  h = h.replace(/^\*\./, "").replace(/\/.*$/, "").replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "");
  return /^[a-z0-9.-]+\.[a-z0-9-]+$|^localhost$/.test(h) ? h : null;
}

const covers = (sites, host) => sites.some((site) => host === site || host.endsWith("." + site));
function storageAllowed(url) {
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return covers(state.storageAllow, host);
}

function addStorageSite(input) {
  const site = siteOf(input);
  if (!site || state.storageAllow.includes(site)) return site;
  state.storageAllow.push(site);
  state.storageAllow.sort();
  state.save();
  // answer any storage prompt that the new entry covers
  for (const id of [...permissionWaits.keys()]) settlePermissions(id, (w) => w.permission === "storage_access" && storageAllowed(w.origin), true);
  pushUi();
  return site;
}

// ---- Auto sign-in ------------------------------------------------------------------
// Sites where agents may press "Sign in with Google" and the like without asking.
// They never type a password or a code, on any site. Only the person changes this list.
function setSignIn(input, allow) {
  const site = siteOf(input);
  if (!site) return;
  state.signInAllow = [...new Set([...state.signInAllow.filter((s) => s !== site), ...(allow ? [site] : [])])].sort();
  state.save();
  pushUi();
}

function removeStorageSite(site) {
  state.storageAllow = state.storageAllow.filter((s) => s !== site);
  state.save();
  pushUi();
}

const STORAGE_PERMISSIONS = new Set(["storage-access", "top-level-storage-access"]);
// Pages and ads ask for these by themselves, often as soon as they open. That must not stop an
// agent, so while one works the answer is no.
const NO_FOR_AGENTS = new Set([...STORAGE_PERMISSIONS, "geolocation", "notifications"]);

// ---- Site permissions --------------------------------------------------------------
// "Always allow" or "Always block", per site and permission. Anything else asks. An entry covers
// the site and its subdomains, and the closest one wins. Only the person changes these, from the
// window: a page an agent works in follows them too, so it isn't left waiting.
const REMEMBERED = new Set(["location", "notifications", "camera", "microphone", "clipboard", "midi", "window_management", "local_fonts"]);

// "allow" when the person allows all of `keys` there, "block" when they block one, otherwise undefined (ask).
function decided(url, keys) {
  const one = (key) => {
    for (let h = siteOf(url); h; h = h.includes(".") ? h.slice(h.indexOf(".") + 1) : "") {
      const d = Object.hasOwn(state.sitePermissions, h) ? state.sitePermissions[h][key] : undefined;
      if (d) return d;
    }
  };
  const all = keys.map(one);
  return all.includes("block") ? "block" : all.length && all.every((d) => d === "allow") ? "allow" : undefined;
}

// decision: "allow", "block", or anything else to ask again.
function setSitePermission(input, key, decision) {
  const site = siteOf(input);
  if (!site || !REMEMBERED.has(key)) return;
  const mine = { ...state.sitePermissions[site] };
  if (decision === "allow" || decision === "block") mine[key] = decision;
  else delete mine[key];
  if (Object.keys(mine).length) state.sitePermissions[site] = mine;
  else delete state.sitePermissions[site];
  state.save();
  // answer the waiting prompts that are decided now
  for (const id of [...permissionWaits.keys()])
    for (const d of ["allow", "block"]) settlePermissions(id, (w) => decided(w.origin, w.keys) === d, d === "allow");
  pushUi();
}

function partitionFor(profileId) {
  return "persist:profile-" + profileId.replace(/[^A-Za-z0-9_-]/g, "_");
}

// Imported logins go to the profile of the Space you're looking at (if it is yours).
function importTargetProfile() {
  const space = state.spaces.get(state.activeSpaceId);
  return space && space.ownership === "user" ? space.profileId : "Default";
}

function configureSession(profileId) {
  const ses = session.fromPartition(partitionFor(profileId));
  if (ses.__tandem) return ses;
  ses.__tandem = true;
  ses.setUserAgent(chromeUA);
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const tab = tabs.get(wc.id);
    // A page may ask for camera and microphone at once: both have to be allowed.
    const media = permission === "media" ? (details.mediaTypes || []).map((t) => (t === "audio" ? "microphone" : "camera")).sort() : [];
    const key = permission === "media" ? media[0] || "camera"
      : permission in PERMISSION_KEYS ? PERMISSION_KEYS[permission] : "permission_prompt";
    if (key === null) return callback(true);
    const keys = media.length ? media : [key];
    const origin = details.requestingUrl || wc.getURL();
    // Chrome decides these without asking. A page an agent works in does not get them.
    if (permission === "screen-wake-lock" || permission === "persistent-storage") return callback(tab?.space.ownership === "user");
    if (STORAGE_PERMISSIONS.has(permission) && storageAllowed(details.requestingUrl || wc.getURL())) return callback(true);
    const known = decided(origin, keys);
    if (known) return callback(known === "allow");
    if (!tab) return callback(false);
    const space = tab.space;
    if (NO_FOR_AGENTS.has(permission) && space.control === "agent") return callback(false);
    // Every other prompt goes to the person. In an agent Space it also pauses the agent.
    control.pause(space, key);
    const waits = permissionWaits.get(space.id) || [];
    const same = waits.find((w) => w.wc === wc && w.keys.join() === keys.join() && w.origin === origin);
    if (same) same.callbacks.push(callback);
    else permissionWaits.set(space.id, [...waits, { permission: key, keys, origin, wc, callbacks: [callback] }]);
    pushUi();
  });
  // Silent checks (document.hasStorageAccess, permissions.query and friends) follow the same lists.
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    if (STORAGE_PERMISSIONS.has(permission)) return storageAllowed(requestingOrigin) || null;
    const key = permission === "media" ? { audio: "microphone", video: "camera" }[details?.mediaType] : PERMISSION_KEYS[permission];
    const known = key ? decided(requestingOrigin, [key]) : undefined;
    if (known) return known === "allow";
    return null; // Chromium's default
  });
  return ses;
}

class Tab {
  constructor(space, view, openedBy) {
    this.space = space;
    this.view = view;
    this.wc = view.webContents;
    this.openedBy = openedBy;
    this.highlight = null;
  }
  url() {
    return this.wc.isDestroyed() ? "" : this.wc.getURL();
  }
  title() {
    return this.wc.isDestroyed() ? "" : this.wc.getTitle() || this.url();
  }
  get targetId() {
    return this.wc.isDestroyed() ? null : this.wc.getOrCreateDevToolsTargetId();
  }
}

function createTab(space, url, { openedBy = "user", options, activate = true } = {}) {
  configureSession(space.profileId);
  const view = options
    ? new WebContentsView(options)
    : new WebContentsView({
        webPreferences: {
          partition: partitionFor(space.profileId),
          sandbox: true,
          contextIsolation: true,
          backgroundThrottling: false,
          preload: path.join(here, "page-preload.cjs"),
          disableHtmlFullscreenWindowResize: true, // we decide below
        },
      });
  view.setBackgroundColor(PAPER);
  const tab = new Tab(space, view, openedBy);
  const wc = view.webContents;
  tabs.set(wc.id, tab);
  space.tabs.push(tab);

  wc.setWindowOpenHandler(() => ({
    action: "allow",
    createWindow: (opts) => {
      const child = createTab(space, null, {
        openedBy: space.control === "agent" ? "agent" : "user",
        options: { webContents: opts.webContents, webPreferences: opts.webPreferences },
      });
      return child.wc;
    },
  }));
  for (const ev of ["page-title-updated", "did-navigate", "did-navigate-in-page", "did-start-loading", "did-stop-loading", "page-favicon-updated"]) {
    wc.on(ev, (_e, arg) => {
      if (ev === "page-favicon-updated") tab.favicon = arg?.[0];
      pushUi();
      if (space.ownership === "user" && (ev === "did-navigate" || ev === "did-navigate-in-page")) saveSoon();
    });
  }
  wc.on("did-navigate", () => passwords.navigated(tab));
  wc.on("did-navigate-in-page", (_e, _url, mainFrame) => { if (mainFrame) passwords.moved(tab); });
  // A page that is gone no longer waits for its permission prompts.
  wc.on("did-navigate", () => settlePermissions(space.id, (w) => w.wc === wc, false));
  wc.on("destroyed", () => {
    settlePermissions(space.id, (w) => w.wc === wc, false);
    removeTab(tab);
  });
  wc.on("before-input-event", (_e, input) => handleShortcut(input));
  handlePageDialogs(wc, space);
  // Your page fills the screen. An agent's page only thinks so: your screen stays yours.
  const fullScreen = (on) => {
    if (space.ownership !== "user") return;
    tab.full = on;
    win.setFullScreen(on);
    placeViews();
  };
  wc.on("enter-html-full-screen", () => fullScreen(true));
  wc.on("leave-html-full-screen", () => fullScreen(false));

  if (url) wc.loadURL(url).catch(() => {});
  if (activate || !space.activeTab) setActiveTab(space, tab);
  else placeViews();
  pushUi();
  return tab;
}

// alert(), confirm() and "leave this page?".
function handlePageDialogs(wc, space) {
  const agentDrives = () => control.mayAct(space);
  // Electron answers dialogs with a system message box. That blocks an agent, which
  // answers through CDP instead, so its dialogs stay out of the box and close by
  // themselves if nobody answers.
  const builtIn = wc.listeners("-run-dialog");
  wc.removeAllListeners("-run-dialog");
  wc.on("-run-dialog", (info, done) => {
    if (agentDrives()) return void setTimeout(() => done(false, ""), 30000);
    for (const f of builtIn) f.call(wc, info, done);
  });
  wc.on("will-prevent-unload", (e) => {
    // Without an answer here Electron silently stays on the page. preventDefault means leave.
    const leave = agentDrives() || dialog.showMessageBoxSync(win, { type: "question", message: "Leave this page?", detail: "Changes you made may not be saved.", buttons: ["Leave", "Stay"], defaultId: 1, cancelId: 1 }) === 0;
    if (leave) e.preventDefault();
  });
}

// prompt(): Electron has none, so page-preload.cjs asks here and waits.
ipcMain.on("page:prompt", async (e, message, value) => {
  const tab = tabs.get(e.sender.id);
  const byAgent = tab && control.mayAct(tab.space);
  e.returnValue = !tab ? null : byAgent ? await askAgent(tab.targetId, tab.url(), message, value) : await askText(message, value);
});

// prompt() for the person. Resolves to the text, or null on cancel.
function askText(message, value = "") {
  return new Promise((resolve) => {
    const w = new BrowserWindow({ parent: win, modal: true, width: 440, height: 210, resizable: false, minimizable: false, title: "Tandem", autoHideMenuBar: true, webPreferences: { sandbox: true } });
    let answer = null;
    w.webContents.on("page-title-updated", (_e, title) => {
      if (title.startsWith("=")) answer = title.slice(1);
      if (title.startsWith("=") || title === "cancel") w.close();
    });
    w.on("closed", () => resolve(answer));
    const page = `<meta charset="utf-8"><title>Tandem</title><style>body{font:14px system-ui;margin:20px;display:grid;gap:14px}p{margin:0;max-height:60px;overflow:auto;white-space:pre-wrap}input{font:inherit;padding:8px}div{text-align:right}</style>
<p id="m"></p><form style="display:grid;gap:14px"><input id="v" autofocus><div><button type="button" id="c">Cancel</button> <button>OK</button></div></form>`;
    w.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page)).then(() =>
      w.webContents.executeJavaScript(`m.textContent=${JSON.stringify(String(message))};v.value=${JSON.stringify(String(value ?? ""))};v.select();c.onclick=()=>document.title="cancel";onkeydown=e=>{if(e.key==="Escape")document.title="cancel"};document.forms[0].onsubmit=e=>{e.preventDefault();document.title="="+v.value};0`)).catch(() => w.close());
  });
}

function removeTab(tab) {
  const space = tab.space;
  tabs.delete(tab.wc.id);
  const i = space.tabs.indexOf(tab);
  if (i >= 0) space.tabs.splice(i, 1);
  try { win?.contentView.removeChildView(tab.view); } catch {}
  if (space.activeTab === tab) space.activeTab = space.tabs[Math.min(i, space.tabs.length - 1)] || null;
  placeViews();
  pushUi();
  if (space.ownership === "user") saveSoon();
}

function closeTab(tab) {
  if (!tab.wc.isDestroyed()) tab.wc.close();
  else removeTab(tab);
}

function setActiveTab(space, tab) {
  space.activeTab = tab;
  placeViews();
  pushUi();
}

// The shown Space's active tab sits on top in the window. Agent tabs that are not
// on screen sit underneath it at the same size: Chromium keeps rendering them
// (a hidden window would stop drawing frames, which stalls input and
// screenshots), and the person only ever sees their own tab.
function placeViews() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize();
  const bounds = { x: SIDEBAR, y: topOffset, width: Math.max(0, w - SIDEBAR), height: Math.max(0, h - topOffset) };
  const shown = state.spaces.get(state.activeSpaceId)?.activeTab || null;
  const cv = win.contentView;
  for (const tab of tabs.values()) {
    if (tab === shown) continue;
    const behind = tab.space.ownership === "agent";
    const attached = cv.children.includes(tab.view);
    if (behind) {
      // Agent tabs that are not shown sit under the shown tab and keep drawing (see
      // the background color in createTab). The bridge also repaints a tab before
      // each input event (wakeTab), so input never waits for a frame.
      if (!attached) cv.addChildView(tab.view, 0);
      tab.view.setBounds(bounds);
    } else if (attached) {
      cv.removeChildView(tab.view);
    }
  }
  if (shown) {
    if (!sheet) {
      sheet = new WebContentsView();
      sheet.setBackgroundColor(PAPER);
      sheet.webContents.loadFile(path.join(here, "ui", "sheet.html"));
    }
    for (const view of [sheet, shown.view]) {
      if (cv.children.includes(view)) cv.removeChildView(view);
      cv.addChildView(view); // on top
      view.setBounds(shown.full ? { x: 0, y: 0, width: w, height: h } : bounds);
    }
  }
}

let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => state.save(), 500);
}

// ---- UI ----------------------------------------------------------------

let uiTimer = null;
function pushUi() {
  clearTimeout(uiTimer);
  uiTimer = setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("state", snapshotForUi());
  }, 16);
}

// A friendlier name for an Agent Space in the sidebar: the sequence and its start time,
// or the task that started the chat.
function spaceLabel(s) {
  if (s.ownership !== "agent") return null;
  const c = chats.get(s.name);
  if (!c) return null;
  const at = c.started ? new Date(c.started).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  if (c.seqId) {
    const q = sequences.find((x) => x.id === c.seqId);
    return `${q ? q.name : "Sequence"}${at ? " · " + at : ""}`;
  }
  const first = c.messages.find((m) => m.role === "user")?.text;
  return first ? `${c.agent === "qwen" ? "Qwen" : "Claude"}: ${first.slice(0, 60)}` : null;
}

// Which agent works in an Agent Space, and how it is connected: {name, via}.
const CLIENT_NAMES = { "claude-code": "Claude Code", "claude-ai": "Claude app", "cursor-vscode": "Cursor" };
function spaceAgent(s) {
  if (s.ownership !== "agent") return null;
  const c = chats.get(s.name);
  if (c?.seqId) return { name: sequences.find((q) => q.id === c.seqId)?.agent === "qwen" ? "Qwen" : "Claude", via: "Sequence" };
  // the chat's own agent: Claude in the chat also comes in through MCP, so this goes first
  if (c?.proc || c?.started) return { name: c.agent === "qwen" ? "Qwen" : "Claude", via: "in-app chat" };
  if (!s.client) return null;
  const { name, via } = s.client;
  return { name: CLIENT_NAMES[name] || name || (via === "MCP" ? "Agent" : "Outside agent"), via };
}

function snapshotForUi() {
  return {
    chat: chatView(),
    sequences: sequencesForUi(),
    storageAllow: state.storageAllow,
    signInAllow: state.signInAllow,
    sitePermissions: state.sitePermissions,
    passwords: passwords.view(),
    activeSpaceId: state.activeSpaceId,
    claims: [...control.claims.values()].map((c) => ({ id: c.id, space: c.space.name, who: c.who })),
    profiles: state.listProfiles().profiles,
    spaces: [...state.spaces.values()].map((s) => {
      const wait = permissionWaits.get(s.id)?.[0];
      return {
        id: s.id,
        name: s.name,
        label: spaceLabel(s),
        agent: spaceAgent(s),
        ownership: s.ownership,
        createdBy: s.createdBy,
        profileId: s.profileId,
        control: s.control,
        controlReason: s.controlReason,
        handedOff: Boolean(s.handedOff),
        borrowed: Boolean(s.borrowed),
        agentState: s.agentState,
        permission: wait ? { permission: wait.permission, keys: wait.keys, origin: wait.origin, rememberable: Boolean(siteOf(wait.origin)) && wait.keys.every((k) => REMEMBERED.has(k)) } : null,
        activeTab: s.activeTab ? s.activeTab.wc.id : null,
        canFill: passwords.canFill(s.activeTab),
        offer: s.activeTab?.offer ? { id: s.activeTab.offer.id, kind: s.activeTab.offer.kind, site: s.activeTab.offer.site, user: s.activeTab.offer.user } : null,
        tabs: s.tabs.map((t) => ({
          id: t.wc.id,
          title: t.title(),
          url: t.url(),
          loading: !t.wc.isDestroyed() && t.wc.isLoading(),
          favicon: t.favicon || null,
          canBack: !t.wc.isDestroyed() && t.wc.navigationHistory.canGoBack(),
          canForward: !t.wc.isDestroyed() && t.wc.navigationHistory.canGoForward(),
          openedBy: t.openedBy,
        })),
      };
    }),
  };
}

function normalizeUrl(input) {
  const text = String(input || "").trim();
  if (!text) return "about:blank";
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  if (/^[^\s]+\.[^\s]{2,}(\/.*)?$/.test(text) || text.startsWith("localhost")) return "https://" + text;
  return "https://duckduckgo.com/?q=" + encodeURIComponent(text);
}

function showSpace(id) {
  state.activeSpaceId = id;
  placeViews();
  pushUi();
}

function userCreateSpace(name, profileId) {
  const space = state.createSpace({ name: name || `Space ${state.nextSpaceId}`, profileId, createdBy: "user" });
  createTab(space, "about:blank");
  showSpace(space.id);
  state.save();
  return space;
}

function activeSpace() {
  return state.spaces.get(state.activeSpaceId);
}

function handleShortcut(input) {
  if (input.type !== "keyDown" || !input.control) return;
  const space = activeSpace();
  const key = input.key.toLowerCase();
  if (key === "t" && space) createTab(space, "about:blank");
  else if (key === "w" && space?.activeTab) closeTab(space.activeTab);
  else if (key === "l") win.webContents.send("focus-url");
  else if (key === "r" && space?.activeTab) space.activeTab.wc.reload();
}

function registerIpc() {
  ipcMain.handle("ui:ready", () => snapshotForUi());
  ipcMain.on("ui:top", (_e, px) => {
    topOffset = Math.round(px);
    placeViews();
  });
  ipcMain.on("ui:showSpace", (_e, id) => showSpace(id));
  ipcMain.on("ui:agentSend", (_e, text) => agentSend(text));
  ipcMain.on("ui:agentStop", () => agentStop());
  ipcMain.handle("ui:seqSave", (_e, q) => seqSave(q));
  ipcMain.on("ui:seqDelete", (_e, id) => {
    sequences = sequences.filter((q) => q.id !== id);
    saveSequences();
    pushUi();
  });
  ipcMain.handle("ui:seqRun", (_e, opts) => seqRun(opts || {}));
  ipcMain.on("ui:seqControl", (_e, cmd) => seqControl(cmd));
  ipcMain.on("ui:seqOpenFolder", (_e, dir) => {
    const root = runsRoot();
    const target = path.resolve(String(dir || root));
    if (target === root || target.startsWith(root + path.sep)) shell.openPath(fs.existsSync(target) ? target : root);
  });
  ipcMain.on("ui:newSpace", (_e, { name, profileId, newProfile }) => {
    if (newProfile) profileId = state.addProfile(newProfile).id;
    userCreateSpace(name, profileId);
  });
  ipcMain.on("ui:newProfile", (_e, name) => {
    state.addProfile(name);
    pushUi();
  });
  ipcMain.on("ui:closeSpace", (_e, id) => {
    const s = state.spaces.get(id);
    // closing an Agent Space also stops its agent and drops its chat
    const c = s && chats.get(s.name);
    if (c?.proc) c.proc.stdin ? c.proc.stdin.write("stop\n") : c.proc.kill("SIGTERM");
    if (c) chats.delete(s.name);
    closeSpace(s);
  });
  ipcMain.on("ui:renameSpace", (_e, { id, name }) => {
    const s = state.spaces.get(id);
    if (s && name) {
      s.name = name;
      state.save();
      pushUi();
    }
  });
  ipcMain.on("ui:newTab", () => {
    const s = activeSpace();
    if (s) createTab(s, "about:blank");
  });
  ipcMain.on("ui:selectTab", (_e, id) => {
    const t = tabs.get(id);
    if (t) setActiveTab(t.space, t);
  });
  ipcMain.on("ui:closeTab", (_e, id) => {
    const t = tabs.get(id);
    if (t) closeTab(t);
  });
  ipcMain.on("ui:navigate", (_e, text) => {
    const s = activeSpace();
    if (!s) return;
    const tab = s.activeTab || createTab(s, null);
    tab.wc.loadURL(normalizeUrl(text)).catch(() => {});
  });
  ipcMain.on("ui:nav", (_e, action) => {
    const wc = activeSpace()?.activeTab?.wc;
    if (!wc) return;
    if (action === "back") wc.navigationHistory.goBack();
    if (action === "forward") wc.navigationHistory.goForward();
    if (action === "reload") wc.reload();
    if (action === "stop") wc.stop();
  });
  // The person takes an agent Space over, or hands it back.
  ipcMain.on("ui:takeOver", (_e, id) => {
    const s = state.spaces.get(id);
    if (s) control.takeOver(s);
  });
  ipcMain.on("ui:claim", async (_e, { id, allow }) => {
    const claim = [...control.claims.values()].find((c) => c.id === id);
    if (allow && claim) await passwords.clear(claim.space);
    control.answerClaim(id, allow);
  });
  ipcMain.on("ui:handBack", async (_e, id) => {
    const s = state.spaces.get(id);
    if (s) await passwords.clear(s);
    if (s && control.handBack(s)) {
      // handing back during a Sequence's "You do this" step means the person is done
      const c = chats.get(s.name);
      const f = c?.flow;
      const step = f?.steps.find((st) => st.id === f.current);
      if (c?.proc?.stdin && f?.state === "review" && step?.kind === "you") c.proc.stdin.write("continue\n");
    }
  });
  ipcMain.on("ui:permission", (_e, { id, allow, always }) => {
    const wait = permissionWaits.get(id)?.[0];
    if (!wait) return;
    if (always && allow && wait.permission === "storage_access") addStorageSite(wait.origin); // also answers it
    else if (always) for (const key of wait.keys) setSitePermission(wait.origin, key, allow ? "allow" : "block");
    settlePermissions(id, (w) => w === wait, allow);
  });
  ipcMain.on("ui:sitePermission", (_e, { site, permission, decision }) => setSitePermission(site, permission, decision));
  ipcMain.on("ui:storageAdd", (_e, site) => addStorageSite(site));
  ipcMain.handle("ui:reportSnap", async () => ({
    ...(await takeSnap(win, state.spaces.get(state.activeSpaceId)?.activeTab, VERSION)),
    to: state.reportTo,
  }));
  ipcMain.handle("ui:reportMail", (_e, report) => {
    state.reportTo = report.to;
    state.save();
    return writeMail(report, (url) => {
      const mine = [...state.spaces.values()].filter((s) => s.ownership === "user");
      const space = mine.find((s) => s.id === state.activeSpaceId) || mine[0] || userCreateSpace("Home", "Default");
      const tab = createTab(space, url);
      showSpace(space.id);
      return tab;
    });
  });
  ipcMain.handle("ui:importInfo", () => {
    const profileId = importTargetProfile();
    return { profiles: listBrowserProfiles(), target: state.profiles.find((p) => p.id === profileId)?.name || profileId };
  });
  ipcMain.handle("ui:importLogins", async (_e, { from, sites }) => {
    try {
      const profileId = importTargetProfile();
      const { browser, sites: clean, cookies, skipped } = await readBrowserCookies(String(from), (sites || []).map(String));
      if (!cookies.length) return { ok: false, message: `No logins for ${clean.join(", ")} in ${browser}. Sign in there first.` };
      const { stored, failed } = await storeCookies(configureSession(profileId), cookies);
      // Reload open tabs of those sites in that profile, so they pick the login up.
      for (const tab of tabs.values()) {
        if (tab.space.profileId !== profileId || tab.wc.isDestroyed()) continue;
        try { const h = new URL(tab.wc.getURL()).hostname; if (clean.some((s) => h === s || h.endsWith("." + s))) tab.wc.reload(); } catch {}
      }
      if (failed.length) console.warn("tandem: import skipped", failed.slice(0, 5));
      const running = isBrowserRunning(String(from).split(":")[0]) ? ` ${browser} is open, so its newest changes may be missing; close it and import again if a site still asks you to sign in.` : "";
      return { ok: stored > 0, message: `Imported ${stored} cookies for ${clean.join(", ")} from ${browser}.${failed.length + skipped ? ` ${failed.length + skipped} could not be copied.` : ""} Open tabs of those sites were reloaded.${running}` };
    } catch (e) {
      return { ok: false, message: String(e?.message || e) };
    }
  });
  ipcMain.on("ui:storageRemove", (_e, site) => removeStorageSite(site));
  ipcMain.on("ui:signIn", (_e, { site, allow }) => setSignIn(site, allow));
  ipcMain.on("ui:pwMenu", () => passwords.menu(activeSpace()?.activeTab));
  ipcMain.on("ui:pwAnswer", (_e, { id, what }) => passwords.answer([...tabs.values()].find((t) => t.offer?.id === id), id, what));
  ipcMain.handle("ui:pwAdd", (_e, entry) => passwords.add(entry || {}));
  ipcMain.on("ui:pwShow", (_e, id) => passwords.show(id));
  ipcMain.on("ui:pwRemove", (_e, id) => passwords.remove(id));
  ipcMain.on("ui:pwAccess", (_e, id) => passwords.access(id));
  ipcMain.handle("ui:pwAgentAdd", (_e, name) => passwords.addAgent(name));
  ipcMain.on("ui:pwAgentRemove", (_e, id) => passwords.removeAgent(id));
  ipcMain.on("ui:pwAsk", (_e, site) => passwords.forgetNever(site));
}

// Answer the waiting prompts of a Space that `pick` chooses; the next one is shown then.
function settlePermissions(id, pick, allow) {
  const waits = permissionWaits.get(id) || [];
  const settled = waits.filter(pick);
  if (!settled.length) return;
  const left = waits.filter((w) => !settled.includes(w));
  if (left.length) permissionWaits.set(id, left);
  else permissionWaits.delete(id);
  for (const w of settled) for (const callback of w.callbacks) callback(Boolean(allow));
  // An agent that a prompt paused goes on once no prompt is left.
  const s = state.spaces.get(id);
  if (s) control.promptsAnswered(s, settled.map((w) => w.permission), left[0]?.permission);
  pushUi();
}

function closeSpace(space) {
  if (!space) return;
  control.forget(space);
  settlePermissions(space.id, () => true, false);
  for (const tab of [...space.tabs]) closeTab(tab);
  state.spaces.delete(space.id);
  if (state.activeSpaceId === space.id) {
    const next = [...state.spaces.values()].find((s) => s.ownership === "user") || [...state.spaces.values()][0];
    state.activeSpaceId = next?.id ?? null;
  }
  if (state.spaces.size === 0) userCreateSpace("Home");
  state.emit("changed");
  state.save();
  placeViews();
  pushUi();
}

// ---- Agent chat (sidebar) -------------------------------------------------------
// Each chat belongs to one agent Space, keyed by the Space's name. The agent is
// Claude (Claude Code through Tandem's MCP server, agent/tandem-claude.mjs) or
// Qwen (a local model through tandem-browser, agent/tandem-qwen.mjs).

const chats = new Map(); // space name -> {messages: [{role, type, text}], proc}
let newChat = { messages: [], proc: null }; // the composer when no agent Space is shown

function chatFor(space) {
  if (!space || space.ownership !== "agent") return null;
  if (!chats.has(space.name)) chats.set(space.name, { messages: [], proc: null, agent: space.name.startsWith("qwen-") ? "qwen" : "claude" });
  return chats.get(space.name);
}

function chatView() {
  const space = activeSpace();
  const chat = chatFor(space);
  const c = chat || newChat;
  return {
    target: chat ? space.name : null,
    agent: chat ? chat.agent : null,
    flow: chat?.flow || null,
    running: Boolean(c.proc),
    messages: c.messages.slice(-200),
  };
}

function agentSend(input) {
  const picked = typeof input === "object" && input ? input : { text: input };
  let text = String(picked.text || "").trim();
  if (!text) return;
  const shown = activeSpace();
  let chat = chatFor(shown);
  let name;
  let cont = false;
  if (chat) {
    if (chat.proc) return; // busy; the UI disables sending
    name = shown.name;
    cont = true;
  } else {
    const agent = picked.agent === "qwen" ? "qwen" : "claude";
    name = `${agent}-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
    chat = { messages: [], proc: null, agent, started: new Date().toISOString() };
    chats.set(name, chat);
  }
  const context = chat.messages
    .filter((m) => m.role === "user" || m.type === "done" || m.type === "ask")
    .slice(-6)
    .map((m) => `${m.role === "user" ? "User" : "You"}: ${m.text}`)
    .join("\n");
  chat.messages.push({ role: "user", type: "user", text });

  const script = path.join(here, "..", "agent", chat.agent === "qwen" ? "tandem-qwen.mjs" : "tandem-claude.mjs");
  // a follow-up in a Sequence's Space is a Claude chat that starts there, told about the run
  let ctx = context;
  if (chat.agent === "sequence") {
    cont = false;
    const q = sequences.find((x) => x.id === chat.seqId);
    const f = chat.flow;
    let found = "";
    try { found = fs.readFileSync(path.join(f?.runDir || "", "summary.txt"), "utf8"); } catch {}
    if (!found) found = chat.messages.filter((m) => m.type === "note").map((m) => m.text).join("\n");
    ctx = [
      `This Space ran the sequence "${q?.name || "?"}" (${f?.state || "unknown state"}). Its steps:`,
      ...(f?.steps || q?.steps || []).map((st, i) => `${i + 1}. [${st.kind}] ${st.text}${f?.done?.includes(st.id) ? " (done)" : f?.current === st.id ? " (stopped here)" : ""}`),
      found ? `What it found:\n${found.slice(0, 3000)}` : "",
      f?.runDir ? `Its results are saved in ${f.runDir}.` : "",
    ].filter(Boolean).join("\n");
  }
  const args = [script, "--json", "--no-finish", "--space", name];
  if (cont) args.push("--continue");
  if (ctx) args.push("--context", ctx);
  args.push(text);
  startAgent(chat, name, args, { showOnStart: !cont });
}

// Runs an agent script and streams its JSON events into the chat.
function startAgent(chat, name, args, { showOnStart = true, stdin = false } = {}) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", TANDEM_BROWSER: path.join(here, "..", "cli", "tandem-browser.mjs") };
  // Its own Agent ID, for saved passwords. A follow-up in a Sequence's Space is always Claude.
  const qwen = args[0].endsWith("tandem-qwen.mjs") || (args[0].endsWith("tandem-sequence.mjs") && sequences.find((q) => q.id === chat.seqId)?.agent === "qwen");
  env.TANDEM_AGENT_KEY = CHAT_AGENTS.find((a) => a.id === (qwen ? "chat-qwen" : "chat-claude")).key;
  const proc = spawn(process.execPath, args, { env, stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"] });
  chat.proc = proc;
  let buf = "";
  proc.stdout.on("data", (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try {
        const ev = JSON.parse(line);
        if (ev.type === "flow") {
          chat.flow = ev.flow;
          const seq = sequences.find((q) => q.id === chat.seqId);
          if (seq) recordRun(seq, { dir: ev.flow.runDir, state: ev.flow.state, when: chat.started, scheduled: Boolean(chat.scheduled) });
          pushUi();
          continue;
        }
        chat.messages.push({ role: "agent", type: ev.type, text: ev.text });
        if (ev.type === "info" && showOnStart) {
          // the agent's Space now exists: show it, so the person can watch
          const sp = [...state.spaces.values()].find((x) => x.name === name);
          if (sp && state.activeSpaceId !== sp.id) showSpace(sp.id);
        }
        if (ev.type === "thought" || ev.type === "plan" || ev.type === "step") {
          const sp = [...state.spaces.values()].find((x) => x.name === name);
          if (sp) sp.agentState = ev.text.slice(0, 120);
        }
        pushUi();
      } catch {}
    }
  });
  let err = "";
  proc.stderr.on("data", (d) => (err += d));
  proc.on("close", (code) => {
    chat.proc = null;
    if (code && code !== 0 && err.trim()) chat.messages.push({ role: "agent", type: "error", text: err.trim().split("\n").slice(-3).join(" ") });
    if (chat.seqId) {
      saveSequences();
      finishedRun(chat, name);
    }
    const sp = [...state.spaces.values()].find((x) => x.name === name);
    if (sp) sp.agentState = "Waiting for you";
    pushUi();
  });
  pushUi();
}

// ---- Sequences: flowcharts of steps that Claude runs end to end -------------------
// Stored in sequences.json in Tandem's settings folder; each run writes its results to
// Documents/Tandem Sequences/<sequence>/<date time>/.

let sequences = [];
const seqFile = () => path.join(app.getPath("userData"), "sequences.json");
const runsRoot = () => path.join(app.getPath("documents"), "Tandem Sequences");
function loadSequences() {
  try { sequences = JSON.parse(fs.readFileSync(seqFile(), "utf8")); } catch { sequences = []; }
}
function saveSequences() {
  fs.writeFileSync(seqFile(), JSON.stringify(sequences, null, 2));
}
function sequencesForUi() {
  const running = new Map([...chats.entries()].filter(([, c]) => c.seqId && c.proc).map(([n, c]) => [c.seqId, n]));
  return sequences.map((q) => {
    const due = q.schedule && q.schedule.mode !== "off" ? nextDue(q.schedule, new Date(q.lastScheduledAt || q.scheduleSince || Date.now())) : null;
    return { ...q, running: running.get(q.id) || null, nextRun: due ? due.toISOString() : null };
  });
}
const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "sequence";
const cleanStep = (st) => ({
  id: String(st.id || Math.random().toString(36).slice(2, 8)).replace(/[^a-z0-9]/gi, "").slice(0, 12),
  kind: ["do", "each", "if", "you"].includes(st.kind) ? st.kind : "do",
  text: String(st.text || "").slice(0, 2000),
  review: Boolean(st.review),
  ...(st.kind === "if" ? { yes: String(st.yes || "next"), no: String(st.no || "skip") } : {}),
});

function cleanSchedule(sch) {
  const mode = ["off", "daily", "weekdays", "weekly", "hourly"].includes(sch?.mode) ? sch.mode : "off";
  const time = /^\d{2}:\d{2}$/.test(sch?.time || "") ? sch.time : "09:00";
  return { mode, time, day: Math.min(6, Math.max(0, Number(sch?.day ?? 1) || 0)), hours: Math.min(24, Math.max(1, Number(sch?.hours) || 4)) };
}

function seqSave(input) {
  const q = {
    id: String(input.id || Date.now().toString(36)).replace(/[^a-z0-9]/gi, ""),
    name: String(input.name || "Untitled sequence").trim().slice(0, 80) || "Untitled sequence",
    steps: (input.steps || []).map(cleanStep).filter((st) => st.text.trim()),
    agent: input.agent === "qwen" ? "qwen" : "claude",
    schedule: cleanSchedule(input.schedule),
  };
  const old = sequences.find((x) => x.id === q.id);
  // a new or changed schedule counts from now, so it does not fire for times already past
  if (JSON.stringify(old?.schedule || null) !== JSON.stringify(q.schedule)) {
    q.scheduleSince = new Date().toISOString();
    q.lastScheduledAt = null;
  }
  const i = sequences.findIndex((x) => x.id === q.id);
  if (i >= 0) sequences[i] = { ...sequences[i], ...q };
  else sequences.push(q);
  saveSequences();
  pushUi();
  return q.id;
}

function recordRun(seq, run) {
  seq.runs = (seq.runs || []).filter((r) => r.dir !== run.dir);
  seq.runs.unshift(run);
  seq.runs = seq.runs.slice(0, 20);
  seq.lastRun = run;
}

// After a run ends: tell the person (for scheduled runs, or when they are looking elsewhere),
// and close the Space of a scheduled run that finished cleanly.
function finishedRun(chat, name) {
  const q = sequences.find((x) => x.id === chat.seqId);
  const f = chat.flow;
  if (!q || !f) return;
  const last = [...chat.messages].reverse().find((m) => m.type === "done" || m.type === "error");
  const sp = [...state.spaces.values()].find((x) => x.name === name);
  const watching = sp && state.activeSpaceId === sp.id && win?.isFocused();
  if ((chat.scheduled || !watching) && Notification.isSupported()) {
    const n = new Notification({
      title: `${q.name}: ${f.state === "done" ? "finished" : f.state}`,
      body: String(last?.text || "").slice(0, 200),
    });
    n.on("click", () => {
      if (f.runDir) shell.openPath(f.runDir);
    });
    n.show();
  }
  if (chat.scheduled && f.state === "done" && sp && state.activeSpaceId !== sp.id) {
    closeSpace(sp);
    chats.delete(name);
    pushUi();
  }
}

// ---- schedules ----
// schedule: {mode: "off"|"daily"|"weekdays"|"weekly"|"hourly", time: "HH:MM", day: 0-6, hours: N}
function nextDue(sch, after) {
  if (!sch || sch.mode === "off" || !sch.mode) return null;
  if (sch.mode === "hourly") return new Date(after.getTime() + Math.max(1, Number(sch.hours) || 1) * 3600e3);
  const [hh, mm] = String(sch.time || "09:00").split(":").map(Number);
  for (let d = 0; d <= 8; d++) {
    const c = new Date(after);
    c.setDate(c.getDate() + d);
    c.setHours(hh || 0, mm || 0, 0, 0);
    if (c <= after) continue;
    const wd = c.getDay();
    if (sch.mode === "weekdays" && (wd === 0 || wd === 6)) continue;
    if (sch.mode === "weekly" && wd !== Number(sch.day ?? 1)) continue;
    return c;
  }
  return null;
}
function scheduleTick() {
  const now = new Date();
  for (const q of sequences) {
    if (!q.schedule || q.schedule.mode === "off") continue;
    const since = new Date(q.lastScheduledAt || q.scheduleSince || now.toISOString());
    const due = nextDue(q.schedule, since);
    if (!due || due > now) continue;
    q.lastScheduledAt = now.toISOString();
    saveSequences();
    // a run missed while Tandem was closed still happens if it is less than 12 hours late
    if (now - due < 12 * 3600e3) {
      const r = seqRun({ id: q.id, scheduled: true });
      if (!r.ok) console.warn(`tandem: scheduled run of "${q.name}" skipped: ${r.message}`);
    }
  }
  pushUi();
}

function seqRun({ id, stepMode, scheduled = false }) {
  const q = sequences.find((x) => x.id === id);
  if (!q || !q.steps.length) return { ok: false, message: "This sequence has no steps yet." };
  if ([...chats.values()].some((c) => c.seqId === id && c.proc)) return { ok: false, message: "It is already running." };
  const stamp = new Date().toISOString().replace("T", " ").slice(0, 19).replace(/:/g, "-");
  const runDir = path.join(runsRoot(), slug(q.name), stamp);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "sequence.json"), JSON.stringify(q, null, 2));
  const name = `seq-${slug(q.name).slice(0, 16)}-${new Date().toISOString().slice(11, 19).replace(/:/g, "")}`;
  const chat = { messages: [{ role: "user", type: "user", text: scheduled ? `Scheduled run of "${q.name}"` : `Run sequence "${q.name}"${stepMode ? " one step at a time" : ""}` }], proc: null, agent: "sequence", seqId: id, flow: null, scheduled, started: new Date().toISOString() };
  chats.set(name, chat);
  const args = [path.join(here, "..", "agent", "tandem-sequence.mjs"), "--json", "--file", path.join(runDir, "sequence.json"), "--run-dir", runDir, "--space", name];
  if (stepMode) args.push("--step");
  if (scheduled) args.push("--unattended");
  args.push("--agent", q.agent === "qwen" ? "qwen" : "claude");
  const prev = [...(q.runs || []), q.lastRun].filter(Boolean).find((r) => r.state === "done" && r.dir && fs.existsSync(path.join(r.dir, "result.json")));
  if (prev) args.push("--previous", prev.dir);
  // a scheduled run works in the background; a run you started is shown so you can watch
  startAgent(chat, name, args, { stdin: true, showOnStart: !scheduled });
  return { ok: true, space: name };
}

function seqControl(cmd) {
  const c = chatFor(activeSpace());
  if (!c?.proc?.stdin || !["pause", "resume", "step", "continue", "stop"].includes(cmd)) return;
  c.proc.stdin.write(cmd + "\n");
}

function agentStop() {
  const c = chatFor(activeSpace()) || newChat;
  if (c.proc) {
    if (c.proc.stdin) c.proc.stdin.write("stop\n");
    else c.proc.kill("SIGTERM");
    c.messages.push({ role: "agent", type: "error", text: "Stopped." });
    pushUi();
  }
}

// ---- Browser API used by the agent bridge -----------------------------------

const requireAgentControl = (space) => control.require(space);

const browserApi = {
  version: VERSION,
  state,
  tabs,
  getState: () => state,
  tabForTarget(targetId) {
    const wc = webContents.fromDevToolsTargetId(targetId);
    return wc ? tabs.get(wc.id) || null : null;
  },
  requireAgentControl,
  maySee: (space) => control.maySee(space),
  maySignIn: (host) => covers(state.signInAllow, host.toLowerCase()),
  // Saved passwords, for an agent that came with this key (or none).
  hashKey,
  agentName: (hash) => passwords.agentOf(hash)?.name,
  savedLogins: (url, hash) => passwords.loginsFor(url, hash),
  async signIn(space, hash, user) {
    requireAgentControl(space);
    const tab = space.activeTab;
    if (!tab || tab.wc.isDestroyed()) throw new EgoError("No page in task space", "EGO_WEB_CONTENTS_UNAVAILABLE");
    try { return await passwords.signIn(tab, hash, user); }
    catch (e) { return { refused: e.refused ? e.message : "Tandem could not sign in here." }; }
  },
  controlChanged: null, // set by the bridge
  // Remember who drives a Space (shown in the sidebar). In-app chats name themselves.
  noteClient(id, client) {
    const space = state.spaces.get(id);
    if (!space || !client || chats.get(space.name)?.proc) return;
    if (space.client?.via === client.via && space.client?.name === client.name) return;
    space.client = client;
    pushUi();
  },
  createTaskSpace(name, profileId) {
    const space = state.createSpace({ name, profileId, createdBy: "agent" });
    state.save();
    // A Space always holds a tab, so the agent has a page to drive at once.
    createTab(space, "about:blank", { openedBy: "agent" });
    if (state.activeSpaceId == null) showSpace(space.id);
    pushUi();
    return state.describeSpace(space);
  },
  // An agent asks for one of the person's Spaces: the sidebar asks them, every time.
  async claimTaskSpace(id, client, signal) {
    const space = state.getSpace(id);
    const who = client?.name ? CLIENT_NAMES[client.name] || client.name : "An outside agent";
    const asked = control.claim(space, who, signal);
    if (control.claims.has(id) && !win?.isFocused() && Notification.isSupported()) {
      const n = new Notification({ title: "Tandem", body: `${who} wants to use your Space "${space.name}".` });
      n.on("click", () => win?.focus());
      n.show();
    }
    await asked;
    return state.describeSpace(space);
  },
  closeTaskSpace(id) {
    const space = state.getSpace(id);
    if (control.mayClose(space)) {
      closeSpace(space);
      return `${id} task space closed.`;
    }
    for (const tab of space.tabs.filter((t) => t.openedBy === "agent")) closeTab(tab);
    control.finish(space);
    return `${id} belongs to the person: it stays open, and only the agent's tabs were closed.`;
  },
  completeTaskSpace(id) {
    control.finish(state.getSpace(id));
    return `${id} task space completed.`;
  },
  handOffTaskSpace(id) {
    control.handOff(state.getSpace(id));
    return `${id} has been handed off to the user.`;
  },
  // Control returns only when the person hands it back, so this can only confirm that they did.
  takeOverTaskSpace(id) {
    control.require(state.getSpace(id), false);
    return `${id} is under the agent's control.`;
  },
  setAgentTaskState(id, text) {
    const space = state.getSpace(id);
    requireAgentControl(space);
    space.agentState = text;
    pushUi();
    return `${id} state updated.`;
  },
  createTab(id, url) {
    const space = state.getSpace(id);
    requireAgentControl(space);
    const tab = createTab(space, url || "about:blank", { openedBy: "agent" });
    return { targetId: tab.targetId, url: url, index: space.tabs.indexOf(tab) };
  },
  listTabs(id) {
    const space = state.getSpace(id);
    requireAgentControl(space);
    return {
      tabs: space.tabs.map((t, index) => ({
        index,
        targetId: t.targetId,
        url: t.url(),
        title: t.title(),
        active: t === space.activeTab,
        openedBy: t.openedBy,
      })),
    };
  },
  // A tab under the shown one gets no frames, and queued input waits for one.
  wakeTab(tab) {
    if (tab && !tab.wc.isDestroyed()) tab.wc.invalidate();
  },
  showCursor(tab, x, y, press) {
    if (!tab || tab.wc.isDestroyed()) return;
    tab.wc.executeJavaScriptInIsolatedWorld(998, [{ code: cursorScript(x, y, press) }]).catch(() => {});
  },
  activateTab(tab) {
    setActiveTab(tab.space, tab);
  },
  closeTab,
  createTabForTarget(spaceId, url) {
    const space = state.getSpace(spaceId);
    requireAgentControl(space);
    return createTab(space, url || "about:blank", { openedBy: "agent" });
  },
  activeTabOf(id) {
    const space = state.getSpace(id);
    return space.activeTab;
  },
  async highlight(id, x, y) {
    const space = state.getSpace(id);
    requireAgentControl(space);
    const wc = space.activeTab?.wc;
    if (!wc) throw new EgoError("No tab in task space", "EGO_WEB_CONTENTS_UNAVAILABLE");
    await wc.executeJavaScriptInIsolatedWorld(999, [{ code: highlightScript(x, y) }]).catch(() => {});
    return `${id} mouse highlight shown.`;
  },
};

// The agent's own cursor: drawn inside the agent's tab, never the person's
// mouse. pointer-events:none keeps it out of hit tests; aria-hidden keeps it
// out of snapshots.
// It hangs off <html>, so a page that transforms or zooms its <body> can't move
// it, and its own box says where the page put it, which is corrected for.
// It glides to where it is moving, and jumps there for a press: the click must
// not take effect while the cursor is still on its way.
// It is a popover, shown again at each press, so it is drawn above dialogs too.
function cursorScript(x, y, press) {
  return `(() => {
    let host = document.getElementById('__tandem_agent_cursor');
    if (!host) {
      host = document.createElement('div');
      host.id = '__tandem_agent_cursor';
      host.setAttribute('aria-hidden', 'true');
      host.popover = 'manual';
      host.style.cssText = 'position:fixed;left:0;top:0;width:100px;height:100px;margin:0;border:0;padding:0;background:transparent;overflow:visible;z-index:2147483647;pointer-events:none';
      const root = host.attachShadow({ mode: 'closed' });
      // the drawing's tip is at (2,2): the margin puts it exactly on the point
      root.innerHTML = '<div class="c" style="position:absolute;left:0;top:0;width:0;height:0;will-change:transform">'
        + '<svg width="22" height="26" viewBox="0 0 22 26" style="position:absolute;left:-2px;top:-2px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))">'
        + '<path d="M2 2 L2 21 L7.5 16 L11 24 L14.5 22.5 L11 14.8 L18.5 14.8 Z" fill="#e0702f" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>'
        + '<span class="r" style="position:absolute;left:-14px;top:-14px;width:28px;height:28px;box-sizing:border-box;border-radius:50%;border:2px solid #e0702f;opacity:0"></span></div>';
      host.__ring = root.querySelector('.r');
      host.__cursor = root.querySelector('.c');
      document.documentElement.appendChild(host);
    }
    try { if (${press ? "true" : "false"}) host.hidePopover(); host.showPopover(); } catch {} // already shown, or not in the page
    const box = host.getBoundingClientRect(), scale = box.width / 100 || 1;
    host.__cursor.style.transition = ${press ? "'none'" : "'transform .35s cubic-bezier(.3,.7,.2,1)'"};
    host.__cursor.style.transform = 'translate(' + (${Number(x)} - box.x) / scale + 'px, ' + (${Number(y)} - box.y) / scale + 'px)';
    if (${press ? "true" : "false"}) {
      const r = host.__ring;
      r.animate([{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.4)', opacity: 0 }], { duration: 500, easing: 'ease-out' });
    }
  })()`;
}

function highlightScript(x, y) {
  return `(() => {
    const d = document.createElement('div');
    d.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;border-radius:50%;'
      + 'background:rgba(255,122,69,.35);border:2px solid #ff7a45;left:${Number(x) - 11}px;top:${Number(y) - 11}px;'
      + 'transition:transform .6s ease, opacity .6s ease;transform:scale(.4)';
    document.documentElement.appendChild(d);
    requestAnimationFrame(() => { d.style.transform = 'scale(1.4)'; });
    setTimeout(() => { d.style.opacity = '0'; }, 700);
    setTimeout(() => d.remove(), 1400);
  })()`;
}

// ---- Start -------------------------------------------------------------------

function createWindows() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 720,
    minHeight: 480,
    title: "Tandem",
    backgroundColor: "#f6f4ef",
    icon: path.join(here, "..", "assets", "icon.png"),
    webPreferences: { preload: path.join(here, "ui", "preload.cjs"), contextIsolation: true, sandbox: false },
  });
  win.loadFile(path.join(here, "ui", "index.html"));
  win.on("resize", placeViews);
  win.on("closed", () => app.quit());

}

function openArgUrls(argv) {
  const urls = argv.filter((a) => /^(https?|file):\/\//i.test(a));
  const space = activeSpace();
  if (!space) return;
  for (const u of urls) createTab(space, u);
}

app.on("second-instance", (_e, argv) => {
  openArgUrls(argv);
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  state = new State(app.getPath("userData"));
  loadSequences();
  setInterval(scheduleTick, 30 * 1000);
  browserApi.state = state;
  const store = new PasswordStore(path.join(app.getPath("userData"), "passwords.enc"), keyringCrypto(safeStorage));
  passwords = new Passwords({
    store,
    electron: { Menu, dialog, clipboard, ipcMain },
    win: () => win,
    tabOf: (id) => tabs.get(id),
    personOnly: (space) => !control.maySee(space),
    mayAct: (space) => control.mayAct(space),
    changed: pushUi,
  });
  store.open().then(pushUi); // may wait for the person to unlock the keyring
  registerIpc();
  createWindows();

  for (const saved of state.saved) {
    try {
      const space = state.createSpace({ id: saved.id, name: saved.name, profileId: saved.profileId, createdBy: "user" });
      const urls = saved.urls?.length ? saved.urls : ["about:blank"];
      urls.forEach((u, i) => createTab(space, u, { activate: i === (saved.active ?? 0) }));
    } catch {}
  }
  if (state.spaces.size === 0) userCreateSpace("Home");
  if (state.activeSpaceId == null) state.activeSpaceId = [...state.spaces.keys()][0];
  placeViews();
  openArgUrls(process.argv.slice(1));

  const bridge = await startBridge(browserApi, app.getPath("userData"));
  console.log(`tandem: bridge listening on ${bridge.socketPath}`);
  try {
    if (app.isPackaged || process.env.TANDEM_INSTALL === "1") installSkill(app.isPackaged);
  } catch (e) {
    console.warn("tandem: skill install skipped:", e.message);
  }
});

app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => {
  for (const c of chats.values()) c.proc?.kill("SIGTERM");
});
