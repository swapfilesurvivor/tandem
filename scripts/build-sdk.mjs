// Bundle ego-lite's open-source agent harness (MIT, CitroLabs) into sdk/ and
// render its usage guide for the tandem-browser command.
//   node scripts/build-sdk.mjs [path to ego-lite checkout]
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ego = path.resolve(process.argv[2] || path.join(root, "..", "_ref", "ego-lite"));
const pkg = path.join(ego, "package", "ego-browser");
const out = path.join(pkg, "dist", "out");

if (!fs.existsSync(path.join(out, "index.js"))) {
  execSync("npm ci && npm run build", { cwd: pkg, stdio: "inherit" });
}

const sdk = path.join(root, "sdk");
fs.rmSync(sdk, { recursive: true, force: true });
fs.mkdirSync(sdk, { recursive: true });
// Patch 1: the Page ledger is keyed by the parent process, which inside ego
// is the browser. tandem-browser runs from a shell, so it passes the browser's
// pid in TANDEM_BROWSER_PID instead.
let bundle = fs.readFileSync(path.join(out, "index.js"), "utf8");
const before = /function runtimeInstanceId\(parentPid = process\.ppid\)/;
if (!before.test(bundle)) throw new Error("build-sdk: runtimeInstanceId signature changed; update the patch");
bundle = bundle.replace(before, "function runtimeInstanceId(parentPid = Number(process.env.TANDEM_BROWSER_PID) || process.ppid)");
// Patch 2: paste works on Linux, through a paste event instead of the system clipboard.
const paste = `return this.#runObserved((sessionId) => this.#services.withTemporaryClipboardText(content, () => this.pressInSession(sessionId, "ControlOrMeta+V")));`;
if (!bundle.includes(paste)) throw new Error("build-sdk: keyboard.paste changed; update the patch");
bundle = bundle.replace(paste, () => fs.readFileSync(path.join(root, "scripts", "paste-call.txt"), "utf8").trim());
bundle = bundle.replace("class ClipboardRestoreError", (m) => fs.readFileSync(path.join(root, "scripts", "paste.txt"), "utf8") + m);
// Patch 3: a frozen or replaced frame from another site (an ad, mostly) is skipped after 2 s,
// and not asked again for 10 s.
// It used to fail every snapshot and click on the page around it, after 15 s each.
const readFrames = `const readTree = async (session) => {
            const response = await this.#services.cdp("Page.getFrameTree", {}, session);`;
const eachFrame = `            .map(readTree));
        for (const frame of frames)
            visit(frame);`;
if (!bundle.includes(readFrames) || !bundle.includes(eachFrame)) throw new Error("build-sdk: #pageDocuments changed; update the patch");
bundle = bundle
  .replace(readFrames, () => readFrames.replace("(session) =>", "(session, limit) =>").replace("{}, session)", "{}, session, limit)"))
  .replace(eachFrame, () => eachFrame.replace(".map(readTree)", ".filter((session) => !(this.quietFrames?.get(session) > Date.now()))\n            .map((session) => readTree(session, 2000).catch(() => { (this.quietFrames ||= new Map()).set(session, Date.now() + 10000); return null; }))").replace("visit(frame)", "if (frame)\n                visit(frame)"));
// Patch 4: in Tandem only the person's Hand back returns control, and a claim asks them.
const swap = (text, pairs, where) => pairs.reduce((t, [from, to]) => {
  if (!t.includes(from)) throw new Error(`build-sdk: ${where} changed; update the patch: ${from}`);
  return t.replaceAll(from, () => to);
}, text);
bundle = swap(bundle, [
  ["Wait until the user explicitly asks you to continue, then take control back and resume:", "Only the user can return control, by pressing Hand back in Tandem. Wait for that, then resume:"],
  ["You now control this task space. Reply 'continue' when ready and I will resume.", "You now control this Space. Press Hand back in Tandem when you are done, then tell me to continue."],
  ["Wait until the user explicitly asks you to continue in this space, then claim it and resume:", "Wait until the user explicitly asks you to continue in this space, then claim it (Tandem asks them to allow it) and resume:"],
  ["Resume only after the user confirms, using takeOverTaskSpace(name).", "Resume only after the user has answered it, using takeOverTaskSpace(name)."],
], "the control guidance");
fs.writeFileSync(path.join(sdk, "index.js"), bundle);
fs.copyFileSync(path.join(ego, "LICENSE"), path.join(sdk, "LICENSE-ego-browser"));

const egoVersion = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8")).version;
let commit = "unknown";
try {
  commit = execSync("git rev-parse --short HEAD", { cwd: ego }).toString().trim();
} catch {}
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;

let guide = fs.readFileSync(path.join(out, "ego-browser", "SKILL.md"), "utf8");
guide = guide
  .replace(/\[ego-browser:skill\] ego-browser usage guide v[\d.]+/, `[tandem-browser:skill] tandem-browser usage guide v${version}`)
  .replace(/\[ego-browser:skill\] end of guide v[\d.]+/, `[tandem-browser:skill] end of guide v${version}`)
  .replace(/^# ego-browser usage guide/m, "# tandem-browser usage guide")
  .replace(/ego-browser Skill/g, "tandem-browser Skill")
  .replace(/`ego-browser ([a-z]+)/g, "`tandem-browser $1")
  .replace(/ego-browser nodejs/g, "tandem-browser nodejs")
  .replace(/use ego-browser/g, "use tandem-browser")
  .replace(/ego lite/g, "Tandem");
guide = guide.replace(
  /(\n# tandem-browser usage guide\n)/,
  `$1\n> Tandem runs ego-lite's open-source agent harness (ego-browser ${egoVersion}, commit ${commit}, MIT, CitroLabs) against its own Linux browser.\n`,
);
guide = swap(guide, [
  ["      ? await takeOverTaskSpace(NAME) // the user has control", "      ? await takeOverTaskSpace(NAME) // works once the user has pressed Hand back"],
  ["After the user confirms it is done, resume the same space:", "Only the user can return control, by pressing **Hand back** in Tandem; until then every call fails and you see nothing of the pages. After they pressed it, resume the same space:"],
  ["Claim it only when the user explicitly asks. Find it with", "Claim it only when the user explicitly asks. Tandem then asks them to allow it, every time, and waits up to 2 minutes for the answer. Find it with"],
], "the guide");
fs.mkdirSync(path.join(sdk, "guide"), { recursive: true });
fs.writeFileSync(path.join(sdk, "guide", "SKILL.md"), guide);
fs.writeFileSync(
  path.join(sdk, "SOURCE.json"),
  JSON.stringify({ name: "ego-browser", version: egoVersion, commit, license: "MIT", copyright: "Copyright (c) 2026 CitroLabs" }, null, 2) + "\n",
);
console.log(`sdk: ego-browser ${egoVersion} (${commit}) -> ${sdk}`);
