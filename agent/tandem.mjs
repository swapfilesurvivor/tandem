// An agent's side of Tandem: runs its actions one by one and words what came of them.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { diff, find, next, parse, show } from "./page-view.mjs";
import { isProvider, isSecretLine } from "./sign-in-guard.mjs";

const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const CLI = process.env.TANDEM_BROWSER || path.join(here, "..", "cli", "tandem-browser.mjs");
const ACTIONS = pathToFileURL(path.join(here, "actions.mjs")).href;

// Runs a tandem-browser script. It reports with console.log("@@STATE " + JSON).
export function runScript(script, env = {}) {
  return new Promise((resolve) => {
    const isJs = CLI.endsWith(".mjs");
    const child = spawn(isJs ? process.execPath : CLI, isJs ? [CLI, "nodejs"] : ["nodejs"], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    child.on("close", (code) => {
      const line = stdout.split("\n").find((l) => l.startsWith("@@STATE "));
      if (line) {
        const r = JSON.parse(line.slice(8));
        return resolve(r.error ? { ...r, error: plainly(r.error) } : r);
      }
      const lines = (stderr || stdout).trim().split("\n");
      const msg = lines.find((l) => /^\s*(\w*Error|Uncaught|\[tandem-browser\])/.test(l)) || lines.find((l) => l.trim() && !/^\s+at |^file:\/\/|^\s*\^\s*$/.test(l));
      resolve({ ok: false, error: plainly((msg || `exit ${code}`).trim().slice(0, 600)), fatal: code === 3 });
    });
    child.stdin.end(script);
  });
}

// The library ends a script on this error, even a caught one, so it is worded here.
export const PERSON_HAS_CONTROL = "The person has control of this Space, so you cannot act in it or see its pages. Only they can give it back, by pressing Hand back.";
const plainly = (error) => (/Control of this task space is with the user/.test(error) ? PERSON_HAS_CONTROL : error);

const CHANGES = ["click", "fill", "press", "select", "upload", "scroll"]; // worth saying what they changed

// The work of one agent in one Space.
export class Session {
  // max: how much of a page to show at once, in characters. env: who it is, for the sidebar.
  constructor(space, { max = 12000, env = () => ({}) } = {}) {
    Object.assign(this, { base: space, space, max, env });
    this.tab = "p1";
    this.known = false; // it has worked in the Space, so a missing one was closed
    this.lines = []; // the page as the agent last knew it
    this.at = ""; // and where that was
    this.cursor = null;
    this.signingIn = ""; // the site it is signing in to, through Google and the like
  }

  // action: {do: "click", ref}, ... as in actions.mjs. Returns its result.
  async run(action, { fresh = false } = {}) {
    if (action.ref != null) action = { ...action, line: this.lines.find((l) => l.ref === Number(action.ref))?.text };
    const spec = { space: this.space, base: this.base, known: this.known, tab: this.tab, fresh, signingIn: this.signingIn, action };
    const r = await runScript(`const { act } = await import(${JSON.stringify(ACTIONS)});
console.log("@@STATE " + JSON.stringify(await act({ ego, useTaskSpace, createTaskSpace, listTaskSpaces }, ${JSON.stringify(spec)})));`, this.env());
    if (r.space) {
      this.space = r.space;
      this.known = true;
    }
    if (r.label) this.tab = r.label;
    if (r.page != null) {
      const lines = parse(r.page);
      const at = `${r.label} ${String(r.url).split("#")[0]}`;
      if (CHANGES.includes(action.do) && r.ok && at === this.at) r.changes = diff(this.lines, lines);
      Object.assign(this, { lines, at });
    }
    this.savedLogins = r.savedLogins; // who the person lets it sign in as on this page
    if (r.autoSignIn) this.signingIn = r.host;
    else if (r.host && !isProvider(r.host)) this.signingIn = "";
    return r;
  }

  ended() {
    Object.assign(this, { lines: [], at: "" });
    this.tab = "p1";
  }

  // The page for the agent: what happened, what changed, and the part that is on screen.
  report(r, { say = "", full = false, tools = {} } = {}) {
    if (r.fatal) return "Tandem is not running. Start it (tandem-browser open) and try again.";
    const parts = [];
    if (r.ok === false) parts.push(`FAILED: ${r.error}`);
    if (say) parts.push(say);
    if (r.url) parts.push(`Tab ${r.label}: ${r.title || "(no title)"} — ${r.url}`);
    if (r.tabs?.length > 1) parts.push(`Open tabs: ${r.tabs.join(", ")}`);
    const notes = this.notes(r, tools);
    if (notes) parts.push(notes);
    if (r.unread) parts.push(`(could not read the page: ${r.unread})`);
    if (r.page != null) parts.push(this.view({ full, ...tools }));
    return parts.join("\n\n");
  }

  notes(r, { signIn = "tandem_sign_in" } = {}) {
    const bits = [];
    if (r.newTab) bits.push(`This opened a new tab, ${r.newTab}, and you are in it now. You came from ${r.from}.`);
    if (r.closedTabs?.length) bits.push(`Tab ${r.closedTabs.join(", ")} closed.`);
    if (r.note) bits.push(r.note);
    if (r.autoSignIn) bits.push(`Auto sign-in is on for ${r.host}: if you need to sign in here, you may press its sign-in buttons. Never type a password or code.`);
    else if (this.signingIn && isProvider(r.host || "")) bits.push(`You are signing in to ${this.signingIn}: choose the account that is signed in already. If this asks for a password, a code, a CAPTCHA, or for more than name, email and picture, the person has to do it.`);
    if (r.savedLogins && this.lines.some((l) => isSecretLine(l.text) || /"(sign|log)\s?in"/i.test(l.text))) bits.push(`The person lets you sign in to ${r.host} as ${r.savedLogins.map((u) => u || "(no username)").join(" or ")}: ${signIn} on the page with the sign-in form fills in the saved password for you. You are not shown it.`);
    const c = r.changes;
    if (c) {
      if (c.replaced) bits.push("WHAT CHANGED: most of the page.");
      else if (!c.appeared.length && !c.changed.length && !c.gone) bits.push("WHAT CHANGED: nothing on the page.");
      else {
        bits.push(["WHAT CHANGED:",
          ...c.appeared.map((l) => `  new: ${l}`), ...(c.more ? [`  and ${c.more} more new lines`] : []),
          ...c.changed.map((l) => `  now: ${l}`), ...(c.gone ? [`  gone: ${c.gone} element${c.gone > 1 ? "s" : ""}`] : [])].join("\n"));
      }
    }
    return bits.join("\n");
  }

  view({ full = false, more = "tandem_more", search = "tandem_find" } = {}) {
    const v = show(this.lines, { max: full ? 20000 : this.max, whole: Math.min(8000, this.max), full });
    this.cursor = v.cursor;
    if (!v.hidden) return `THE WHOLE PAGE:\n${v.text}`;
    return `${v.onScreen ? "ON SCREEN AND JUST BELOW" : "THE PAGE, FROM THE TOP"} (${v.hidden} more lines are not shown: ${more} gives the next part, ${search} searches all of it):\n${v.text}`;
  }

  // The next part of the page, read afresh.
  async more() {
    const cursor = this.cursor;
    const r = await this.run({ do: "look" });
    if (r.ok === false || r.fatal) return this.report(r);
    const n = next(this.lines, cursor, { max: this.max });
    this.cursor = n.cursor;
    return `Tab ${r.label}: ${r.title || "(no title)"} — ${r.url}\n\n${n.text ? `NEXT PART (${n.left ? `${n.left} more lines after it` : "the end of the page"}):\n${n.text}` : "That was the end of the page."}`;
  }

  async find(text) {
    const r = await this.run({ do: "look" });
    if (r.ok === false || r.fatal) return this.report(r);
    const { found, total } = find(this.lines, text);
    const head = `Tab ${r.label}: ${r.title || "(no title)"} — ${r.url}\n\n`;
    if (!total) return `${head}Nothing on this page has "${text}". Try fewer or other words.`;
    return `${head}FOUND "${text}" ${total} time${total > 1 ? "s" : ""}${total > found.length ? ` (the first ${found.length})` : ""}:\n${found.join("\n")}`;
  }
}
