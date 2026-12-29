// "Report a bug": the picture, the preview, and the email it fills in (a stand-in for Gmail).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const asked = [];
const mail = http.createServer((q, r) => {
  asked.push(q.url);
  r.setHeader("content-type", "text/html").end(`<title>Compose</title><script>setTimeout(() => { document.body.innerHTML = '<div g_editable="true" role="textbox" contenteditable="true" style="min-height:200px"></div>'; }, 700)</script><body>`);
}).listen(0, "127.0.0.1");
await new Promise((r) => mail.once("listening", r));
mail.unref();
process.env.TANDEM_MAIL_URL = `http://127.0.0.1:${mail.address().port}/mail/?view=cm`;
const t = await import("./harness.mjs");

test("Report a bug shows a picture first, then fills in an email and sends nothing", async () => {
  await t.run(["nodejs"], `const task = await createTaskSpace("buggy"); const p = task.page("p1"); await p.goto("${t.site}/?token=hidden"); await p.evaluate(() => { document.body.style.background = "rgb(255,0,0)"; });`);
  await t.ui(`api.send("ui:showSpace", ${(await t.state()).spaces.find((s) => s.name === "buggy").id})`);
  await t.until("the Space", async () => (await t.state()).activeSpaceId === (await t.state()).spaces.find((s) => s.name === "buggy").id);
  await t.ui(`document.getElementById("open-report").click()`);
  await t.until("the dialog", () => t.ui(`!document.getElementById("report-dialog").hidden`));
  const [red, green] = JSON.parse(await t.ui(`(() => { const c = document.getElementById("report-picture"); return JSON.stringify([...c.getContext("2d").getImageData(c.width * 0.7, c.height * 0.7, 1, 1).data]); })()`));
  assert.ok(red > 200 && green < 60, "the page is in the picture");
  const text = await t.ui(`document.getElementById("report-text").value`);
  assert.match(text, /Tandem \d[\s\S]*Page: http/);
  assert.ok(!text.includes("hidden")); // what follows "?" stays out
  if (process.env.TANDEM_TEST_SHOT) fs.writeFileSync(process.env.TANDEM_TEST_SHOT, await t.uiShot());
  assert.equal(asked.length, 0);

  await t.ui(`document.getElementById("report-text").value = "It broke" + document.getElementById("report-text").value; document.getElementById("report-to").value = "me@example.com"; document.getElementById("report-form").requestSubmit()`);
  const compose = await t.attach("/mail/");
  const body = JSON.parse(await t.until("the text and picture", async () => {
    const b = await compose(`JSON.stringify({ text: document.querySelector("[g_editable]")?.innerText || "", images: document.querySelectorAll("[g_editable] img").length })`);
    return JSON.parse(b).images && b;
  }));
  assert.match(body.text, /^It broke[\s\S]*Tandem \d/);
  assert.equal(body.images, 1);
  assert.deepEqual(asked.filter((u) => u.startsWith("/mail/")), ["/mail/?view=cm&to=me%40example.com&su=Tandem%20bug%20report"]);
  const home = (await t.state()).spaces.find((s) => s.name === "Home");
  assert.ok(home.tabs.some((x) => x.url.includes("/mail/")), "it opens in the person's own Space");
  // the address is remembered on this computer
  assert.match(fs.readFileSync(path.join(t.env.XDG_CONFIG_HOME, "Tandem", "state.json"), "utf8"), /"reportTo": "me@example.com"/);
});
