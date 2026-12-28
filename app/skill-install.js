// On launch: put the tandem-browser command on PATH and the entry Skill where
// agents look for skills. Never overwrite a copy the user installed themselves.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MARK = ".tandem-installed";

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function installSkillAt(dir) {
  const src = path.join(root, "skill", "tandem-browser");
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, MARK))) return; // the user's own copy
  fs.rmSync(dir, { recursive: true, force: true });
  copyDir(src, dir);
  fs.writeFileSync(path.join(dir, MARK), "Installed by Tandem; replaced on each launch.\n");
}

function installCommand(packaged) {
  const bin = path.join(os.homedir(), ".local", "bin");
  const link = path.join(bin, "tandem-browser");
  fs.mkdirSync(bin, { recursive: true });
  // Keep a command the user put there themselves.
  try {
    const st = fs.lstatSync(link);
    const mine = st.isSymbolicLink()
      ? fs.readlinkSync(link).includes("tandem")
      : fs.readFileSync(link, "utf8").includes("Installed by Tandem");
    if (!mine) return;
  } catch {}
  fs.rmSync(link, { force: true });
  if (packaged) {
    // Run the CLI through the app itself, so no separate Node.js is needed.
    let script;
    if (process.env.APPIMAGE && process.env.APPIMAGE_EXTRACT_AND_RUN) {
      // No FUSE: use the extracted copy directly (quiet), else re-extract.
      script = `if [ -x "${process.execPath}" ]; then exec "${process.execPath}" --cli "$@"; fi\nAPPIMAGE_EXTRACT_AND_RUN=1 exec "${process.env.APPIMAGE}" --cli "$@" 2>/dev/null`;
    } else {
      script = `exec "${process.env.APPIMAGE || process.execPath}" --cli "$@"`;
    }
    fs.writeFileSync(link, `#!/bin/sh\n# Installed by Tandem\n${script}\n`, { mode: 0o755 });
  } else {
    fs.symlinkSync(path.join(root, "cli", "tandem-browser.mjs"), link);
  }
}

export function installSkill(packaged = false) {
  const home = os.homedir();
  installSkillAt(path.join(home, ".agents", "skills", "tandem-browser"));
  if (fs.existsSync(path.join(home, ".claude"))) installSkillAt(path.join(home, ".claude", "skills", "tandem-browser"));
  installCommand(packaged);
}
