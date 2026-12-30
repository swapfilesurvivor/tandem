const $ = (id) => document.getElementById(id);
const api = window.tandem;
let S = null;
let urlEditing = false;

const REASONS = {
  manual_takeover: "You have control",
  notifications: "This site wants to show notifications",
  location: "This site wants your location",
  camera: "This site wants your camera",
  microphone: "This site wants your microphone",
  clipboard: "This site wants to read your clipboard",
  midi: "This site wants MIDI devices",
  usb: "This site wants a USB device",
  serial: "This site wants a serial port",
  hid: "This site wants an input device",
  bluetooth: "This site wants Bluetooth",
  storage_access: "This site wants storage access",
  window_management: "This site wants to manage windows",
  local_fonts: "This site wants your local fonts",
  permission_prompt: "This site is asking for a permission",
};

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function activeSpace() {
  return S?.spaces.find((s) => s.id === S.activeSpaceId);
}

function host(url) {
  try { return new URL(url).host || url; } catch { return url; }
}

function renderSpaces() {
  for (const [listId, own] of [["user-spaces", "user"], ["agent-spaces", "agent"]]) {
    const ul = $(listId);
    ul.textContent = "";
    for (const s of S.spaces.filter((x) => x.ownership === own)) {
      const li = el("li", [own, s.id === S.activeSpaceId ? "active" : "", own === "agent" && s.control === "agent" ? "working" : "", s.control === "user" && own === "agent" ? "user-control" : ""].join(" "));
      li.append(el("span", "badge"));
      const meta = el("span", "meta");
      const nm = el("span", "name", s.label || s.name);
      nm.title = s.name;
      meta.append(nm);
      let sub = `${s.tabs.length} tab${s.tabs.length === 1 ? "" : "s"}`;
      if (own === "agent") sub = s.permission || s.handedOff ? "Needs you" : s.control === "user" ? "Paused, you have control" : s.agentState || "Agent working";
      meta.append(el("span", "sub", sub));
      if (s.agent) {
        const who = el("span", "who");
        who.append(el("span", "who-name", s.agent.name), el("span", "who-via", s.agent.via));
        who.title = `${s.agent.name}, connected through ${s.agent.via}`;
        meta.append(who);
      }
      li.append(meta);
      const x = el("button", "close", "×");
      x.title = "Close Space";
      x.onclick = (e) => { e.stopPropagation(); api.send("ui:closeSpace", s.id); };
      li.append(x);
      li.onclick = () => api.send("ui:showSpace", s.id);
      li.ondblclick = () => {
        if (own !== "user") return;
        const input = el("input", "rename");
        input.value = s.name;
        meta.firstChild.replaceWith(input);
        input.focus();
        input.select();
        const done = (save) => {
          if (save && input.value.trim()) api.send("ui:renameSpace", { id: s.id, name: input.value.trim() });
          else render(S);
        };
        input.onkeydown = (e) => { if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
        input.onblur = () => done(true);
      };
      ul.append(li);
    }
  }
  $("agent-empty").hidden = S.spaces.some((s) => s.ownership === "agent");
  renderFolds();
}

// Collapsible sidebar sections, remembered between runs. A folded section shows its count.
const folded = new Set(JSON.parse(localStorage.getItem("tandem.folded") || "[]"));
function renderFolds() {
  const counts = {
    user: S.spaces.filter((s) => s.ownership === "user").length,
    agent: S.spaces.filter((s) => s.ownership === "agent").length,
    seq: (S.sequences || []).length,
  };
  for (const b of document.querySelectorAll("[data-fold]")) {
    const key = b.dataset.fold;
    const isFolded = folded.has(key);
    b.classList.toggle("folded", isFolded);
    b.querySelector(".fold-count").textContent = counts[key] ? `(${counts[key]})` : "";
    document.querySelector(`[data-fold-body="${key}"]`).hidden = isFolded;
  }
}
for (const b of document.querySelectorAll("[data-fold]")) {
  b.onclick = () => {
    const key = b.dataset.fold;
    folded.has(key) ? folded.delete(key) : folded.add(key);
    localStorage.setItem("tandem.folded", JSON.stringify([...folded]));
    renderFolds();
  };
}

function renderTabs() {
  const s = activeSpace();
  const box = $("tabs");
  box.textContent = "";
  if (!s) return;
  for (const t of s.tabs) {
    const d = el("div", ["tab", t.id === s.activeTab ? "active" : "", t.loading ? "loading" : "", t.openedBy === "agent" ? "agent-tab" : ""].join(" "));
    if (t.favicon && !t.loading) {
      const img = el("img");
      img.src = t.favicon;
      img.onerror = () => img.replaceWith(el("span", "fav"));
      d.append(img);
    } else d.append(el("span", "fav"));
    const blank = !t.url || t.url === "about:blank";
    d.append(el("span", "title", blank && (!t.title || t.title === "about:blank") ? "New tab" : t.title || host(t.url)));
    d.title = t.title + "\n" + t.url;
    const x = el("button", "x", "×");
    x.onclick = (e) => { e.stopPropagation(); api.send("ui:closeTab", t.id); };
    d.append(x);
    d.onclick = () => api.send("ui:selectTab", t.id);
    d.onauxclick = (e) => { if (e.button === 1) api.send("ui:closeTab", t.id); };
    box.append(d);
  }
  const tab = s.tabs.find((t) => t.id === s.activeTab);
  document.querySelector('[data-nav="back"]').disabled = !tab?.canBack;
  document.querySelector('[data-nav="forward"]').disabled = !tab?.canForward;
  $("reload").textContent = tab?.loading ? "✕" : "↻";
  $("reload").dataset.nav = tab?.loading ? "stop" : "reload";
  if (!urlEditing) $("url").value = tab && tab.url !== "about:blank" ? tab.url : "";
}

function renderBanner() {
  const s = activeSpace();
  const b = $("banner");
  const action = $("banner-action");
  $("banner-allow").hidden = $("banner-deny").hidden = $("banner-always").hidden = $("banner-never").hidden = $("banner-keep").hidden = true;
  $("banner-deny").textContent = "Deny";
  $("banner-allow").textContent = s?.offer && !s.permission && !S.claims?.[0] ? "Save" : "Allow";
  $("fill-password").hidden = !s?.canFill;
  action.hidden = false;
  const claim = S.claims?.[0];
  if (claim) { // shown whichever Space you are in
    b.hidden = false;
    b.className = "user";
    $("banner-text").textContent = `${claim.who} wants to use your Space "${claim.space}": all its tabs, and every site you are signed in to there.`;
    $("banner-allow").hidden = $("banner-deny").hidden = false;
    $("banner-deny").textContent = "Don't allow";
    $("banner-allow").onclick = () => api.send("ui:claim", { id: claim.id, allow: true });
    $("banner-deny").onclick = () => api.send("ui:claim", { id: claim.id, allow: false });
    action.hidden = true;
  } else if (s?.offer && !s.permission) {
    const o = s.offer;
    b.hidden = false;
    b.className = "user";
    $("banner-text").textContent = `${o.kind === "update" ? "Update the saved" : "Save the"} password${o.user ? ` for ${o.user}` : ""} on ${host(o.site)}?`;
    $("banner-allow").hidden = $("banner-deny").hidden = false;
    $("banner-deny").textContent = "Not now";
    $("banner-allow").onclick = () => api.send("ui:pwAnswer", { id: o.id, what: "save" });
    $("banner-deny").onclick = () => api.send("ui:pwAnswer", { id: o.id, what: "no" });
    action.hidden = o.kind === "update";
    action.textContent = "Never here";
    action.onclick = () => api.send("ui:pwAnswer", { id: o.id, what: "never" });
  } else if (!s || (s.ownership !== "agent" && !s.permission)) {
    b.hidden = true;
  } else if (s.permission) {
    b.hidden = false;
    b.className = "user";
    const asked = s.permission.keys?.length > 1 ? "This site wants your camera and microphone" : REASONS[s.permission.permission] || REASONS.permission_prompt;
    $("banner-text").textContent = `${asked} (${host(s.permission.origin)})` + (s.ownership === "agent" ? ". The agent waits for your answer." : "");
    $("banner-allow").hidden = $("banner-deny").hidden = false;
    $("banner-allow").onclick = () => api.send("ui:permission", { id: s.id, allow: true });
    $("banner-deny").onclick = () => api.send("ui:permission", { id: s.id, allow: false });
    $("banner-always").onclick = () => api.send("ui:permission", { id: s.id, allow: true, always: true });
    $("banner-always").hidden = !s.permission.rememberable && s.permission.permission !== "storage_access";
    $("banner-never").onclick = () => api.send("ui:permission", { id: s.id, allow: false, always: true });
    $("banner-never").hidden = !s.permission.rememberable;
    action.hidden = true;
  } else if (s.control === "agent") {
    b.hidden = false;
    b.className = "";
    $("banner-text").textContent = `${s.agent ? `${s.agent.name} (${s.agent.via})` : "Agent"} is working here${s.agentState ? ": " + s.agentState : ""}`;
    action.textContent = "Take over";
    action.onclick = () => api.send("ui:takeOver", s.id);
  } else {
    b.hidden = false;
    b.className = "user";
    const who = s.agent ? `${s.agent.name} (${s.agent.via})` : "The agent";
    $("banner-text").textContent = s.handedOff
      ? `${who} needs you here${s.agentState ? ": " + s.agentState : ""}. It sees nothing until you hand back.`
      : `You have control. ${who} is paused and sees nothing in this Space.`;
    $("banner-keep").hidden = !s.borrowed;
    $("banner-keep").onclick = () => api.send("ui:takeOver", s.id);
    action.textContent = "Hand back to agent";
    action.onclick = () => api.send("ui:handBack", s.id);
  }
  requestAnimationFrame(sendTop);
}

let chatCount = -1;
function renderChat() {
  const c = S.chat || { messages: [], running: false };
  const targetSpace = c.target && S.spaces.find((x) => x.name === c.target);
  $("chat-target").textContent = c.target ? "· " + (targetSpace?.label || c.target) : "· new task";
  $("chat-target").title = c.target || "";
  // A new task uses the picked agent; an existing chat keeps the agent it started with.
  const agent = c.agent || pickedAgent();
  const label = agent === "qwen" ? "Qwen" : agent === "sequence" ? "The sequence" : "Claude";
  for (const b of document.querySelectorAll("#agent-pick button")) {
    b.setAttribute("aria-checked", String(b.dataset.agent === (agent === "sequence" ? "claude" : agent)));
    b.disabled = Boolean(c.target) && b.dataset.agent !== (agent === "sequence" ? "claude" : agent);
  }
  $("agent-pick").title = c.target ? `This chat uses ${label}. Start a new task from Home to switch.` : "Which agent does the next task";
  $("chat-input").placeholder = agent === "sequence" ? "Ask Claude about this run, or to do more here…" : c.target ? `Follow up with ${label}…` : `Ask ${label} to do something on the web…`;
  $("chat-send").disabled = c.running;
  $("chat-stop").hidden = !c.running;
  $("agent-pick").hidden = c.running;
  $("chat-status").textContent = c.running ? `${label} is working…` : "";
  renderSeqLive(c);
  const key = (c.target || "") + ":" + c.messages.length;
  if (key === chatCount) return;
  chatCount = key;
  const log = $("chat-log");
  log.textContent = "";
  if (!c.messages.length) {
    log.append(el("p", "hint", c.target
      ? targetSpace?.agent && targetSpace.agent.via !== "in-app chat"
        ? `${targetSpace.agent.name} works here through ${targetSpace.agent.via}, so its messages are in that app. Type below to ask Tandem's own ${label} to work in this Space.`
        : "This agent's chat starts here."
      : "Type a task. The agent you pick below opens its own Agent Space, works there, and answers here. You can watch it and take over any time. For a job with several steps, make a Sequence."));
  }
  for (const m of c.messages) {
    const icon = { action: "→ ", note: "📝 ", ask: "✋ ", done: "", error: "", thought: "", plan: "🗺 Plan\n", step: "▶ ", search: "🔎 " }[m.type] ?? "";
    log.append(el("div", "msg " + (m.role === "user" ? "user" : m.type), icon + m.text));
  }
  log.scrollTop = log.scrollHeight;
}

function render(state) {
  S = state;
  renderSpaces();
  renderTabs();
  renderBanner();
  renderChat();
  renderStorage();
  renderSignIn();
  renderPermissions();
  renderPasswords();
  renderSequences();
}

// A list of sites, each with a Remove button.
function renderSites(list, sites, remove) {
  list.textContent = "";
  if (!sites.length) list.append(el("li", "empty", "No sites yet."));
  for (const site of sites) {
    const li = el("li");
    li.append(el("span", "", site));
    const rm = el("button", "ghost", "Remove");
    rm.type = "button";
    rm.onclick = () => remove(site);
    li.append(rm);
    list.append(li);
  }
}
const renderStorage = () => renderSites($("storage-list"), S.storageAllow || [], (site) => api.send("ui:storageRemove", site));
const renderSignIn = () => renderSites($("signin-list"), S.signInAllow || [], (site) => api.send("ui:signIn", { site, allow: false }));
// Site permissions: one row per site and permission.
const PERMISSION_NAMES = { location: "Location", notifications: "Notifications", camera: "Camera", microphone: "Microphone", clipboard: "Read clipboard", midi: "MIDI devices", window_management: "Manage windows", local_fonts: "Local fonts" };
$("permissions-what").append(...Object.entries(PERMISSION_NAMES).map(([key, name]) => Object.assign(el("option", "", name), { value: key })));
const setPermission = (site, permission, decision) => api.send("ui:sitePermission", { site, permission, decision });
let shownPermissions = "";
function renderPermissions() {
  const all = JSON.stringify(S.sitePermissions || {});
  if (all === shownPermissions && $("permissions-list").children.length) return; // an open menu stays open
  shownPermissions = all;
  const list = $("permissions-list");
  list.textContent = "";
  const rows = Object.entries(S.sitePermissions || {}).sort().flatMap(([site, decided]) => Object.entries(decided).sort().map(([key, d]) => [site, key, d]));
  if (!rows.length) list.append(el("li", "empty", "Nothing decided yet. Press Always allow or Always block when a site asks."));
  for (const [site, key, decision] of rows) {
    const li = el("li");
    const name = el("span", "", site);
    name.append(el("small", "", PERMISSION_NAMES[key] || key));
    const pick = el("select");
    for (const [value, text] of [["allow", "Always allow"], ["block", "Always block"], ["ask", "Ask (remove)"]]) pick.append(Object.assign(el("option", "", text), { value }));
    pick.value = decision;
    pick.onchange = () => setPermission(site, key, pick.value);
    li.append(name, pick);
    list.append(li);
  }
}
$("open-permissions").onclick = () => {
  renderPermissions();
  try { $("permissions-site").value = new URL($("url").value).hostname.replace(/^www\./, ""); } catch { $("permissions-site").value = ""; }
  $("permissions-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
  $("permissions-site").select();
};
function closePermissions() {
  $("permissions-dialog").hidden = true;
  renderBanner();
}
$("permissions-close").onclick = closePermissions;
$("permissions-form").onsubmit = (e) => {
  e.preventDefault();
  const site = $("permissions-site").value.trim();
  if (site) setPermission(site, $("permissions-what").value, $("permissions-decision").value);
  $("permissions-site").value = "";
};

$("open-storage").onclick = () => {
  renderStorage();
  $("storage-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
  $("storage-site").focus();
};
function closeStorage() {
  $("storage-dialog").hidden = true;
  renderBanner();
}
$("storage-close").onclick = closeStorage;
$("storage-form").onsubmit = (e) => {
  e.preventDefault();
  const v = $("storage-site").value.trim();
  if (v) api.send("ui:storageAdd", v);
  $("storage-site").value = "";
};

$("open-signin").onclick = () => {
  let here = "";
  try { here = new URL($("url").value).hostname.replace(/^www\./, ""); } catch {}
  $("signin-site").value = here && !(S.signInAllow || []).includes(here) ? here : ""; // most often it is about this page
  $("signin-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
  $("signin-site").select();
};
function closeSignIn() {
  $("signin-dialog").hidden = true;
  renderBanner();
}
$("signin-close").onclick = closeSignIn;
$("signin-form").onsubmit = (e) => {
  e.preventDefault();
  const site = $("signin-site").value.trim();
  if (site) api.send("ui:signIn", { site, allow: true });
  $("signin-site").value = "";
};

const passwordRow = (name, sub, buttons) => {
  const li = el("li");
  const text = el("span", "", name);
  if (sub) text.append(el("small", "", sub));
  li.append(text);
  for (const [label, title, act] of buttons) {
    const b = el("button", "ghost", label);
    b.type = "button";
    b.title = title;
    b.onclick = act;
    li.append(b);
  }
  return li;
};
function renderPasswords() {
  const p = S.passwords;
  $("password-problem").hidden = !p.problem;
  $("password-problem").textContent = p.problem || "";
  $("password-list").replaceChildren(...(p.list.length ? p.list.map((e) => passwordRow(host(e.site), e.user || "(no username)", [
    [e.agents === "all" ? "All agents" : e.agents.length ? e.agents.join(", ") : "Only me", "Who may sign in with it", () => api.send("ui:pwAccess", e.id)],
    ["Show", "Show it in a window of its own", () => api.send("ui:pwShow", e.id)],
    ["Delete", "Delete it", () => api.send("ui:pwRemove", e.id)],
  ])) : [el("li", "empty", "None yet. Tandem asks when you sign in somewhere.")]));
  $("agent-id-list").replaceChildren(...p.agents.map((a) => passwordRow(a.name, "", [["Delete", "Its key stops working", () => api.send("ui:pwAgentRemove", a.id)]])));
  $("never-wrap").hidden = !p.never.length;
  $("never-list").replaceChildren(...p.never.map((site) => passwordRow(host(site), "", [["Ask again", "Ask to save passwords here again", () => api.send("ui:pwAsk", site)]])));
}
$("fill-password").onclick = () => api.send("ui:pwMenu");
$("open-passwords").onclick = () => {
  $("password-msg").hidden = true;
  $("password-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
};
function closePasswords() {
  $("password-new").value = "";
  $("password-dialog").hidden = true;
  renderBanner();
}
$("password-close").onclick = closePasswords;
const passwordSays = (text) => { $("password-msg").hidden = !text; $("password-msg").textContent = text || ""; };
$("password-form").onsubmit = async (e) => {
  e.preventDefault();
  const problem = await api.ask("ui:pwAdd", { site: $("password-site").value, user: $("password-user").value, password: $("password-new").value });
  passwordSays(problem);
  if (!problem) for (const id of ["password-site", "password-user", "password-new"]) $(id).value = "";
};
const addAgentId = async () => {
  const name = $("agent-id-name").value;
  $("agent-id-name").value = "";
  passwordSays(await api.ask("ui:pwAgentAdd", name));
};
$("agent-id-add").onclick = addAgentId;
$("agent-id-name").onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); addAgentId(); } };

$("open-import").onclick = async () => {
  $("import-result").hidden = true;
  $("import-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
  const info = await api.ask("ui:importInfo");
  const sel = $("import-from");
  sel.textContent = "";
  for (const p of info.profiles) {
    const o = document.createElement("option");
    o.value = p.id;
    o.textContent = p.label;
    sel.append(o);
  }
  $("import-go").disabled = !info.profiles.length;
  $("import-target").textContent = info.profiles.length
    ? `Into the Tandem profile "${info.target}". Spaces in that profile, including Agent Spaces, can use these logins.`
    : "No Chrome, Chromium, Brave or Edge profile found on this computer.";
};
function closeImport() {
  $("import-dialog").hidden = true;
  renderBanner();
}
$("import-close").onclick = closeImport;
$("import-form").onsubmit = async (e) => {
  e.preventDefault();
  const out = $("import-result");
  $("import-go").disabled = true;
  out.hidden = false;
  out.className = "";
  out.textContent = "Importing… (your system may ask to unlock the keyring)";
  const r = await api.ask("ui:importLogins", { from: $("import-from").value, sites: $("import-sites").value.split(/[\s,]+/) });
  $("import-go").disabled = false;
  out.className = r.ok ? "" : "bad";
  out.textContent = r.message;
};

$("open-report").onclick = async () => {
  const snap = await api.ask("ui:reportSnap"); // before the dialog covers what they want to show
  const load = (src) => new Promise((r) => { const i = new Image(); i.onload = () => r(i); i.src = src; });
  const ui = await load(snap.ui);
  const canvas = $("report-picture");
  canvas.width = ui.width;
  canvas.height = ui.height;
  const g = canvas.getContext("2d");
  g.drawImage(ui, 0, 0);
  if (snap.page) {
    const scale = ui.width / snap.width;
    const at = [snap.bounds.x, snap.bounds.y, snap.bounds.width, snap.bounds.height].map((n) => n * scale);
    g.fillStyle = "#fff";
    g.fillRect(...at);
    g.drawImage(await load(snap.page), ...at);
  }
  $("report-text").value = `\n\n${snap.details}`;
  $("report-to").value = snap.to;
  $("report-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
  $("report-text").focus();
  $("report-text").setSelectionRange(0, 0);
};
function closeReport() {
  $("report-dialog").hidden = true;
  renderBanner();
}
$("report-close").onclick = closeReport;
$("report-form").onsubmit = (e) => {
  e.preventDefault();
  api.ask("ui:reportMail", { to: $("report-to").value.trim(), text: $("report-text").value.trim(), picture: $("report-picture").toDataURL("image/png") });
  closeReport();
};

$("chat-form").onsubmit = (e) => {
  e.preventDefault();
  const text = $("chat-input").value.trim();
  if (!text || S.chat?.running) return;
  api.send("ui:agentSend", { text, agent: pickedAgent() });
  $("chat-input").value = "";
};
$("chat-input").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("chat-form").requestSubmit();
  }
};
$("chat-stop").onclick = () => api.send("ui:agentStop");
function pickedAgent() {
  return localStorage.getItem("tandem.agent") === "qwen" ? "qwen" : "claude";
}
for (const b of document.querySelectorAll("#agent-pick button")) {
  b.onclick = () => {
    if (S.chat?.target) return; // an existing chat keeps its agent
    localStorage.setItem("tandem.agent", b.dataset.agent);
    renderChat();
  };
}

// ---- Sequences: a flowchart of steps that Claude runs end to end -----------------
let seqDraft = null; // the sequence being edited: {id, name, steps}
let seqSel = -1; // index of the selected step
const kindLabel = { do: "Do", each: "For each", if: "Check", you: "You" };
const newStep = (kind = "do") => ({ id: Math.random().toString(36).slice(2, 8), kind, text: "", review: false, yes: "next", no: "skip" });

function renderSequences() {
  const list = $("seq-list");
  list.textContent = "";
  for (const q of S.sequences || []) {
    const li = el("li", "seq" + (q.running ? " working" : ""));
    li.append(el("span", "badge"));
    const meta = el("div", "meta");
    meta.append(el("span", "name", q.name));
    const last = q.running ? "Running…" : q.nextRun ? `Next: ${whenText(q.nextRun)}` : q.lastRun ? `Last run: ${q.lastRun.state}` : "Not run yet";
    meta.append(el("span", "sub", `${q.steps.length} step${q.steps.length === 1 ? "" : "s"} · ${q.agent === "qwen" ? "Qwen" : "Claude"} · ${last}`));
    li.append(meta);
    const run = el("button", "ghost run", q.running ? "◼" : "▶");
    run.type = "button";
    run.title = q.running ? "Show the run" : "Run now";
    run.onclick = async (e) => {
      e.stopPropagation();
      if (q.running) return showSpaceByName(q.running);
      const r = await api.ask("ui:seqRun", { id: q.id });
      if (!r.ok) alert(r.message);
    };
    li.append(run);
    li.onclick = () => (q.running ? showSpaceByName(q.running) : openSeq(q));
    list.append(li);
  }
  if (!$("seq-dialog").hidden && seqDraft) renderSeqFlow();
}
function showSpaceByName(name) {
  const sp = S.spaces.find((s) => s.name === name);
  if (sp) api.send("ui:showSpace", sp.id);
}

function openSeq(q) {
  seqDraft = q ? JSON.parse(JSON.stringify({ id: q.id, name: q.name, steps: q.steps, agent: q.agent || "claude", schedule: q.schedule || { mode: "off" } })) : { id: "", name: "", steps: [newStep()], agent: "claude", schedule: { mode: "off" } };
  $("seq-agent").value = seqDraft.agent;
  const sch = seqDraft.schedule;
  $("sch-mode").value = sch.mode || "off";
  $("sch-day").value = String(sch.day ?? 1);
  $("sch-time").value = sch.time || "09:00";
  $("sch-hours").value = sch.hours || 4;
  renderSchedule();
  renderRuns(q);
  for (const st of seqDraft.steps) { st.yes ||= "next"; st.no ||= "skip"; }
  seqSel = 0;
  $("seq-name").value = seqDraft.name;
  $("seq-msg").textContent = "";
  $("seq-delete").hidden = !seqDraft.id;
  $("seq-dialog").hidden = false;
  api.send("ui:top", window.innerHeight);
  renderSeqFlow();
  renderSeqEdit();
  (seqDraft.name ? $("seq-text") : $("seq-name")).focus();
}
function closeSeq() {
  $("seq-dialog").hidden = true;
  seqDraft = null;
  renderBanner();
}

function targetLabel(where, i) {
  const steps = seqDraft.steps;
  if (where === "next") return i + 1 < steps.length ? `step ${i + 2}` : "end";
  if (where === "skip") return i + 2 < steps.length ? `step ${i + 3}` : "end";
  if (where === "end") return "end";
  const j = steps.findIndex((s) => s.id === where);
  return j >= 0 ? `step ${j + 1}` : "next step";
}

function renderSeqFlow() {
  const flow = $("seq-flow");
  flow.textContent = "";
  flow.append(el("div", "flow-cap", "Start"));
  seqDraft.steps.forEach((st, i) => {
    flow.append(el("div", "flow-arrow", "↓"));
    const box = el("button", `flow-box kind-${st.kind}${i === seqSel ? " sel" : ""}`);
    box.type = "button";
    const head = el("div", "flow-head");
    head.append(el("span", "flow-num", String(i + 1)), el("span", "flow-kind", kindLabel[st.kind]));
    if (st.review) head.append(el("span", "flow-flag", "✋ ask me"));
    box.append(head, el("div", "flow-text", st.text || "(empty step: click to write it)"));
    if (st.kind === "each") box.append(el("div", "flow-sub", "↻ repeats for every item in the last list"));
    if (st.kind === "you") box.append(el("div", "flow-sub", "✋ pauses here for you to do this"));
    if (st.kind === "if") box.append(el("div", "flow-sub", `yes → ${targetLabel(st.yes, i)}   ·   no → ${targetLabel(st.no, i)}`));
    box.onclick = () => { seqSel = i; renderSeqFlow(); renderSeqEdit(); $("seq-text").focus(); };
    flow.append(box);
  });
  flow.append(el("div", "flow-arrow", "↓"), el("div", "flow-cap", "Results: table + summary"));
}

function fillTargets(sel, value, i) {
  sel.textContent = "";
  const opts = [["next", "Next step"], ["skip", "Skip the next step"], ["end", "End the run"]];
  seqDraft.steps.forEach((s, j) => { if (j !== i) opts.push([s.id, `Step ${j + 1}: ${(s.text || "").slice(0, 40)}`]); });
  for (const [v, t] of opts) {
    const o = el("option", null, t);
    o.value = v;
    o.selected = v === value;
    sel.append(o);
  }
}

function renderSeqEdit() {
  const st = seqDraft.steps[seqSel];
  $("seq-edit-empty").hidden = Boolean(st);
  $("seq-edit-form").hidden = !st;
  if (!st) return;
  $("seq-edit-num").textContent = `${seqSel + 1} of ${seqDraft.steps.length}`;
  $("seq-text").value = st.text;
  $("seq-kind").value = st.kind;
  $("seq-review").checked = st.review;
  $("seq-branch").hidden = st.kind !== "if";
  fillTargets($("seq-yes"), st.yes, seqSel);
  fillTargets($("seq-no"), st.no, seqSel);
  $("seq-up").disabled = seqSel === 0;
  $("seq-down").disabled = seqSel === seqDraft.steps.length - 1;
}

const selStep = () => seqDraft?.steps[seqSel];
$("seq-text").oninput = () => { selStep().text = $("seq-text").value; renderSeqFlow(); };
$("seq-kind").onchange = () => { selStep().kind = $("seq-kind").value; renderSeqFlow(); renderSeqEdit(); };
$("seq-review").onchange = () => { selStep().review = $("seq-review").checked; renderSeqFlow(); };
$("seq-yes").onchange = () => { selStep().yes = $("seq-yes").value; renderSeqFlow(); };
$("seq-no").onchange = () => { selStep().no = $("seq-no").value; renderSeqFlow(); };
$("seq-name").oninput = () => { seqDraft.name = $("seq-name").value; };
$("seq-agent").onchange = () => { seqDraft.agent = $("seq-agent").value; };
$("seq-add").onclick = () => {
  seqDraft.steps.splice(seqSel + 1, 0, newStep());
  seqSel = seqSel + 1;
  renderSeqFlow(); renderSeqEdit(); $("seq-text").focus();
};
function moveStep(d) {
  const j = seqSel + d;
  const s = seqDraft.steps;
  if (j < 0 || j >= s.length) return;
  [s[seqSel], s[j]] = [s[j], s[seqSel]];
  seqSel = j;
  renderSeqFlow(); renderSeqEdit();
}
$("seq-up").onclick = () => moveStep(-1);
$("seq-down").onclick = () => moveStep(1);
$("seq-del-step").onclick = () => {
  const gone = seqDraft.steps.splice(seqSel, 1)[0];
  for (const s of seqDraft.steps) { if (s.yes === gone.id) s.yes = "next"; if (s.no === gone.id) s.no = "skip"; }
  seqSel = Math.min(seqSel, seqDraft.steps.length - 1);
  renderSeqFlow(); renderSeqEdit();
};

async function saveSeq() {
  seqDraft.name = $("seq-name").value.trim();
  if (!seqDraft.name) { $("seq-msg").textContent = "Give the sequence a name first."; $("seq-name").focus(); return null; }
  if (!seqDraft.steps.some((s) => s.text.trim())) { $("seq-msg").textContent = "Write at least one step."; return null; }
  seqDraft.id = await api.ask("ui:seqSave", seqDraft);
  $("seq-delete").hidden = false;
  $("seq-msg").textContent = "Saved.";
  return seqDraft.id;
}
async function runSeq(stepMode) {
  const id = await saveSeq();
  if (!id) return;
  const r = await api.ask("ui:seqRun", { id, stepMode });
  if (!r.ok) { $("seq-msg").textContent = r.message; return; }
  closeSeq();
}
$("seq-save").onclick = saveSeq;

function whenText(iso) {
  const d = new Date(iso);
  const today = new Date();
  const tomorrow = new Date(Date.now() + 864e5);
  const t = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (d.toDateString() === today.toDateString()) return `today ${t}`;
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow ${t}`;
  return `${d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} ${t}`;
}
function renderSchedule() {
  const mode = $("sch-mode").value;
  seqDraft.schedule = { mode, time: $("sch-time").value || "09:00", day: Number($("sch-day").value), hours: Number($("sch-hours").value) || 4 };
  $("sch-day").hidden = mode !== "weekly";
  $("sch-time-wrap").hidden = mode === "off" || mode === "hourly";
  $("sch-hours-wrap").hidden = mode !== "hourly";
  $("sch-note").textContent = mode === "off"
    ? ""
    : "Runs in the background while Tandem is open (a run missed while it was closed happens when you open it, if less than 12 hours late). Each run marks the rows that are new since the last one, and you get a notification when it finishes. Press Save to turn it on.";
}
for (const id of ["sch-mode", "sch-day", "sch-time", "sch-hours"]) $(id).addEventListener("input", renderSchedule);
function renderRuns(q) {
  const ul = $("seq-runs");
  ul.textContent = "";
  const runs = q?.runs || (q?.lastRun ? [q.lastRun] : []);
  $("seq-runs-wrap").hidden = !runs.length;
  for (const r of runs.slice(0, 8)) {
    const li = el("li");
    const b = el("button", "ghost", `${whenText(r.when)} · ${r.state}${r.scheduled ? " · scheduled" : ""}`);
    b.type = "button";
    b.title = "Open this run's results folder";
    b.onclick = () => api.send("ui:seqOpenFolder", r.dir);
    li.append(b);
    ul.append(li);
  }
}
$("seq-form").onsubmit = (e) => { e.preventDefault(); runSeq(false); };
$("seq-run-step").onclick = () => runSeq(true);
$("seq-close").onclick = closeSeq;
$("seq-delete").onclick = () => {
  if (!seqDraft.id || !confirm(`Delete the sequence "${seqDraft.name}"? Its saved results stay in Documents/Tandem Sequences.`)) return;
  api.send("ui:seqDelete", seqDraft.id);
  closeSeq();
};
$("seq-folder").onclick = () => api.send("ui:seqOpenFolder", null);
$("new-seq").onclick = () => openSeq(null);

// the live flow of a running (or finished) sequence, above the chat
const flowStateText = { running: "Running", paused: "Paused", review: "Waiting for you to check", done: "Finished", failed: "Failed", stopped: "Stopped" };
let seqShowLog = false; // while a sequence's flow is shown, the chat log shrinks to its latest line
function renderSeqLive(c) {
  const f = c.flow;
  $("seq-live").hidden = !f;
  $("chat").classList.toggle("seq-compact", Boolean(f) && !seqShowLog);
  $("seq-details").textContent = seqShowLog ? "Hide details" : "Show details";
  if (!f) return;
  $("seq-live-name").textContent = f.name;
  $("seq-live-state").textContent = (flowStateText[f.state] || f.state) + (f.item ? ` · item ${f.item}` : "");
  const ol = $("seq-live-steps");
  ol.textContent = "";
  for (const st of f.steps) {
    const done = f.done.includes(st.id) && !(st.id === f.current && f.state === "running");
    const cls = st.id === f.failed ? "failed" : done ? "done" : st.id === f.current ? "current" : f.skipped.includes(st.id) ? "skipped" : "";
    const li = el("li", `${cls} kind-${st.kind}`);
    li.append(el("span", "flow-kind", kindLabel[st.kind] || "Do"), el("span", "live-text", st.text));
    ol.append(li);
  }
  const live = c.running && ["running", "paused", "review"].includes(f.state);
  const waiting = f.state === "paused" || f.state === "review";
  $("seq-pause").hidden = !live || waiting;
  $("seq-step").hidden = !live || !waiting;
  $("seq-continue").hidden = !live || !waiting;
  $("seq-results").hidden = live;
  $("seq-results").onclick = () => api.send("ui:seqOpenFolder", f.runDir);
}
$("seq-pause").onclick = () => api.send("ui:seqControl", "pause");
$("seq-details").onclick = () => {
  seqShowLog = !seqShowLog;
  renderSeqLive(S.chat || {});
  $("chat-log").scrollTop = $("chat-log").scrollHeight;
};
$("seq-step").onclick = () => api.send("ui:seqControl", "step");
$("seq-continue").onclick = () => api.send("ui:seqControl", "continue");

$("new-tab").onclick = () => api.send("ui:newTab");
document.querySelectorAll("[data-nav]").forEach((b) => (b.onclick = () => api.send("ui:nav", b.dataset.nav)));
$("urlform").onsubmit = (e) => {
  e.preventDefault();
  urlEditing = false;
  api.send("ui:navigate", $("url").value);
  $("url").blur();
};
$("url").onfocus = () => { urlEditing = true; $("url").select(); };
$("url").onblur = () => { urlEditing = false; };
api.onFocusUrl(() => $("url").focus());

function openDialog() {
  const sel = $("space-profile");
  sel.textContent = "";
  for (const p of S.profiles) {
    const o = el("option", null, p.name + (p.isDefault ? " (default)" : ""));
    o.value = p.id;
    o.selected = p.isDefault;
    sel.append(o);
  }
  $("space-name").value = "";
  $("profile-name").value = "";
  $("profile-new").hidden = true;
  sel.disabled = false;
  $("dialog").hidden = false;
  api.send("ui:top", window.innerHeight); // keep the page view out of the way of the dialog
  $("space-name").focus();
}
function closeDialog() {
  $("dialog").hidden = true;
  renderBanner();
}
$("new-space").onclick = openDialog;
$("space-cancel").onclick = closeDialog;
$("new-profile").onclick = () => {
  $("profile-new").hidden = false;
  $("space-profile").disabled = true;
  $("profile-name").focus();
};
$("space-form").onsubmit = (e) => {
  e.preventDefault();
  const newProfile = !$("profile-new").hidden && $("profile-name").value.trim();
  api.send("ui:newSpace", { name: $("space-name").value.trim(), profileId: $("space-profile").value, newProfile: newProfile || null });
  closeDialog();
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("dialog").hidden) closeDialog();
  if (e.key === "Escape" && !$("storage-dialog").hidden) closeStorage();
  if (e.key === "Escape" && !$("signin-dialog").hidden) closeSignIn();
  if (e.key === "Escape" && !$("permissions-dialog").hidden) closePermissions();
  if (e.key === "Escape" && !$("password-dialog").hidden) closePasswords();
  if (e.key === "Escape" && !$("import-dialog").hidden) closeImport();
  if (e.key === "Escape" && !$("report-dialog").hidden) closeReport();
  if (e.ctrlKey && e.key.toLowerCase() === "t") api.send("ui:newTab");
  if (e.ctrlKey && e.key.toLowerCase() === "l") $("url").focus();
});
// While a dialog is open the page view stays out of its way; otherwise it sits under the top bar.
function sendTop() {
  const dialogOpen = ["dialog", "storage-dialog", "signin-dialog", "password-dialog", "import-dialog", "report-dialog", "seq-dialog"].some((id) => !$(id).hidden);
  api.send("ui:top", dialogOpen ? window.innerHeight : $("top").getBoundingClientRect().height);
}
window.addEventListener("resize", sendTop);

api.onState(render);
api.ready().then(render);
