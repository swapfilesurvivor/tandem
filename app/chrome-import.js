// Copy logins (cookies) for chosen sites from Chrome, Chromium, Brave or Edge on
// this computer into a Tandem profile. Some sites, Google above all, refuse to
// sign in inside Electron browsers; copying the login from a browser where you
// are already signed in avoids their sign-in page altogether.
//
// Linux Chromium browsers keep cookies in an SQLite file. Values are encrypted
// with AES-128-CBC; the key comes from a password in the system keyring ("v11")
// or, without a keyring, the fixed password "peanuts" ("v10").
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const BROWSERS = [
  { id: "chrome", name: "Chrome", dir: "google-chrome", keyring: "chrome" },
  { id: "chromium", name: "Chromium", dir: "chromium", keyring: "chromium" },
  { id: "brave", name: "Brave", dir: "BraveSoftware/Brave-Browser", keyring: "brave" },
  { id: "edge", name: "Edge", dir: "microsoft-edge", keyring: "chromium" },
];

const config = () => process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");

function cookieFile(profileDir) {
  for (const f of [path.join(profileDir, "Network", "Cookies"), path.join(profileDir, "Cookies")]) if (fs.existsSync(f)) return f;
  return null;
}

// [{ id: "chrome:Default", label: "Chrome — Default (Work)" }]
export function listBrowserProfiles() {
  const out = [];
  for (const b of BROWSERS) {
    const root = path.join(config(), b.dir);
    let cache = {};
    try {
      cache = JSON.parse(fs.readFileSync(path.join(root, "Local State"), "utf8")).profile?.info_cache || {};
    } catch {
      continue;
    }
    for (const [dir, info] of Object.entries(cache)) {
      if (!cookieFile(path.join(root, dir))) continue;
      out.push({ id: `${b.id}:${dir}`, label: `${b.name} — ${info.name || dir}${info.name && info.name !== dir ? ` (${dir})` : ""}` });
    }
  }
  return out;
}

export function isBrowserRunning(browserId) {
  const names = { chrome: "chrome", chromium: "chromium", brave: "brave", edge: "msedge" };
  try {
    execFileSync("pgrep", ["-x", names[browserId] || browserId], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// The browser's keyring password, through libsecret (secret-tool, or Python's gi).
function keyringPassword(app) {
  const schemas = ["chrome_libsecret_os_crypt_password_v2", "chrome_libsecret_os_crypt_password_v1"];
  for (const schema of schemas) {
    try {
      const pw = execFileSync("secret-tool", ["lookup", "xdg:schema", schema, "application", app], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (pw) return pw;
    } catch {}
  }
  const py = `
import sys, gi
gi.require_version("Secret", "1")
from gi.repository import Secret
for name in ${JSON.stringify(schemas)}:
    s = Secret.Schema.new(name, Secret.SchemaFlags.DONT_MATCH_NAME, {"application": Secret.SchemaAttributeType.STRING})
    pw = Secret.password_lookup_sync(s, {"application": sys.argv[1]}, None)
    if pw:
        sys.stdout.write(pw)
        break
`;
  try {
    return execFileSync("python3", ["-c", py, app], { encoding: "utf8", timeout: 30000, stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

const deriveKey = (password) => crypto.pbkdf2Sync(password, "saltysalt", 1, 16, "sha1");

function decryptor(browser) {
  const v10 = deriveKey("peanuts");
  let v11;
  return (buf, stripHash) => {
    if (!buf?.length) return null;
    const tag = buf.subarray(0, 3).toString("latin1");
    let key;
    if (tag === "v10") key = v10;
    else if (tag === "v11") {
      if (v11 === undefined) {
        const pw = keyringPassword(browser.keyring);
        v11 = pw ? deriveKey(pw) : null;
      }
      key = v11;
      if (!key) throw new Error(`Could not read ${browser.name}'s key from the keyring. Unlock your keyring and try again.`);
    } else return null;
    const d = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
    let plain = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
    if (stripHash) plain = plain.subarray(32); // newer DBs prefix SHA-256 of the host
    return plain.toString("utf8");
  };
}

const matches = (host, sites) => {
  const h = host.replace(/^\./, "").toLowerCase();
  return sites.some((s) => h === s || h.endsWith("." + s));
};

// Read the cookies for `sites` (e.g. ["google.com", "youtube.com"]).
export async function readBrowserCookies(profileId, sites) {
  const [bid, ...rest] = profileId.split(":");
  const dir = rest.join(":");
  const browser = BROWSERS.find((b) => b.id === bid);
  if (!browser) throw new Error(`Unknown browser ${bid}`);
  const file = cookieFile(path.join(config(), browser.dir, dir));
  if (!file) throw new Error(`No cookie file for ${profileId}`);
  sites = sites.map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "")).filter(Boolean);
  if (!sites.length) throw new Error("Name at least one site, like google.com");

  // The browser may hold the file open: read a private copy.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-import-"));
  try {
    fs.chmodSync(tmp, 0o700);
    const copy = path.join(tmp, "Cookies");
    fs.copyFileSync(file, copy);
    for (const ext of ["-journal", "-wal"]) if (fs.existsSync(file + ext)) fs.copyFileSync(file + ext, copy + ext);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(copy, { readOnly: true });
    try {
      const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'version'").get()?.value || 0);
      const cols = new Set(db.prepare("PRAGMA table_info(cookies)").all().map((c) => c.name));
      const persistent = cols.has("is_persistent") ? "is_persistent" : "has_expires";
      const partition = cols.has("top_frame_site_key") ? "top_frame_site_key" : "''";
      const stmt = db.prepare(`SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, ${persistent} AS persistent, ${partition} AS partition FROM cookies`);
      stmt.setReadBigInts(true); // expiry times are microseconds since 1601
      const rows = stmt.all();
      const decrypt = decryptor(browser);
      const cookies = [];
      let skipped = 0;
      for (const r of rows) {
        if (!matches(r.host_key, sites)) continue;
        if (r.partition) { skipped++; continue; } // partitioned (CHIPS) cookies: leave out
        let value = r.value;
        if (!value && r.encrypted_value?.length) {
          try { value = decrypt(Buffer.from(r.encrypted_value), version >= 24); } catch (e) { if (/keyring/.test(e.message)) throw e; value = null; }
        }
        if (value == null) { skipped++; continue; }
        const host = r.host_key.replace(/^\./, "");
        const c = {
          url: `${r.is_secure ? "https" : "http"}://${host}${r.path || "/"}`,
          name: r.name,
          value,
          path: r.path || "/",
          secure: Boolean(r.is_secure),
          httpOnly: Boolean(r.is_httponly),
          sameSite: { 0: "no_restriction", 1: "lax", 2: "strict" }[r.samesite] || "unspecified",
        };
        if (r.host_key.startsWith(".") && !r.name.startsWith("__Host-")) c.domain = r.host_key;
        if (r.persistent && Number(r.expires_utc) > 0) c.expirationDate = Number(r.expires_utc) / 1e6 - 11644473600;
        if (c.expirationDate && c.expirationDate < Date.now() / 1000) continue; // already expired
        cookies.push(c);
      }
      return { browser: browser.name, sites, cookies, skipped };
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Put the cookies into an Electron session. Returns how many were stored.
export async function storeCookies(ses, cookies) {
  let stored = 0;
  const failed = [];
  for (const c of cookies) {
    try {
      await ses.cookies.set(c);
      stored++;
    } catch (e) {
      failed.push(`${c.name}: ${e.message}`);
    }
  }
  await ses.cookies.flushStore();
  return { stored, failed };
}
