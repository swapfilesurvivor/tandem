// What the person sees: the whole window as it is put together, not one page of it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const photos = fs.mkdtempSync(path.join(os.tmpdir(), "tandem-photo-"));
process.env.TANDEM_TEST_ARGS = `--disable-gpu\n--ozone-dump-file=${photos}`;
const t = await import("./harness.mjs");
process.on("exit", () => fs.rmSync(photos, { recursive: true, force: true }));

test("the tabs behind do not show through a page without a background", async () => {
  await t.run(["nodejs"], `const task = await createTaskSpace("two");
const fill = (p, color, top) => p.evaluate(([c, t]) => { document.body.innerHTML = '<div style="position:absolute;left:0;top:' + t + 'px;width:200px;height:100px;background:' + c + '"></div>'; }, [color, top]);
const back = task.page("p1"); await back.goto("${t.site}/?back"); await fill(back, "rgb(255,0,0)", 300);
const front = await task.newPage(); await front.goto("${t.site}/?front"); await fill(front, "rgb(0,0,255)", 100);`);
  await t.ui(`api.send("ui:showSpace", ${(await t.state()).spaces.find((s) => s.name === "two").id})`);
  const page = await t.attach("?front");
  const count = async () => {
    const file = fs.readdirSync(photos).map((f) => path.join(photos, f)).sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0];
    return JSON.parse(await page(`(async () => {
      const image = await createImageBitmap(await (await fetch("data:image/png;base64,${fs.readFileSync(file).toString("base64")}")).blob());
      const canvas = new OffscreenCanvas(image.width, image.height).getContext("2d");
      canvas.drawImage(image, 0, 0);
      const { data } = canvas.getImageData(0, 0, image.width, image.height);
      let red = 0, blue = 0;
      for (let i = 0; i < data.length; i += 4) { if (data[i + 1] < 40) { if (data[i] > 200 && data[i + 2] < 40) red++; if (data[i + 2] > 200 && data[i] < 40) blue++; } }
      return JSON.stringify({ red, blue });
    })()`));
  };
  const seen = await t.until("the front tab in the photo", async () => { const c = await count(); return c.blue > 15000 && c; });
  assert.equal(seen.red, 0);
});
