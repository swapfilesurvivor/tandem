// Who controls a Space: the rules, without a browser.
import test from "node:test";
import assert from "node:assert/strict";
import { SpaceControl } from "../app/control.js";

const agentSpace = () => ({ id: 2, ownership: "agent", control: "agent", controlReason: null });
const homeSpace = () => ({ id: 1, ownership: "user", control: "user", controlReason: null });
const inControl = { error_code: "EGO_TASK_SPACE_USER_IN_CONTROL" };
const notYours = { error_code: "EGO_TASK_SPACE_UNAVAILABLE" };

test("only Hand back returns control", () => {
  const c = new SpaceControl();
  for (const give of [(s) => c.takeOver(s), (s) => c.handOff(s)]) {
    const s = agentSpace();
    give(s);
    assert.ok(!c.mayAct(s) && !c.maySee(s));
    for (const agentTry of ["require", "finish", "mayClose"]) assert.throws(() => c[agentTry](s), inControl, agentTry);
    c.handOff(s); // giving away what it does not have changes nothing
    assert.throws(() => c.claim(s, "x"), inControl); // nor does claiming its own Space
    c.pause(s, "camera");
    c.promptsAnswered(s, ["camera"]);
    assert.equal(s.control, "user"); // an answered prompt does not undo a Take over
    assert.equal(c.handBack(s), true);
    assert.ok(c.mayAct(s) && c.maySee(s));
  }
});

test("a permission prompt pauses the agent until the last one is answered", () => {
  let open = true;
  const c = new SpaceControl({ promptOpen: () => open });
  const s = agentSpace();
  c.pause(s, "camera");
  assert.ok(!c.mayAct(s) && c.maySee(s));
  assert.equal(c.handBack(s), false);
  c.promptsAnswered(s, ["camera"], "location");
  assert.throws(() => c.require(s), { message: "location", ...inControl });
  open = false;
  c.promptsAnswered(s, ["location"]);
  assert.ok(c.mayAct(s));
});

test("an agent gets one of the person's Spaces only when they allow it, and never closes it", async () => {
  const c = new SpaceControl({ claimTimeout: 30 });
  const home = homeSpace();
  for (const agentTry of ["require", "finish", "mayClose", "handOff"]) assert.throws(() => c[agentTry](home), notYours, agentTry);

  const refused = c.claim(home, "Cursor");
  assert.equal(home.ownership, "user"); // asking changes nothing
  await assert.rejects(c.claim(home, "Another"), notYours);
  const question = () => c.claims.get(1).id;
  const first = question();
  c.answerClaim(first, false);
  await assert.rejects(refused, /did not allow/);
  await assert.rejects(c.claim(home, "Cursor"), /did not answer/);
  const left = new AbortController();
  const waiting = c.claim(home, "Cursor", left.signal);
  left.abort();
  await assert.rejects(waiting, /stopped waiting/);
  c.answerClaim(first, true); // too late: nobody waits for it
  assert.ok(home.ownership === "user" && c.claims.size === 0);

  const yes = c.claim(home, "Cursor");
  c.answerClaim(first, true); // a late click on an older question
  assert.equal(home.ownership, "user");
  c.answerClaim(question(), true);
  await yes;
  assert.ok(c.mayAct(home));
  assert.equal(c.mayClose(home), false);
  c.takeOver(home); // Take over ends the loan
  assert.ok(home.ownership === "user" && !home.borrowed);
  const again = c.claim(home, "Cursor");
  c.answerClaim(question(), true);
  await again;
  c.finish(home);
  assert.ok(home.ownership === "user" && !home.borrowed);
});
