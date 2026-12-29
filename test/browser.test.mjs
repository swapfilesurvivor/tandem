// Runs every case in cases.mjs through tandem-browser, each in its own Agent Space.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import { cases } from "./cases.mjs";
import { home, run } from "./harness.mjs";

const PDF = `%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>`;
const PIXEL = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const server = http.createServer((q, s) => {
  const url = new URL(q.url, "http://x").pathname;
  const send = (body, type = "text/html; charset=utf-8", code = 200, extra = {}) => { s.writeHead(code, { "content-type": type, ...extra }); s.end(body); };
  const m = /^\/case\/(\d+)$/.exec(url);
  if (m) return send(`<!doctype html><title>Case ${m[1]}</title>` + cases[m[1]][1].replace("OTHER", `http://localhost:${server.address().port}`).replace("FROZEN", `http://[::1]:${server.address().port}`));
  if (url.startsWith("/plain/")) return send(`<title>${url.slice(7)}</title><p>${url.slice(7)}</p>`);
  if (url === "/framed") return send(`<button onclick="this.textContent='clicked there'">Other site</button>`);
  // Its own address: pages that share one also share a process, and this one hangs.
  if (url === "/frozen") return send(`<button>Frozen ad</button><script>setTimeout(()=>{for(;;);},200)</script>`);
  if (url === "/asks") return send(`<button onclick="document.requestStorageAccess().then(()=>this.textContent='granted',()=>this.textContent='refused')">Ask for storage</button>`);
  if (url === "/outer") return send(`<p>outer</p><iframe src="http://127.0.0.1:${server.address().port}/framed"></iframe>`);
  if (url === "/popup") return send(`<script>opener.postMessage("from popup","*");setTimeout(close,100)</script>`);
  if (url === "/redirect") return send("", "text/html", 302, { location: "/plain/landed" });
  if (url === "/meta") return send(`<meta http-equiv="refresh" content="0;url=/plain/landed">`);
  if (url === "/slow") return void setTimeout(() => send("<p>Slow done</p>"), 2500);
  if (url === "/hang") return;
  if (url === "/download/report.csv") return send("a,b\n1,2\n", "text/csv", 200, { "content-disposition": 'attachment; filename="report.csv"' });
  if (url === "/download/big.bin") return send(Buffer.alloc(20 * 1024 * 1024), "application/octet-stream", 200, { "content-disposition": 'attachment; filename="big.bin"' });
  if (url === "/data.json") return send('{"ok":true}', "application/json");
  if (url === "/text.txt") return send("plain words", "text/plain");
  if (url === "/doc.pdf") return send(PDF, "application/pdf");
  if (url === "/pixel.png") return send(PIXEL, "image/png");
  if (url === "/latin1") return send(Buffer.from("<p>café</p>", "latin1"), "text/html; charset=iso-8859-1");
  if (url === "/gzip") return send(zlib.gzipSync("<p>unzipped</p>"), "text/html", 200, { "content-encoding": "gzip" });
  if (url === "/events") return send("data: tick\n\n", "text/event-stream");
  if (url === "/setcookie") return send("set", "text/html", 200, { "set-cookie": "flavour=oat; Path=/" });
  if (url === "/showcookie") return send(`<p>${q.headers.cookie || "none"}</p>`);
  send("<p>Not here</p>", "text/html", 404);
});
const echo = new WebSocketServer({ server, path: "/echo" });
echo.on("connection", (w) => w.on("message", (d) => w.send(d.toString())));
await new Promise((r) => server.listen(0, r));
server.unref();
const SITE = `http://127.0.0.1:${server.address().port}`;
const FILE = path.join(home, "one.txt");
const FILE2 = path.join(home, "two.txt");
fs.writeFileSync(FILE, "hello file");
fs.writeFileSync(FILE2, "second");

const only = process.env.CASE ? new RegExp(process.env.CASE) : /./;
test("browser", { concurrency: 4 }, async (t) => {
  await Promise.all(cases.map(([name, , script], i) => only.test(name) && t.test(name, { timeout: 40000 }, async () => {
    const r = await run(["nodejs"], `
const fs = await import("node:fs");
const SITE = ${JSON.stringify(SITE)}, FILE = ${JSON.stringify(FILE)}, FILE2 = ${JSON.stringify(FILE2)}, TMP = ${JSON.stringify(home)};
const task = await createTaskSpace("case-${i}");
const page = task.page("p1");
const ok = (v, why = "") => { if (!v) throw new Error("not ok " + why); };
const eq = (a, b) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error("got " + JSON.stringify(a) + ", wanted " + JSON.stringify(b)); };
const run = (code) => page.evaluate(code);
const snap = () => page.snapshot({ scope: "full_page" });
const ref = async (re) => { const l = (await snap()).split("\\n").find((x) => re.test(x) && /ref=\\d/.test(x)); if (!l) throw new Error("not in the outline: " + re); return "@" + /ref=(\\d+)/.exec(l)[1]; };
let failure = null;
try {
  await page.goto(SITE + "/case/${i}");
  ${script}
} catch (e) { failure = String(e?.message || e).slice(0, 600); }
try { await task.finish({ keep: [] }); } catch (e) { failure ||= "could not close: " + e.message; }
console.log("@@RESULT " + JSON.stringify(failure));
`);
    const line = r.out.split("\n").find((l) => l.startsWith("@@RESULT "));
    assert.ok(line, "the script did not finish: " + r.out.slice(-600));
    assert.equal(JSON.parse(line.slice(9)), null);
  })));
});
