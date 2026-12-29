// Saved passwords. Sites, usernames and passwords live in one file, encrypted with a key
// that the system keyring keeps. A password leaves this process in two ways only: into the
// page it belongs to, or into a system window. Both start with a system menu or window that
// a page, or an agent driving one, can't press. The window's own page never gets a saved password.
// Agents sign in with a password only where the person allowed it: Tandem fills it in and
// sends the form, and the agent is told how that went, not what the password is.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX = 1000; // longest username or password we take from a page
const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/;

// The site a saved password belongs to: exactly this address, apart from "www.".
// Null where a password could be read on its way, so nothing is saved or filled there.
export function siteKey(input) {
  let u;
  try { u = new URL(input); } catch { return null; }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOCAL.test(u.hostname))) return null;
  return `${u.protocol}//${u.host.replace(/^www\./, "")}`;
}

// What a person types in the list: "example.com" or a whole address.
export function typedSite(text) {
  const t = String(text || "").trim();
  if (!t || /\s/.test(t)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) return siteKey(t);
  return siteKey((LOCAL.test(t.replace(/[:/]\d*.*$/, "")) ? "http://" : "https://") + t);
}

// Without a keyring, Electron still "encrypts", but with a key that is the same on every
// computer (marked v10). That protects nothing, so it counts as no encryption.
export function keyringCrypto(safeStorage) {
  return {
    async encrypt(text) {
      const data = await safeStorage.encryptStringAsync(text);
      if (!/^v1[12]/.test(data.subarray(0, 3).toString("latin1"))) throw new Error("no keyring");
      return data;
    },
    decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
  };
}

export const hashKey = (key) => (key ? crypto.createHash("sha256").update(String(key)).digest("hex") : "");

// Tandem's own agents need no key from the person: each start gives them a new one.
export const CHAT_AGENTS = [{ id: "chat-claude", name: "Claude in Tandem" }, { id: "chat-qwen", name: "Qwen in Tandem" }]
  .map((a) => { const key = crypto.randomUUID(); return { ...a, key, hash: hashKey(key) }; });

export class PasswordStore {
  // cipher: { encrypt(text) -> Buffer, decrypt(Buffer) -> text }, both may be async
  constructor(file, cipher) {
    Object.assign(this, { file, cipher });
    this.problem = null; // why nothing can be saved now: "keyring" or "locked"
    this.list = []; // [{id, site, user, agents}], never the passwords; agents: "all" or a list of IDs
    this.agents = []; // [{id, name, hash}]: Agent IDs. The key itself is not kept
    this.never = []; // sites that are not asked about
    this.queue = Promise.resolve(); // one change at a time
  }

  async open() {
    try {
      await this.cipher.encrypt("test");
      this.problem = null;
    } catch {
      this.problem = "keyring";
      return;
    }
    await this.#read().catch(() => {});
  }

  async #read() {
    let data = { entries: [], never: [], agents: [] };
    let raw = null;
    try { raw = fs.readFileSync(this.file); } catch (e) { if (e.code !== "ENOENT") { this.problem = "locked"; throw e; } }
    if (raw) {
      try {
        data = JSON.parse(await this.cipher.decrypt(raw));
      } catch (e) {
        this.problem = "locked"; // another key: keep the file as it is, never write over it
        throw e;
      }
    }
    this.problem = null;
    this.#show(data);
    return data;
  }

  #show(data) {
    this.list = data.entries.map(({ id, site, user, agents = [] }) => ({ id, site, user, agents })).sort((a, b) => a.site.localeCompare(b.site) || a.user.localeCompare(b.user));
    this.agents = data.agents;
    this.never = [...data.never].sort();
  }

  #change(fn) {
    const job = this.queue.then(async () => {
      const data = await this.#read();
      fn(data);
      const raw = await this.cipher.encrypt(JSON.stringify(data));
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file + ".tmp", raw, { mode: 0o600 });
      fs.renameSync(this.file + ".tmp", this.file);
      this.#show(data);
    });
    this.queue = job.catch(() => {});
    return job;
  }

  async get(id) {
    return (await this.#read()).entries.find((e) => e.id === id) || null;
  }

  at(site) {
    return this.list.filter((e) => e.site === site);
  }

  // Whether to ask about a password that was just used: "save", "update", or null.
  async compare({ site, user, password }) {
    if (this.problem || this.never.includes(site)) return null;
    const known = (await this.#read()).entries.filter((e) => e.site === site);
    const same = known.find((e) => e.user === user) || (!user && known.length === 1 ? known[0] : null);
    if (!same) return { kind: "save", user };
    return same.password === password ? null : { kind: "update", user: same.user };
  }

  save({ site, user, password }) {
    return this.#change((data) => {
      const old = data.entries.find((e) => e.site === site && e.user === user);
      if (old) old.password = password;
      else data.entries.push({ id: crypto.randomUUID(), site, user, password, agents: [] });
      data.never = data.never.filter((s) => s !== site);
    });
  }

  remove(id) {
    return this.#change((data) => { data.entries = data.entries.filter((e) => e.id !== id); });
  }

  // agents: "all", or the Agent IDs that may sign in with this password
  allow(id, agents) {
    return this.#change((data) => { for (const e of data.entries) if (e.id === id) e.agents = agents; });
  }

  async addAgent(name) {
    const key = "tandem_" + crypto.randomBytes(24).toString("base64url");
    await this.#change((data) => { data.agents.push({ id: crypto.randomUUID(), name, hash: hashKey(key) }); });
    return key;
  }

  removeAgent(id) {
    return this.#change((data) => {
      data.agents = data.agents.filter((a) => a.id !== id);
      for (const e of data.entries) if (Array.isArray(e.agents)) e.agents = e.agents.filter((a) => a !== id);
    });
  }

  setNever(site, on) {
    return this.#change((data) => { data.never = [...new Set([...data.never.filter((s) => s !== site), ...(on ? [site] : [])])]; });
  }
}

// ---- Between the pages, the person and the store ---------------------------------------

const ASK_WITHIN = 30000; // a page that moves on this soon after a password was sent took it
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const OFFER_FOR = 5 * 60000; // an unanswered question does not keep a password around

export class Passwords {
  // tabOf(webContentsId) -> Tab; personOnly(space) -> no agent can see it now;
  // mayAct(space) -> an agent has control
  constructor({ store, electron, win, tabOf, personOnly, mayAct, changed }) {
    Object.assign(this, { store, win, tabOf, personOnly, mayAct, changed });
    Object.assign(this, { Menu: electron.Menu, dialog: electron.dialog, clipboard: electron.clipboard });
    const on = (channel, fn) => electron.ipcMain.on(channel, (e, arg) => {
      const from = this.#from(e);
      if (from && this.personOnly(from.tab.space)) fn(from.tab, from.site, arg || {}); // what an agent types is not saved
    });
    for (const channel of ["page:filled", "page:cleared"]) electron.ipcMain.on(channel, (e, arg) => {
      const tab = this.tabOf(e.sender.id);
      if (tab && e.senderFrame === e.sender.mainFrame) tab[channel]?.(arg || {});
    });
    on("page:login-name", (tab, site, { user }) => { tab.loginName = { site, user: String(user).slice(0, MAX), at: Date.now() }; });
    on("page:login", (tab, site, { user, password, done }) => this.#typed(tab, site, user, password, done));
    electron.ipcMain.handle("page:fill", (e, want) => {
      const from = this.#from(e);
      return from ? this.#handOver(from.tab, from.site, want || {}) : null;
    });
  }

  // A page that writes to us: its tab and site, or null if we do not deal with it.
  #from(e) {
    const tab = this.tabOf(e.sender.id);
    const frame = e.senderFrame;
    if (!tab || !frame || frame !== e.sender.mainFrame) return null;
    const site = siteKey(frame.origin);
    return site && { tab, site };
  }

  // ---- saving ----
  #typed(tab, site, user, password, done) {
    if (typeof password !== "string" || !password || password.length > MAX) return;
    user = String(user || "").slice(0, MAX);
    if (!user && tab.loginName?.site === site && Date.now() - tab.loginName.at < OFFER_FOR) user = tab.loginName.user;
    clearTimeout(tab.typedTimer);
    tab.typed = { site, user, password };
    tab.typedTimer = setTimeout(() => { tab.typed = null; }, ASK_WITHIN);
    if (done) this.moved(tab);
  }

  navigated(tab) {
    tab.filled = false;
    tab["page:cleared"]?.({});
    this.moved(tab);
  }

  // The page went on after a password was sent, so ask whether to keep it.
  async moved(tab) {
    const t = tab.typed;
    if (!t) return;
    clearTimeout(tab.typedTimer);
    tab.typed = null;
    const ask = await this.store.compare(t).catch(() => null);
    if (!ask) return;
    this.#drop(tab);
    tab.offer = { ...t, user: ask.user, kind: ask.kind, id: crypto.randomUUID() };
    tab.offerTimer = setTimeout(() => { this.#drop(tab); this.changed(); }, OFFER_FOR);
    this.changed();
  }

  #drop(tab) {
    clearTimeout(tab.offerTimer);
    tab.offer = null;
  }

  // The banner's answer: "save", "never", or "no".
  async answer(tab, id, what) {
    const o = tab?.offer;
    if (!o || o.id !== id) return;
    this.#drop(tab);
    try {
      if (what === "save") await this.store.save(o);
      if (what === "never") await this.store.setNever(o.site, true);
    } catch { this.#failed(); }
    this.changed();
  }

  #failed() {
    this.dialog.showMessageBox(this.win(), { type: "error", message: "The password was not saved.", detail: this.why() || "Tandem could not write its password file.", buttons: ["OK"] });
  }

  why() {
    if (this.store.problem === "keyring") return "Tandem found no unlocked system keyring to keep the key in, so it does not save passwords. Unlock or install one (GNOME Keyring or KWallet) and start Tandem again.";
    if (this.store.problem === "locked") return "Your saved passwords can't be opened with the key in this keyring. Tandem leaves the file as it is.";
    return null;
  }

  // ---- filling ----
  canFill(tab) {
    if (!tab || tab.wc.isDestroyed() || !this.personOnly(tab.space)) return 0;
    return this.store.at(siteKey(tab.url())).length;
  }

  // The person picks in a system menu. Nothing is filled before that.
  menu(tab) {
    if (!this.canFill(tab)) return;
    const site = siteKey(tab.url());
    this.Menu.buildFromTemplate([
      { label: `Fill in on ${new URL(site).host}`, enabled: false },
      ...this.store.at(site).map((e) => ({ label: (e.user || "(no username)").replace(/&/g, "&&"), click: () => this.#fill(tab, e) })),
    ]).popup({ window: this.win() });
  }

  #fill(tab, entry) {
    if (tab.wc.isDestroyed() || !this.personOnly(tab.space)) return;
    tab.fill = { ...entry, until: Date.now() + 5000 };
    tab.wc.mainFrame.send("page:fill", {});
  }

  // One message to the page, and its answer.
  #ask(tab, channel, reply, arg, ms) {
    return new Promise((resolve) => {
      const done = (r) => { clearTimeout(timer); tab[reply] = null; resolve(r); };
      const timer = setTimeout(done, ms, null);
      tab[reply] = done;
      if (channel) tab.wc.mainFrame.send(channel, arg);
    });
  }

  // The page's fields are ready. The password goes only to the site it was saved for.
  async #handOver(tab, site, { password }) {
    const f = tab.fill;
    tab.fill = null;
    if (!f || f.site !== site || Date.now() > f.until) return null;
    const entry = await this.store.get(f.id).catch(() => null);
    if (!entry || !(f.agent ? this.mayAct(tab.space) && this.#allowed(entry, f.agent) : this.personOnly(tab.space))) return null;
    if (password) tab.filled = true;
    return { user: entry.user, password: password ? entry.password : null };
  }

  // Before an agent gets a Space: empty the fields we filled that were not sent yet.
  async clear(space) {
    await Promise.all(space.tabs.map(async (tab) => {
      tab.fill = tab.typed = null;
      if (tab.filled && !tab.wc.isDestroyed()) await this.#ask(tab, "page:clear", "page:cleared", {}, 1500);
      tab.filled = false;
    }));
  }

  // ---- agents ----
  // `agent` is the hash of the key an agent came with, or "" if it has none.
  agentOf(hash) {
    return (hash && [...CHAT_AGENTS, ...this.store.agents].find((a) => a.hash === hash)) || null;
  }

  #allowed(entry, agent) {
    const who = this.agentOf(agent);
    return entry.agents === "all" || Boolean(who && entry.agents?.includes(who.id));
  }

  // The usernames this agent may sign in with on this page.
  loginsFor(url, agent) {
    return this.store.at(siteKey(url)).filter((e) => this.#allowed(e, agent)).map((e) => e.user);
  }

  // Sign in for an agent. Resolves to {user, still}; still: the page asks for the password again.
  async signIn(tab, agent, user) {
    const refuse = (why) => { throw Object.assign(new Error(why), { refused: true }); };
    const site = siteKey(tab.url());
    const host = site ? new URL(site).host : "this page";
    const mine = this.store.at(site).filter((e) => this.#allowed(e, agent));
    if (!mine.length) refuse(`The person has not let you use a saved password on ${host}. Ask them to sign in. (They can allow it: Passwords in Tandem's sidebar.)`);
    const pick = user ? mine.filter((e) => e.user === user) : mine;
    if (pick.length !== 1) refuse(`Say which user: ${mine.map((e) => e.user || "(no username)").join(", ")}.`);
    const entry = { ...pick[0], agent: agent || "any" };
    let named = false;
    const start = Date.now();
    for (; Date.now() - start < (named ? 12000 : 4000); await wait(300)) { // the next page may need longer
      if (tab.wc.isDestroyed() || !this.mayAct(tab.space)) refuse("The person took over before you were signed in.");
      if (tab.wc.isLoadingMainFrame()) continue;
      if (siteKey(tab.url()) !== site) refuse(`The page moved on to another site before it asked for the password. The saved password is only for ${host}.`);
      tab.fill = { ...entry, until: Date.now() + 5000 };
      const r = await this.#ask(tab, "page:fill", "page:filled", { press: true, nameToo: !named }, 4000);
      if (r?.step === "name") named = true; // sites that ask for the password on the next page
      if (r?.step !== "password") continue;
      const sent = await this.#ask(tab, null, "page:cleared", null, 7000);
      tab.filled = false;
      return { user: entry.user, still: Boolean(sent?.still) };
    }
    tab.fill = null;
    refuse(named ? "The username is filled in, but no password field came up. Look at the page: it may want something else first." : "There is no sign-in form on this page. Open the site's sign-in page first.");
  }

  // ---- the list ----
  view() {
    const names = Object.fromEntries([...CHAT_AGENTS, ...this.store.agents].map((a) => [a.id, a.name]));
    return {
      list: this.store.list.map((e) => ({ ...e, agents: e.agents === "all" ? "all" : e.agents.map((id) => names[id]).filter(Boolean) })),
      never: this.store.never,
      agents: this.store.agents.map(({ id, name }) => ({ id, name })),
      problem: this.why(),
    };
  }

  // Who may sign in with a password. A system menu, so that an agent can't choose for itself.
  access(id) {
    const e = this.store.list.find((x) => x.id === id);
    if (!e) return;
    const set = (agents) => () => this.store.allow(id, agents).catch(() => this.#failed()).then(() => this.changed());
    const all = e.agents === "all";
    const some = all ? [] : e.agents;
    this.Menu.buildFromTemplate([
      { label: `Who may sign in as ${(e.user || "(no username)").replace(/&/g, "&&")}`, enabled: false },
      { label: "Only me", type: "checkbox", checked: !all && !some.length, click: set([]) },
      { label: "All agents", type: "checkbox", checked: all, click: set("all") },
      { type: "separator" },
      ...[...CHAT_AGENTS, ...this.store.agents].map((a) => ({
        label: a.name.replace(/&/g, "&&"), type: "checkbox", checked: some.includes(a.id),
        click: set(some.includes(a.id) ? some.filter((x) => x !== a.id) : [...some, a.id]),
      })),
    ]).popup({ window: this.win() });
  }

  async addAgent(input) {
    const name = String(input || "").trim().slice(0, 40);
    if (!name) return "Give the agent a name.";
    if ([...CHAT_AGENTS, ...this.store.agents].some((a) => a.name === name)) return "That name is taken.";
    let key;
    try { key = await this.store.addAgent(name); } catch { return this.why() || "Tandem could not write its password file."; }
    this.changed();
    const { response } = await this.dialog.showMessageBox(this.win(), { type: "none", title: "Agent ID", message: `The key for "${name}"`, detail: `${key}\n\nStart the agent with it: TANDEM_AGENT_KEY=<key>. Tandem shows it only now, so copy it. Whoever has it can sign in wherever you allow "${name}".`, buttons: ["Copy", "Close"], defaultId: 0, cancelId: 1 });
    if (response === 0) this.clipboard.writeText(key);
    return null;
  }

  async removeAgent(id) {
    const a = this.store.agents.find((x) => x.id === id);
    if (!a) return;
    const { response } = await this.dialog.showMessageBox(this.win(), { type: "question", message: `Delete the Agent ID "${a.name}"?`, detail: "Its key stops working at once, on every site.", buttons: ["Delete", "Cancel"], defaultId: 1, cancelId: 1 });
    if (response !== 0) return;
    await this.store.removeAgent(id).catch(() => this.#failed());
    this.changed();
  }

  async add({ site, user, password }) {
    const key = typedSite(site);
    if (!key) return "Type a site like example.com. Passwords are only kept for https sites.";
    if (typeof password !== "string" || !password || password.length > MAX) return "Type the password.";
    try {
      await this.store.save({ site: key, user: String(user || "").trim().slice(0, MAX), password });
    } catch { return this.why() || "Tandem could not write its password file."; }
    this.changed();
    return null;
  }

  // In a system window, which no page or agent can read.
  async show(id) {
    const e = await this.store.get(id).catch(() => null);
    if (!e) return;
    const { response } = await this.dialog.showMessageBox(this.win(), { type: "none", title: "Saved password", message: e.password, detail: `${e.user || "(no username)"}\n${new URL(e.site).host}`, buttons: ["Close", "Copy"], defaultId: 0, cancelId: 0 });
    if (response !== 1) return;
    this.clipboard.writeText(e.password);
    setTimeout(() => { if (this.clipboard.readText() === e.password) this.clipboard.clear(); }, 45000).unref?.();
  }

  async remove(id) {
    const e = this.store.list.find((x) => x.id === id);
    if (!e) return;
    const { response } = await this.dialog.showMessageBox(this.win(), { type: "question", message: "Delete this saved password?", detail: `${e.user || "(no username)"} on ${new URL(e.site).host}. This can't be undone.`, buttons: ["Delete", "Cancel"], defaultId: 1, cancelId: 1 });
    if (response !== 0) return;
    await this.store.remove(id).catch(() => this.#failed());
    this.changed();
  }

  async forgetNever(site) {
    await this.store.setNever(site, false).catch(() => {});
    this.changed();
  }
}
