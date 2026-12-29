import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isSignInClick } from "../agent/sign-in-guard.mjs";
import { launchCommand } from "../cli/launch.mjs";

test("Qwen's sign-in block sees the button however it is picked", () => {
  const snapshot = [
    'button "Sign in with Google" [ref=1, loc=role:button[name="Sign in with Google"]]',
    'button "Sign in with Google" [ref=2, loc=css:#google-btn]',
    'button "Continue with Apple" [ref=3]',
    'button "Search" [ref=13, loc=css:#search]',
  ].join("\n");
  for (const ref of [1, 2, 3]) assert.ok(isSignInClick({ action: "click", ref }, snapshot), `ref ${ref}`);
  assert.ok(isSignInClick({ action: "click", text: "Log in with LinkedIn" }, snapshot));
  assert.ok(isSignInClick({ action: "click", selector: 'button:contains("Sign in with Google")' }, snapshot));
  assert.ok(!isSignInClick({ action: "click", ref: 13 }, snapshot));
  assert.ok(!isSignInClick({ action: "fill", ref: 1, text: "x" }, snapshot));
});

test("tandem-browser open finds the program to start", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-launch-"));
  try {
    const opts = { appimage: "", execPath: "/opt/Tandem/tandem", inElectron: true };
    assert.deepEqual(launchCommand(dir, opts), { cmd: "/opt/Tandem/tandem", args: [] }); // installed .deb
    assert.equal(launchCommand(dir, { ...opts, inElectron: false }), null); // plain Node, nothing to start
    assert.equal(launchCommand(dir, { ...opts, appimage: "/x/T.AppImage" }).cmd, "/x/T.AppImage");
    const dev = path.join(dir, "node_modules", ".bin", "electron");
    fs.mkdirSync(path.dirname(dev), { recursive: true });
    fs.writeFileSync(dev, "");
    assert.deepEqual(launchCommand(dir, opts), { cmd: dev, args: [dir] }); // source checkout
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
