import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OFF, diff, find, next, parse, show } from "../agent/page-view.mjs";
import { hostOf, isLocal, isProvider, isSecretLine, isSignInLine } from "../agent/sign-in-guard.mjs";
import { launchCommand } from "../cli/launch.mjs";

test("the sign-in rules know the buttons and fields they are about", () => {
  for (const line of [
    'button "Sign in with Google" [ref=1, loc=css:#g]', '  link "Continue with Apple" [ref=2]', 'button "Log in with LinkedIn" [ref=3]',
    'link "Go on" [ref=4, loc=href:https://accounts.google.com/o/oauth2]', 'link "Go on" sign-in [ref=5, loc=css:#a]',
  ]) assert.ok(isSignInLine(line), line);
  for (const line of ['button "Search" [ref=13]', 'link "Sign in" [ref=5]', 'textbox "Sign in with your work email" [ref=6]', ""]) assert.ok(!isSignInLine(line), line);
  for (const line of ['textbox "Password" [ref=1]', 'textbox "Enter it" password [ref=2]', 'textbox password [ref=3]', 'textbox "Verification code" [ref=4]']) assert.ok(isSecretLine(line), line);
  for (const line of ['textbox "Email" [ref=1]', 'textbox "Email" value="my password " [ref=2]', 'textbox "Email" [ref=3, loc=css:#password-reset-email]', 'button "Forgot password" [ref=4]', undefined]) assert.ok(!isSecretLine(line), line);
  assert.ok(isLocal("localhost") && isLocal("app.localhost") && isLocal(hostOf("http://[::1]:3000/")) && !isLocal("localhost.evil.com"));
  assert.ok(isProvider("accounts.google.com") && !isProvider("notgithub.com"));
});

const page = (n, { on = [0, n] } = {}) => Array.from({ length: n }, (_, i) => `${i >= on[0] && i < on[1] ? "" : OFF}  link "Item ${i} ${"x".repeat(60)}" [ref=${i + 1}]`).join("\n");

test("a long page is shown as far as it is on screen, and read on part by part without gaps", () => {
  assert.equal(show(parse(page(5, { on: [0, 2] }))).hidden, 0); // short: all of it
  const lines = parse(page(400, { on: [100, 140] }) + '\nbutton "Close the banner" [ref=999]');
  const v = show(lines, { max: 6000 });
  assert.ok(v.onScreen && v.text.includes("Item 100 ") && v.text.includes("Item 139 ") && v.text.includes("Close the banner") && !v.text.includes("Item 140 "));
  let cursor = v.cursor;
  const seen = [];
  for (let i = 0; i < 20; i++) {
    const n = next(lines, cursor, { max: 6000 });
    if (!n.text) break;
    assert.ok(n.text.length <= 6000);
    seen.push(...[...n.text.matchAll(/Item (\d+) /g)].map((m) => Number(m[1])));
    cursor = n.cursor;
  }
  assert.deepEqual(seen, Array.from({ length: 260 }, (_, i) => 140 + i));
  // the page moved a little: it goes on after the same line
  const moved = parse('link "New at the top" [ref=1000]\n' + page(400, { on: [100, 140] }));
  assert.match(next(moved, v.cursor).text, /^ *link "Item 140 /);
});

test("when little is on screen, what comes right after it is shown too", () => {
  const v = show(parse(page(400, { on: [100, 105] })), { max: 6000 });
  assert.ok(!v.text.includes("Item 99 ") && v.text.includes("Item 100 ") && v.text.includes("Item 120 ") && v.text.length <= 3000);
  const last = Number([...v.text.matchAll(/Item (\d+) /g)].at(-1)[1]);
  assert.match(next(parse(page(400)), v.cursor).text, new RegExp(`^ *link "Item ${last + 1} `));
});

test("lines that say nothing are left out", () => {
  const lines = parse('[p1 "Shop"]\nroot "Shop"\n  container\n    container\n      list\n        paragraph\n          link "A" [ref=1]\n  container\n    container\n      button "B" [ref=2]\n  text "container"');
  assert.deepEqual(lines.map((l) => l.text), ['root "Shop"', "  list", '    link "A" [ref=1]', '  button "B" [ref=2]', '  text "container"']);
});

test("find looks at the whole page and says under which heading", () => {
  const lines = parse(`heading "Shoes" level=2\n${OFF}button "Add to cart" [ref=1]\n${OFF}heading "Hats" level=2\n${OFF}button "Add to cart" [ref=2]`);
  assert.deepEqual(find(lines, "add TO cart").found, ['button "Add to cart" [ref=1]   (under "Shoes")', 'button "Add to cart" [ref=2]   (under "Hats")']);
  assert.equal(find(lines, "cart add").total, 2); // any order, when the phrase itself is nowhere
  assert.equal(find(lines, "gloves").total, 0);
});

test("what changed: new, different and gone, whatever the numbers", () => {
  const d = diff(parse('button "Menu" [ref=1]\ncheckbox "Agree" [ref=2]\nlink "Old" [ref=3]'), parse('button "Menu" [ref=11]\ncheckbox "Agree" checked=true [ref=2]\ntext "Saved"\nmenuitem "Copy" [ref=12]'));
  assert.deepEqual(d.appeared, ['menuitem "Copy" [ref=12]', 'text "Saved"']);
  assert.deepEqual(d.changed, ['checkbox "Agree" checked=true [ref=2]']);
  assert.equal(d.gone, 1);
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
