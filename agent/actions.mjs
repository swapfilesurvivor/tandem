// One action of an agent in its Agent Space, from finding the tab to reading the page after it.
// The MCP server and the Qwen agent both act through here, so a rule or a fix holds for both.
// This runs inside a tandem-browser script; agent/tandem.mjs starts it.
import { OFF, parse } from "./page-view.mjs";
import { SIGN_IN_BUTTON, NO_SECRETS, describeElement, hostOf, isAccountPage, isLocal, isSecretLine, isSignInLine, noSignIn } from "./sign-in-guard.mjs";

const why = (e) => String(e?.message || e).split("\n").slice(0, 3).join(" ");
const address = (u) => {
  u = String(u || "").trim();
  return /^[a-z]+:/i.test(u) ? u : "https://" + u;
};

const LOADING = /^\s*(text|status|progressbar|image|alert) "loading\W*"/i; // a part of the page that is not there yet

class Refused extends Error {}

// spec: {space, known, tab, fresh, signingIn, action}
//   known  this client used the Space before, so if it is gone somebody closed it
//   fresh  the action opens a page: a Space that ended is replaced by a new one
//   signingIn  the site with Auto sign-in that sent the agent to Google and the like
//   action.line  what the agent last read about the element it means
export async function act({ ego, useTaskSpace, createTaskSpace, listTaskSpaces }, spec) {
  const { space, base = space, known, tab, fresh, signingIn, action } = spec;
  let name = space;
  const all = await listTaskSpaces();
  const found = all.find((s) => s.name === name);
  if (!fresh && !found && known) return { ok: false, error: "This Space is gone: the person closed it, or Tandem was restarted. If they still want this, open the page again to start a fresh one." };
  if (!fresh && found?.ownership === "user") return { ok: false, error: "This Space is finished and its pages belong to the person now. Open a page to start a fresh one." };
  let task;
  if (found && found.ownership !== "user") task = await useTaskSpace(name);
  else {
    for (let n = 2; all.some((s) => s.name === name); n++) name = `${base}-${n}`;
    task = await createTaskSpace(name);
  }

  // Snapshots of the whole page, with the lines outside the window marked.
  const plain = ego.snapshot;
  ego.snapshot = (o) => plain({ ...o, markOffScreen: true, nearest: true });

  const out = { ok: true, space: name };
  const labelled = async () => { try { return (await task.tabs()).filter((t) => t.label); } catch { return []; } };
  let tabs = await labelled();
  let page;
  if (tabs.some((t) => t.label === tab)) page = task.page(tab);
  else {
    page = tabs.length ? task.page(tabs[0].label) : await task.newPage();
    if (tab && known) out.note = `Tab ${tab} was closed (a sign-in popup closes itself when done); you are in ${page.label} now.`;
  }
  const read = async (p) => parse(await p.snapshot({ scope: "full_page" }));
  const from = page.label;
  const wasAt = await page.url().catch(() => "");

  try {
    if (action.ref != null && !action.line) action.line = (await read(page)).find((l) => l.ref === Number(action.ref))?.text;
    page = (await perform({ ego, task, page, action, host: hostOf(wasAt), signingIn, out })) || page;
  } catch (e) {
    out.ok = false;
    out.error = why(e);
    out.refused = e instanceof Refused;
  }

  // Follow a tab the action opened: a sign-in page, a popup, a link that opens a new tab.
  const after = await labelled();
  if (["click", "press"].includes(action.do)) {
    const opened = after.filter((t) => !tabs.some((o) => o.label === t.label));
    if (opened.length) {
      page = task.page(opened.at(-1).label);
      out.newTab = page.label;
      out.from = from;
    }
  }
  out.closedTabs = tabs.filter((o) => !after.some((t) => t.label === o.label)).map((t) => t.label);
  if (out.closedTabs.includes(page.label) && after.length) page = task.page(after[0].label);

  try { await page.waitForLoadState("domcontentloaded", { timeout: 8000 }); } catch {}
  out.label = page.label;
  try {
    let lines = [];
    if (action.do !== "read" && action.do !== "screenshot") {
      const isNew = ["goto", "new_tab"].includes(action.do) || out.newTab || (await page.url()) !== wasAt;
      if (isNew) await drawn(page);
      lines = await read(page);
      // Pages built by JavaScript report "loaded" before their content exists.
      const url = await page.url();
      for (let i = 0, last = -1; i < 12 && /^https?:/.test(url); i++) {
        const refs = lines.filter((l) => l.ref).length;
        const loading = isNew && i < 8 && lines.some((l) => LOADING.test(l.text));
        if (!loading && (refs >= 3 || lines.length > 6 || (refs && lines.length === last))) break;
        last = lines.length;
        await page.waitForTimeout(500);
        lines = await read(page);
      }
      out.page = lines.map((l) => (l.off ? OFF : "") + l.text).join("\n");
    }
    out.url = await page.url();
    out.title = await page.title();
    // A picture when the text is not enough: a new tab, or a page with little text.
    if (action.shot && (action.shotAlways || out.newTab || (out.page != null && out.page.length < 400))) {
      try { await page.screenshot({ path: action.shot }); out.autoShot = true; } catch {}
    }
  } catch (e) {
    out.unread = why(e);
  }
  out.tabs = (await labelled()).map((t) => `${t.label} "${(t.title || "").slice(0, 60)}"`);
  const here = hostOf(out.url);
  out.host = here;
  out.autoSignIn = !!here && (await maySignIn(ego, here));
  const logins = await ego.__call("savedLogins", [out.url]);
  if (Array.isArray(logins) && logins.length) out.savedLogins = logins;
  return out;
}

// Wait until a new page stops growing, at most about 3 s.
async function drawn(page) {
  for (let i = 0, last = -1; i < 10; i++) {
    const size = await page.evaluate(() => document.querySelectorAll("*").length).catch(() => last);
    if (size === last) return;
    last = size;
    await page.waitForTimeout(300);
  }
}

const maySignIn = async (ego, host) => (await ego.__call("maySignIn", [host])) === true;

// What to try for a click or a fill, in order: the number, then the element's stable
// locator (an element that was redrawn has a new number), then its visible text.
function targets(action, line) {
  if (action.selector) return ["css=" + String(action.selector).replace(/:contains\((['"]?)(.*?)\1\)/g, ':has-text("$2")')];
  if (action.text != null && action.ref == null) {
    const t = String(action.text).replace(/"/g, "");
    return [`text="${t}"`, `text=${t}`, `text=${t} >> nth=0`];
  }
  const loc = /\bloc=(.*)\]\s*$/.exec(line)?.[1];
  const name = /"((?:[^"\\]|\\.){2,80})"/.exec(line)?.[1];
  return ["@" + Number(action.ref), ...(loc ? ["loc=" + loc] : []), ...(name && action.do === "click" ? [`text="${name}"`] : [])];
}

async function tryEach(list, call) {
  let last = null;
  for (const t of list) {
    try { return await call(t); }
    catch (e) {
      if (e instanceof Refused) throw e;
      last = last || e; // the first error is about the element that was asked for
      if (!/ref|snapshot|match|element|selector|found|visible|strict|resolve/i.test(String(e?.message))) throw e;
    }
  }
  throw last;
}

// The sign-in rules, checked on the very element that an action is about to use. `target`
// is one of targets(), or null for the focused element, which is where a key press goes.
// An element that cannot be looked at is not used: what goes wrong here ends the action.
async function guard({ ego, page, action, line, host, signingIn }, target) {
  if (isLocal(host)) return;
  const key = String(action.key || "Enter");
  const typing = action.do === "fill" || (action.do === "press" && key.length === 1 && key !== " ");
  const pressing = action.do === "click" || action.do === "upload" || (action.do === "press" && /^(Enter|Space| )$/.test(key));
  if (!typing && !pressing) return;
  const lines = action.ref != null ? [line] : [];
  let el = { label: "", secret: false };
  if (action.ref == null && target) lines.push(...parse(await page.snapshot({ scope: "subtree", root: target })).map((l) => l.text));
  if (action.selector || !target) el = await page.evaluate(describeElement, action.selector ? String(action.selector) : null);
  if (typing && el.frame) lines.push(...parse(await page.snapshot({ scope: "full_page" })).map((l) => l.text)); // the key goes into another site's frame
  if (typing && (el.secret || lines.some(isSecretLine))) throw new Refused(NO_SECRETS);
  const signsIn = SIGN_IN_BUTTON.test(el.label) || lines.some(isSignInLine) || (isAccountPage(host) && !signingIn);
  if (pressing && signsIn && !(await maySignIn(ego, host))) throw new Refused(noSignIn(host));
}

async function perform({ ego, task, page, action, host, signingIn, out }) {
  const line = action.line || "";
  const allowed = (target) => guard({ ego, page, action, line, host, signingIn }, target);
  const each = (call, list = targets(action, line)) => tryEach(list, async (t) => {
    await allowed(t);
    return call(t);
  });
  switch (action.do) {
    case "look": return;
    case "goto": return void (await page.goto(address(action.url), { timeout: 30000 }));
    case "new_tab": {
      const p = await task.newPage();
      if (action.url) await p.goto(address(action.url), { timeout: 30000 });
      return p;
    }
    case "switch_tab": {
      const p = task.page(String(action.label));
      await p.url();
      return p;
    }
    case "click":
      await each((t) => page.click(t));
      return void (await page.waitForTimeout(700));
    case "fill":
      await each((t) => page.fill(t, String(action.value ?? "")));
      if (!action.enter) return;
      await page.keyboard.press("Enter");
      return void (await page.waitForTimeout(1500));
    case "select": {
      const option = String(action.option);
      await each(async (t) => {
        try { await page.selectOption(t, { label: option }); }
        catch { await page.selectOption(t, option); }
      });
      return void (await page.waitForTimeout(500));
    }
    case "upload": {
      await each(async (t) => {
        try { await page.setInputFiles(t, [action.path]); }
        catch {
          const chooser = page.waitForFileChooser({ timeout: 8000 });
          chooser.catch(() => {});
          await page.click(t);
          await (await chooser).setFiles(action.path);
        }
      }, action.ref == null && !action.selector ? ["css=input[type=file]"] : undefined);
      return void (await page.waitForTimeout(1500));
    }
    case "press":
      await allowed(null);
      await page.keyboard.press(String(action.key || "Enter"));
      return void (await page.waitForTimeout(800));
    case "sign_in": {
      await page.snapshot({ scope: "full_page" }); // makes this the tab that Tandem signs in on
      const r = await ego.__call("signIn", [action.user || ""]);
      if (r?.refused) throw new Refused(r.refused);
      if (r?.error) throw new Error(r.error);
      out.note = r.still
        ? `Tandem sent the saved password for ${r.user || "this site"}, but the page still asks for one. It may be wrong. Do not try again: ask the person.`
        : `Tandem filled in the saved password for ${r.user || "this site"} and sent it. Check on the page that you are signed in; a code or a CAPTCHA is the person's step.`;
      return void (await page.waitForTimeout(700));
    }
    case "scroll":
      await page.evaluate((d) => scrollBy(0, (d === "up" ? -1 : 1) * innerHeight * 0.8), action.direction || "down");
      return void (await page.waitForTimeout(400));
    case "back":
      await page.evaluate(() => history.back());
      return void (await page.waitForTimeout(1200));
    case "read":
      out.read = await page.evaluate(({ html, selector, max }) => {
        const el = selector ? document.querySelector(selector) : document.body;
        if (!el) return `(no element matches ${selector})`;
        return (html ? el.outerHTML.replace(/<(script|style|svg)[\s\S]*?<\/\1>/gi, "") : el.innerText.replace(/\n{3,}/g, "\n\n")).slice(0, max);
      }, { html: action.what === "html", selector: action.selector || "", max: action.max || 40000 });
      return;
    case "screenshot":
      return void (await page.screenshot({ path: action.path }));
    default:
      throw new Error(`Unknown action ${action.do}`);
  }
}
