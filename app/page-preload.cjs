// Electron pages have no prompt(). Ask Tandem and wait for the answer, as a browser does.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.executeInMainWorld({
  func: (ask) => { window.prompt = function prompt(message = "", value = "") { return ask(String(message), String(value)); }; },
  args: [(message, value) => ipcRenderer.sendSync("page:prompt", message, value)],
});

// ---- Saved passwords (see passwords.js) ----
// The page can't reach any of this: it runs in a world of its own.
const NOT_LOGIN = /one-time-code|\bcc-/;
const CODE = /cvv|cvc|otp|\bpin\b|security.?code/i;
const NAME = /user|e-?mail|login|account/i;
const isPassword = (e) => e?.tagName === "INPUT" && e.type === "password" && !NOT_LOGIN.test(e.autocomplete) && !CODE.test(`${e.name} ${e.id}`);
const isName = (e) => e?.tagName === "INPUT" && /^(text|email|tel)$/.test(e.type) && !NOT_LOGIN.test(e.autocomplete);
const soundsLikeName = (e) => e.type === "email" || /username|email/.test(e.autocomplete) || NAME.test(`${e.name} ${e.id}`);
const visible = (e) => e.isConnected && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
const inputs = (root = document, out = []) => {
  for (const e of root.querySelectorAll("*")) {
    if (e.tagName === "INPUT") out.push(e);
    if (e.shadowRoot) inputs(e.shadowRoot, out);
  }
  return out;
};
const typed = new Set(); // password fields that got text on this page
const filled = new Set(); // the ones we filled in
let lastName = "";
let watch = null;

// The username that goes with a password field: the closest one before it.
function nameFor(field) {
  const all = inputs();
  const before = all.slice(0, all.indexOf(field)).filter((e) => isName(e) && e.value && (!field.form || e.form === field.form));
  return (before.findLast(soundsLikeName) || before.at(-1))?.value || lastName;
}

// The person may have just sent the form. Tandem asks about saving once the page moves on.
function maybeSent() {
  for (const e of typed) if (!e.isConnected) typed.delete(e);
  const field = [...typed].findLast((e) => e.value); // with "new password" and "repeat", the last one
  if (!field) return;
  const login = { user: nameFor(field), password: field.value };
  ipcRenderer.send("page:login", login);
  clearInterval(watch);
  let left = 20;
  watch = setInterval(() => { // pages that sign in without loading another page
    if (!visible(field)) ipcRenderer.send("page:login", { ...login, done: true });
    if (!visible(field) || --left <= 0) clearInterval(watch);
  }, 500);
}

const target = (e) => e.composedPath()[0];
addEventListener("input", (e) => { if (isPassword(target(e))) typed.add(target(e)); }, true);
addEventListener("change", (e) => {
  const f = target(e);
  if (!isName(f) || !f.value || !soundsLikeName(f)) return;
  lastName = f.value;
  ipcRenderer.send("page:login-name", { user: f.value }); // the password may be asked on the next page
}, true);
addEventListener("submit", maybeSent, true);
addEventListener("click", (e) => { if (typed.size && e.isTrusted && !typed.has(target(e))) maybeSent(); }, true);
addEventListener("keydown", (e) => { if (e.key === "Enter" && e.isTrusted && typed.size) maybeSent(); }, true);

// Type into a field the way a person's typing arrives, so pages built with React and the like notice.
function put(field, value) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(field, value);
  for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
}
function clearFilled() {
  for (const e of filled) put(e, "");
  filled.clear();
}
// The button that sends a sign-in form, but never "Sign in with ...".
const TEXT = /^\s*(sign|log)\s?-?in\b(?!\s+with)|^\s*(continue|next|submit)\s*$/i;
const says = (b) => b.innerText || b.value || b.getAttribute("aria-label") || "";
function press(field) {
  const scope = field.form || field.getRootNode();
  const all = [...scope.querySelectorAll("button, input[type=submit], [role=button]")].filter((b) => visible(b) && !b.disabled);
  const b = all.find((x) => TEXT.test(says(x))) || (field.form && all.find((x) => x.type === "submit" && !/\bwith\b/i.test(says(x))));
  if (b) b.click();
  else field.form?.requestSubmit();
}
// ask.press: sign in for an agent, so also send the form, and do not leave the password behind.
ipcRenderer.on("page:fill", async (_e, ask) => {
  const answer = (step) => ipcRenderer.send("page:filled", { step });
  const all = inputs().filter(visible);
  const pass = all.find((e) => isPassword(e) && !/new-password/.test(e.autocomplete));
  const names = (pass ? all.slice(0, all.indexOf(pass)) : all).filter((e) => isName(e) && !e.readOnly && !e.disabled && (!pass?.form || e.form === pass.form));
  const name = names.findLast(soundsLikeName) || (pass ? names.at(-1) : null);
  if (!pass && (!name || (ask.press && !ask.nameToo))) return answer("none");
  const login = await ipcRenderer.invoke("page:fill", { password: Boolean(pass) });
  if (!login) return answer("none");
  if (name && login.user) put(name, login.user);
  if (pass && login.password) {
    filled.add(pass);
    put(pass, login.password);
    if (!ask.press) pass.focus();
  }
  answer(pass ? "password" : "name");
  if (!ask.press) return;
  await new Promise((r) => setTimeout(r, 200)); // buttons that wake up once the fields have text
  press(pass || name);
  if (!pass) return;
  let left = 20;
  const timer = setInterval(() => {
    const still = visible(pass);
    if (still && --left > 0) return;
    clearInterval(timer);
    clearFilled();
    ipcRenderer.send("page:cleared", { still });
  }, 250);
});
ipcRenderer.on("page:clear", () => { clearFilled(); ipcRenderer.send("page:cleared"); });
addEventListener("pagehide", clearFilled); // Back must not bring a filled-in password back
