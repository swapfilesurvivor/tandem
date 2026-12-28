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
      meta.append(el("span", "name", s.name));
      let sub = `${s.tabs.length} tab${s.tabs.length === 1 ? "" : "s"}`;
      if (own === "agent") sub = s.permission ? "Needs you" : s.control === "user" ? "Paused, you have control" : s.agentState || "Agent working";
      meta.append(el("span", "sub", sub));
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
  $("banner-allow").hidden = $("banner-deny").hidden = $("banner-always").hidden = true;
  action.hidden = false;
  if (!s || (s.ownership !== "agent" && !s.permission)) {
    b.hidden = true;
  } else if (s.permission) {
    b.hidden = false;
    b.className = "user";
    $("banner-text").textContent = `${REASONS[s.permission.permission] || REASONS.permission_prompt} (${host(s.permission.origin)})` + (s.ownership === "agent" ? ". The agent waits for your answer." : "");
    $("banner-allow").hidden = $("banner-deny").hidden = false;
    $("banner-always").hidden = s.permission.permission !== "storage_access";
    action.hidden = true;
  } else if (s.control === "agent") {
    b.hidden = false;
    b.className = "";
    $("banner-text").textContent = `Agent is working here${s.agentState ? ": " + s.agentState : ""}`;
    action.textContent = "Take over";
    action.onclick = () => api.send("ui:takeOver", s.id);
  } else {
    b.hidden = false;
    b.className = "user";
    $("banner-text").textContent = "You have control. The agent is paused in this Space.";
    action.textContent = "Hand back to agent";
    action.onclick = () => api.send("ui:handBack", s.id);
  }
  requestAnimationFrame(sendTop);
}

let chatCount = -1;
function renderChat() {
  const c = S.chat || { messages: [], running: false };
  $("chat-target").textContent = c.target ? "· " + c.target : "· new task";
  // A new task uses the picked agent; an existing chat keeps the agent it started with.
  const agent = c.agent || pickedAgent();
  const label = agent === "claude" ? "Claude" : "Qwen";
  for (const b of document.querySelectorAll("#agent-pick button")) {
    b.setAttribute("aria-checked", String(b.dataset.agent === agent));
    b.disabled = Boolean(c.target) && b.dataset.agent !== agent;
  }
  $("agent-pick").title = c.target ? `This chat uses ${label}. Start a new task from Home to switch.` : "Which agent does the next task";
  $("chat-input").placeholder = c.target ? `Follow up with ${label}…` : `Ask ${label} to do something on the web…`;
  $("chat-send").disabled = c.running;
  $("chat-stop").hidden = !c.running;
  $("agent-pick").hidden = c.running;
  $("chat-status").textContent = c.running ? `${label} is working…` : "";
  const key = (c.target || "") + ":" + c.messages.length;
  if (key === chatCount) return;
  chatCount = key;
  const log = $("chat-log");
  log.textContent = "";
  if (!c.messages.length) {
    log.append(el("p", "hint", c.target
      ? "This agent's chat starts here."
      : "Type a task. Qwen (on this computer) opens its own Agent Space, works there, and answers here. You can watch it and take over any time."));
  }
  for (const m of c.messages) {
    const icon = { action: "→ ", note: "📝 ", ask: "✋ ", done: "", error: "", thought: "", plan: "🗺 Plan\n", search: "🔎 " }[m.type] ?? "";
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
}

function renderStorage() {
  const list = $("storage-list");
  list.textContent = "";
  const sites = S.storageAllow || [];
  if (!sites.length) list.append(el("li", "empty", "No sites yet."));
  for (const site of sites) {
    const li = el("li");
    li.append(el("span", "", site));
    const rm = el("button", "ghost", "Remove");
    rm.type = "button";
    rm.onclick = () => api.send("ui:storageRemove", site);
    li.append(rm);
    list.append(li);
  }
}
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

$("banner-always").onclick = () => api.send("ui:permission", { id: S.activeSpaceId, allow: true, always: true });
$("banner-allow").onclick = () => api.send("ui:permission", { id: S.activeSpaceId, allow: true });
$("banner-deny").onclick = () => api.send("ui:permission", { id: S.activeSpaceId, allow: false });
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
  if (e.key === "Escape" && !$("import-dialog").hidden) closeImport();
  if (e.ctrlKey && e.key.toLowerCase() === "t") api.send("ui:newTab");
  if (e.ctrlKey && e.key.toLowerCase() === "l") $("url").focus();
});
// While a dialog is open the page view stays out of its way; otherwise it sits under the top bar.
function sendTop() {
  const dialogOpen = ["dialog", "storage-dialog", "import-dialog"].some((id) => !$(id).hidden);
  api.send("ui:top", dialogOpen ? window.innerHeight : $("top").getBoundingClientRect().height);
}
window.addEventListener("resize", sendTop);

api.onState(render);
api.ready().then(render);
