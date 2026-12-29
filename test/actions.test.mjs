// What agents get back from the MCP tools, and the sign-in rules, in a running Tandem.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";

const PAGES = {
  "/form": `<title>Form</title><input id="email" aria-label="Email"><input id="pw" type="password" aria-label="Enter it"><input id="code" autocomplete="one-time-code" aria-label="Six digits">
    <button id="g" onclick="document.title='pressed'">Sign in with Google</button><a id="a" href="https://accounts.google.com/x">Go on</a><button id="b" onclick="document.title='fine'">Search</button>
    <div id="host"></div><script>host.attachShadow({ mode: "open" }).innerHTML = '<input id="deep" type="password">';</script>`,
  "/long": `<title>Long</title><style>p{margin:0;height:60px}</style><header style="position:fixed;top:0"><button>Fixed header</button></header>${Array.from({ length: 400 }, (_, i) => `${i % 50 ? "" : `<h2>Part ${i / 50}</h2>`}<p><a href="#i${i}">Entry ${i} of a long list with some more words</a></p>`).join("")}<button onclick="this.after('Bottom pressed')">At the bottom</button>`,
  "/menu": `<title>Menu</title><button onclick="m.hidden = !m.hidden">Open menu</button><div id="m" role="menu" hidden><button role="menuitem">Rename</button></div><button>Does nothing</button><button onclick="window.open('/form')">Pop up</button><label><input type="checkbox"> Agree</label>`,
  "/redraw": `<title>Redraw</title><div id="d"></div><script>const draw = () => { d.innerHTML = '<button id="again" onclick="document.title=\\'clicked\\'">Buy a ticket</button>'; }; draw(); setInterval(draw, 1200);</script>`,
  "/ways": `<title>Ways</title><button id="g" onclick="document.title='pressed'"><img alt="" width="20" height="20"><span>Sign in with Google</span></button><button id="x" aria-label="Log in with LinkedIn" onclick="document.title='pressed'">in</button>
    <div id="d" onclick="document.title='fine'">Plain box</div><span id="s" onclick="document.title='span'">Plain words</span><label>Password <input id="pw" type="password"></label><button id="ok" onclick="document.title='saved'"><b><span>Save</span></b></button>`,
  "/slow": `<title>Slow</title><button>One</button><button>Two</button><button>Three</button><script>for (let i = 1; i < 6; i++) setTimeout(() => document.body.append(Object.assign(document.createElement("button"), { textContent: "Part " + i })), i * 250);</script>`,
  "/loading": `<title>Loading</title><button>One</button><button>Two</button><button>Three</button><div id="r">Loading...</div><script>setTimeout(() => { r.innerHTML = "<button>The results</button>"; }, 1500);</script>`,
  "/jobs": `<title>Jobs</title><input aria-label="Search jobs" onkeydown="if (event.key === 'Enter') n.textContent = '7 jobs'"><p id="n">800 jobs</p><button>One</button><button>Two</button>`,
  "/late": `<title>Late</title><script>setTimeout(() => { document.body.innerHTML = '<button>One</button><button>Two</button><button>Here at last</button>'; }, 1500);</script><body>`,
};
const server = http.createServer((q, r) => r.setHeader("content-type", "text/html").end(PAGES[new URL(q.url, "http://x").pathname] || "")).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
server.unref();
const port = server.address().port;
const shop = `http://shop.test:${port}`; // any site; the rules are off for localhost
process.env.TANDEM_TEST_ARGS = "--host-resolver-rules=MAP *.test 127.0.0.1";
const h = await import("./harness.mjs");

const call = (tool, args = {}) => h.mcp.call(`tandem_${tool}`, args);
const refOf = (text, name) => Number(new RegExp(`"${name}"[^\\n]*\\[ref=(\\d+)`).exec(text)?.[1]);

// Each test has its own Space, so they can run side by side.
describe("agents on a page", { concurrency: 4 }, () => {
test("passwords and codes are refused on every site but your own computer's", async () => {
  const space = "secrets";
  const page = await call("open", { url: `${shop}/form`, space });
  for (const [what, el] of Object.entries({ ref: { ref: refOf(page, "Enter it") }, code: { ref: refOf(page, "Six digits") }, selector: { selector: "#pw" }, shadow: { selector: "#deep" } })) {
    assert.match(await call("fill", { ...el, text: "hunter2", space }), /^FAILED: Passwords and codes are typed only by the person\..*tandem_ask_person/, what);
  }
  assert.match(await call("fill", { ref: refOf(page, "Email"), text: "a@b.c", space }), /^Tab p1[\s\S]*now: textbox "Email" value="a@b.c"/);
  await call("click", { selector: "#pw", space });
  assert.match(await call("press", { key: "h", space }), /^FAILED: Passwords/);
  assert.match(await call("press", { key: "Tab", space }), /^Tab p1/);
  await call("open", { url: `http://localhost:${port}/form`, space });
  assert.match(await call("fill", { selector: "#pw", text: "test", space }), /^Tab p1/);
});

test("sign-in buttons are pressed only where Auto sign-in is on", async () => {
  const space = "signin";
  const page = await call("open", { url: `${shop}/form`, space });
  assert.ok(!page.includes("Auto sign-in is on"));
  for (const el of [{ ref: refOf(page, "Sign in with Google") }, { selector: "#g" }, { ref: refOf(page, "Go on") }]) {
    assert.match(await call("click", { ...el, space }), /^FAILED: Signing in is the person's step on shop\.test\./);
  }
  assert.match(await call("click", { ref: refOf(page, "Search"), space }), /Tab p1: fine/);

  // the person turns it on in the sidebar
  await h.ui(`api.send("ui:showSpace", S.spaces.find((s) => s.name === "signin").id)`);
  await h.until("the address", () => h.ui(`document.getElementById("url").value.includes("shop.test")`));
  await h.ui(`document.getElementById("open-signin").click()`);
  assert.equal(await h.ui(`document.getElementById("signin-site").value`), "shop.test"); // this page's site is filled in
  await h.ui(`document.getElementById("signin-form").requestSubmit()`);
  await h.until("the list", () => h.ui(`document.getElementById("signin-list").innerText.includes("shop.test")`));
  if (process.env.TANDEM_TEST_SHOT) (await import("node:fs")).writeFileSync(process.env.TANDEM_TEST_SHOT, await h.uiShot());
  assert.match(await call("snapshot", { space }), /Auto sign-in is on for shop\.test/);
  assert.match(await call("click", { selector: "#g", space }), /Tab p1: pressed/);
  assert.match(await call("fill", { selector: "#pw", text: "x", space }), /^FAILED: Passwords/); // still never
  await call("open", { url: `http://other.test:${port}/form`, space });
  assert.match(await call("click", { selector: "#g", space }), /^FAILED: Signing in is the person's step on other\.test/);

  await h.ui(`[...document.querySelectorAll("#signin-list button")][0].click()`);
  await h.until("the site to go", async () => !(await h.state()).signInAllow.length);
  await h.ui(`document.getElementById("signin-close").click()`);
  await call("open", { url: `${shop}/form`, space });
  assert.match(await call("click", { selector: "#g", space }), /^FAILED: Signing in/);
});

test("the sign-in rules hold whichever way an agent points at the element", async () => {
  const space = "ways";
  const page = await call("open", { url: `http://ways.test:${port}/ways`, space });
  for (const selector of ['button:has-text("Sign in with Google")', "#g span", "#g img", "button >> nth=0", 'text="Sign in with Google"', "#x", "[aria-label*=LinkedIn]"]) {
    for (const tool of ["click", "upload"]) {
      const reply = await call(tool, { selector, path: "/etc/hostname", space });
      assert.match(reply, selector.startsWith("text=") ? /^FAILED: Invalid selector/ : /^FAILED: Signing in/, `${tool} ${selector}`);
      assert.match(reply, /Tab p1: Ways/, `${tool} ${selector}`);
    }
  }
  assert.match(await call("upload", { ref: refOf(page, "Sign in with Google"), path: "/etc/hostname", space }), /^FAILED: Signing in/);
  assert.match(await call("fill", { selector: "label >> css=input", text: "x", space }), /^FAILED/);
  assert.match(await call("snapshot", { space }), /Tab p1: Ways/); // nothing was pressed
  assert.match(await call("click", { selector: "#d", space }), /^Tab p1: fine/);
  assert.match(await call("click", { selector: "#s", space }), /^Tab p1: span/);
  assert.match(await call("click", { selector: "#ok span", space }), /^Tab p1: saved/); // the text in a button
  assert.match(await call("click", { selector: "#nowhere", space }), /^FAILED/);
});

test("a long page: what is on screen, the next part, and finding things below", async () => {
  const space = "long";
  const first = await call("open", { url: `${shop}/long`, space });
  assert.match(first, /ON SCREEN AND JUST BELOW \(\d+ more lines are not shown: tandem_more .* tandem_find/);
  assert.ok(first.includes('"Entry 1 of') && first.includes("Fixed header") && !first.includes('"Entry 300 of') && first.length < 6000, `${first.length} characters`);
  const last = Math.max(...[...first.matchAll(/"Entry (\d+) of/g)].map((m) => Number(m[1])));
  const more = await call("more", { space });
  assert.equal(Number(/"Entry (\d+) of/.exec(more)[1]), last + 1);
  const found = await call("find", { text: "at the bottom", space });
  assert.match(found, /FOUND "at the bottom" 1 time:\nbutton "At the bottom" \[ref=\d+.*under "Part 7"/);
  const clicked = await call("click", { ref: refOf(found, "At the bottom"), space });
  assert.match(clicked, /WHAT CHANGED:\n  new: text "Bottom pressed"/);
  assert.ok(clicked.includes('"Entry 399 of') && !clicked.includes('"Entry 1 of')); // it scrolled there
  assert.match(await call("scroll", { direction: "up", space }), /ON SCREEN/);
  assert.match(await call("snapshot", { full: true, space }), /"Entry 100 of/);
  assert.match(await call("find", { text: "zebra", space }), /Nothing on this page has "zebra"/);
});

test("after an action an agent hears what changed, and follows a new tab", async () => {
  const space = "menu";
  const page = await call("open", { url: `${shop}/menu`, space });
  assert.match(page, /THE WHOLE PAGE:/);
  assert.match(await call("click", { ref: refOf(page, "Open menu"), space }), /WHAT CHANGED:\n  new: menuitem "Rename" \[ref=\d+/);
  assert.match(await call("click", { ref: refOf(page, "Open menu"), space }), /gone: /);
  assert.match(await call("click", { ref: refOf(page, "Does nothing"), space }), /WHAT CHANGED: nothing on the page\./);
  assert.match(await call("click", { ref: refOf(page, "Agree"), space }), /now: checkbox "Agree" checked=true/);
  const popup = await call("click", { ref: refOf(page, "Pop up"), space });
  assert.match(popup, /^Tab p2: Form[\s\S]*opened a new tab, p2, and you are in it now\. You came from p1/);
  assert.match(await call("switch_tab", { label: "p1", space }), /^Tab p1: Menu/);
});

test("an element that was redrawn is still clicked, and late pages are waited for", async () => {
  const space = "redraw";
  const page = await call("open", { url: `${shop}/redraw`, space });
  await h.sleep(1300); // by now the number belongs to a button that is gone
  assert.match(await call("click", { ref: refOf(page, "Buy a ticket"), space }), /^Tab p1: clicked/);
  assert.match(await call("open", { url: `${shop}/late`, space }), /Here at last/);
  assert.match(await call("open", { url: `${shop}/slow`, space }), /Part 5/); // still being drawn when it "loaded"
  assert.match(await call("open", { url: `${shop}/loading`, space }), /The results/);
});

// A stand-in for Ollama that gives these answers, and keeps what it was asked.
async function qwen(space, start, goal, answers) {
  const asked = [];
  const ollama = http.createServer((q, r) => {
    let body = "";
    q.on("data", (d) => (body += d)).on("end", () => {
      r.setHeader("content-type", "application/json");
      if (q.url === "/api/tags") return r.end(JSON.stringify({ models: [{ name: "qwen3-vl:8b-instruct" }] }));
      const { messages, options } = JSON.parse(body);
      if (options.num_gpu) return r.writeHead(500).end('{"error":"CUDA error: out of memory"}'); // it goes on with less on the card
      asked.push(messages.at(-1).content);
      const a = answers[asked.length - 1];
      r.end(JSON.stringify({ message: { content: JSON.stringify(typeof a === "function" ? a(asked.at(-1)) : a) } }));
    });
  }).listen(0, "127.0.0.1");
  await new Promise((r) => ollama.once("listening", r));
  const p = spawn(process.execPath, [path.join(h.root, "agent", "tandem-qwen.mjs"), "--no-plan", "--steps", "6", "--space", space, "--start", `${shop}${start}`, goal], { env: { ...h.env, OLLAMA_HOST: `127.0.0.1:${ollama.address().port}` } });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (out += d));
  await h.exited(p);
  ollama.close();
  return { asked, out };
}

test("the Qwen agent works through the same code", async () => {
  const { asked, out } = await qwen("qwen", "/long", "press the button", [
    { action: "find", text: "bottom" },
    (text) => ({ action: "click", ref: Number(/button "At the bottom" \[ref=(\d+)/.exec(text)?.[1]) }),
    { action: "goto", url: `${shop}/form` },
    { action: "click", text: "Sign in with Google" },
  ]);
  assert.match(asked[0], /ON SCREEN AND JUST BELOW \(\d+ more lines[^\n]*"action":"find"/, out);
  assert.ok(asked.every((t) => t.length < 11000));
  assert.match(asked[1], /FOUND "bottom" 1 time/);
  assert.match(asked[2], /new: text "Bottom pressed"/);
  assert.equal(asked.length, 4, out);
  assert.match(out, /Signing in is your step/);
});

test("Qwen is sent back when it answers without having searched", async () => {
  const { asked, out } = await qwen("qwen-jobs", "/jobs", "search for cooking jobs and say how many there are", [
    { action: "done", answer: "800 jobs", note: "800 jobs" },
    (text) => ({ action: "fill", ref: Number(/textbox "Search jobs" \[ref=(\d+)/.exec(text)?.[1]), text: "cooking", enter: true }),
    { action: "done", answer: "7 jobs" },
  ]);
  assert.match(asked[1], /the search has not been run[^]*"action":"fill","ref":\d+/, out);
  assert.match(asked[1], /NOTES: \(none\)/);
  assert.match(asked[2], /7 jobs/);
  assert.match(out, /Done: 7 jobs/);
});
});
