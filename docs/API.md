# Tandem API reference

Tandem is a Linux browser built for AI agents. An agent never touches your own tabs: it works in an
**Agent Space** that shows up in Tandem's sidebar. You can watch it, press **Take over** to use it yourself, and
**Hand back** when you're done.

There are four ways in. Pick the one that fits your agent:

| Interface | Best for | Entry point |
| --- | --- | --- |
| [MCP server](#1-mcp-server) | Claude Code, the Claude app, Cursor, VS Code, LangChain/LangGraph, OpenAI Agents SDK | `tandem-browser mcp` (stdio) |
| [CDP endpoint](#2-cdp-endpoint-per-agent-space) | Playwright, Puppeteer, browser-use, anything that speaks Chrome DevTools Protocol | `tandem-browser cdp SPACE` |
| [Script API](#3-script-api-tandem-browser-nodejs) | One-shot automation scripts, agents that write code | `tandem-browser nodejs` |
| [Bridge socket](#4-bridge-socket-protocol) | Writing your own client library | `$XDG_RUNTIME_DIR/tandem-$UID/bridge.sock` |

Tandem also ships its own agents and job runner, which you can drive from the command line:
[built-in agents](#5-built-in-agents) and [Sequences](#6-sequences).

Contents

1. [MCP server](#1-mcp-server)
2. [CDP endpoint per Agent Space](#2-cdp-endpoint-per-agent-space)
3. [Script API](#3-script-api-tandem-browser-nodejs)
4. [Bridge socket protocol](#4-bridge-socket-protocol)
5. [Built-in agents](#5-built-in-agents)
6. [Sequences](#6-sequences)
7. [Command line](#7-command-line)
8. [Environment variables](#8-environment-variables)
9. [Files and folders](#9-files-and-folders)
10. [Error codes](#10-error-codes)
11. [Safety model](#11-safety-model)

---

## Concepts

| Term | Meaning |
| --- | --- |
| **Space** | A set of tabs with its own sidebar entry. *Your Spaces* belong to you; *Agent Spaces* belong to an agent. |
| **Agent Space** (TaskSpace) | Where an agent works. It is created by name the first time it's used, and it never sees your Spaces. |
| **Page** | A tab in a Space, labelled `p1`, `p2`, … |
| **Snapshot** | The page as an accessibility outline, one element per line. Elements you can act on carry `[ref=N]`, plus a stable `loc=` locator when Tandem can find one. |
| **Control** | At any moment, either the agent or you controls an Agent Space. While you control it (after **Take over**), agents see nothing of its pages and every action fails with `EGO_TASK_SPACE_USER_IN_CONTROL`. Only your **Hand back** returns control; an agent can't take it back. |
| **Finish** | When the agent is done, it either hands its pages to you (they stay open) or closes the Space. |

A snapshot looks like this:

```
- banner
  - link "City Library" [ref=3, loc=href:/home]
  - button "Search the catalogue" [ref=6, loc=role:button[name="Search the catalogue"]]
- main
  - textbox "Search" [ref=8, loc=css:#dhhw7]
  - button "Location" [ref=21]
```

A ref keeps its number for as long as the element exists. When the page draws a new element in its place, that one
gets a new number, and the old one fails as a stale ref. To find an element again later, use its `loc=`.

After the name, a line can carry marks: `password` for a password or one-time-code field, and `sign-in` for a link to
Google's or Apple's sign-in page.

---

## 1. MCP server

```bash
tandem-browser mcp
```

This runs an MCP server over stdio: newline-delimited JSON-RPC 2.0. It supports protocol versions `2025-11-25`,
`2025-06-18`, `2025-03-26` and `2024-11-05`. Tandem must be running. Each tool call runs one short script through
the [Script API](#3-script-api-tandem-browser-nodejs).

### Adding it to a client

Claude Code:

```bash
claude mcp add tandem -- tandem-browser mcp
```

Any client that takes a JSON config (Claude app, Cursor, VS Code):

```json
{
  "mcpServers": {
    "tandem": {
      "command": "tandem-browser",
      "args": ["mcp"],
      "env": { "TANDEM_MCP_SPACE": "my-agent" }
    }
  }
}
```

LangChain / LangGraph (Python), with `langchain-mcp-adapters`:

```python
from langchain_mcp_adapters.client import MultiServerMCPClient

client = MultiServerMCPClient({
    "tandem": {"command": "tandem-browser", "args": ["mcp"], "transport": "stdio",
               "env": {"TANDEM_MCP_SPACE": "my-agent"}},
})
tools = await client.get_tools()   # tandem_open, tandem_click, ...
```

### Which Space

Each server process has a default Space: `$TANDEM_MCP_SPACE`, or `mcp-HHMMSS` when that isn't set. Every tool
also takes an optional `space` argument. Passing a different name works in a different Agent Space, which lets one
client run several Spaces side by side. A Space is created the first time it's used.

The server remembers which tab of each Space you're working in. It follows new tabs that you open with
`tandem_new_tab` or select with `tandem_switch_tab`.

### Tools

Every tool that acts on the page replies with the same text block:

```
Tab p1: <title> — <url>

Open tabs: p1 "…", p2 "…"        (only when there is more than one)

WHAT CHANGED:                    (after a click, fill, key press, choice, upload or scroll)
  new: menuitem "Rename" [ref=31]
  now: checkbox "Agree" checked=true [ref=12]
  gone: 2 elements

ON SCREEN AND JUST BELOW (214 more lines are not shown: tandem_more gives the next part, tandem_find searches all of it):
<the part of the page that is in the window, at most 12,000 characters>
```

When little is on screen, the lines right after it are added, up to 3,000 characters. A page of up to 8,000
characters comes whole, under `THE WHOLE PAGE:`. When a click opens a new tab, the agent is
moved to it and the reply says so; `tandem_switch_tab` goes back.

When a tool fails, the reply starts with `FAILED: <reason>` and `isError` is `true`. The page state still follows,
so the agent can see where it is.

| Tool | Arguments | What it does |
| --- | --- | --- |
| `tandem_open` | `url` (required), `space` | Opens a page in the current tab. A URL without a scheme gets `https://`. If the Space was closed or finished, this starts a fresh one. |
| `tandem_snapshot` | `full`, `space` | Reads what is on screen again. With `full: true`, the page from the top, up to 20,000 characters. |
| `tandem_find` | `text` (required), `space` | Finds words anywhere on the page, also off screen. Returns up to 30 matching lines with their refs and the heading each stands under. |
| `tandem_more` | `space` | Returns the next part of a long page, after the part shown last. The page doesn't scroll. |
| `tandem_click` | `ref` or `selector`, `space` | Clicks an element and follows the new tab if it opens one. `selector` is CSS. Refused for sign-in buttons, see [Safety model](#11-safety-model). |
| `tandem_fill` | `ref` or `selector`, `text` (required), `enter`, `space` | Replaces a field's text. With `enter: true`, it then presses Enter. Refused for password and code fields. |
| `tandem_select` | `ref` or `selector`, `option` (required), `space` | Picks an option in a native `<select>`, by visible label or value. For custom dropdowns, click them and pick from what appears. |
| `tandem_upload` | `path` (required, absolute), `ref` or `selector`, `space` | Attaches a file to a file field. It also works with a button that opens the file picker. With no target, it uses the page's first `input[type=file]`. |
| `tandem_press` | `key` (required), `space` | Presses a key: `Enter`, `Escape`, `Tab`, `PageDown`, `ArrowDown`, `Control+a`, … |
| `tandem_scroll` | `direction` (`down` or `up`), `space` | Scrolls by 80% of the window height. |
| `tandem_back` | `space` | Goes back one page in history. |
| `tandem_read` | `what` (`text` or `html`), `selector`, `space` | `text` returns visible text, up to 40,000 characters. `html` returns the HTML of `selector` (default `body`) without scripts, styles or SVG, up to 30,000 characters. Returns no snapshot. |
| `tandem_sign_in` | `user`, `space` | Signs in on this page with a password the person saved, where they let this agent. Tandem fills in the username and password and sends the form; the reply never has the password. `user` is needed only when there is more than one. |
| `tandem_ask_person` | `what` (required), `space` | Hands the Space to the person for a step only they can do, shows them `what`, and waits up to 45 s for **Hand back**. If they aren't done yet, the reply says so: call it again to keep waiting. |
| `tandem_screenshot` | `space` | Returns a PNG of the visible page as MCP image content. |
| `tandem_new_tab` | `url`, `space` | Opens a new tab and makes it the current one. |
| `tandem_switch_tab` | `label` (required), `space` | Makes `p2` (or another label) the current tab. |
| `tandem_finish` | `keep` (default `true`), `space` | With `keep: true`, hands the Space's pages to the user. With `keep: false`, closes the Space. |
| `tandem_cdp_url` | `space` | Returns the [CDP address](#2-cdp-endpoint-per-agent-space) for this Space. |

Arguments, as JSON Schema types:

- `ref`: integer, the `N` in `[ref=N]`
- `selector`: CSS string
- `space`: string
- `enter`, `keep`, `full`: boolean

Example call and reply on the wire:

```json
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"tandem_fill","arguments":{"ref":8,"text":"space travel","enter":true}}}
```

```json
{"jsonrpc":"2.0","id":7,"result":{"content":[{"type":"text","text":"Tab p1: Search - City Library — https://…\n\nTHE WHOLE PAGE:\nmain\n  textbox \"Search\" [ref=8 …"}],"isError":false}}
```

### Server instructions

The `initialize` result includes `instructions` that most clients pass to their model:

- Work in your own Space and start with `tandem_open`.
- Use `tandem_find` and `tandem_more` on long pages.
- Never type passwords or payment details and never solve a CAPTCHA; hand those to the person with `tandem_ask_person`.
- Leave signing in to the person, unless the reply says Auto sign-in is on or that you may use `tandem_sign_in`.
- Never buy, post, send or delete.
- Call `tandem_finish` when you're done.

---

## 2. CDP endpoint per Agent Space

Tandem serves a Chrome DevTools Protocol endpoint on `127.0.0.1` for each Agent Space. Each endpoint sees only that
Space's tabs, so Playwright or Puppeteer treats it as an ordinary Chrome with just those tabs.

```bash
tandem-browser cdp my-agent
# http://127.0.0.1:41237/<token>/my-agent/
```

You can also call the MCP tool `tandem_cdp_url`.

The Space has to exist first. Create it with the MCP server, with a script (`createTaskSpace("my-agent")`), or by
starting a built-in agent.

| Path (under the address above) | Returns |
| --- | --- |
| `json/version` | `{ Browser: "Tandem/<version>", "Protocol-Version": "1.3", webSocketDebuggerUrl }` |
| `json`, `json/list` | `[{ id, type: "page", title, url }]`, one entry per tab in the Space |
| WebSocket upgrade on the base path | The CDP session |

Playwright (Node):

```js
import { chromium } from "playwright";
const browser = await chromium.connectOverCDP(process.env.TANDEM_CDP);   // the address above
const [context] = browser.contexts();
const page = context.pages()[0] ?? await context.newPage();
await page.goto("https://example.com");
```

Playwright (Python) and browser-use:

```python
browser = await playwright.chromium.connect_over_cdp(cdp_url)
# browser-use: Browser(cdp_url=cdp_url)
```

How it behaves:

- **Filtered.** The `Target.*` methods are rewritten so you see and create targets only inside this Space.
  - `Target.createTarget` opens a tab in the Space.
  - `Target.closeTarget` closes only the Space's tabs.
  - `Target.getTargets` and auto-attach list only the Space's tabs.
- **Control is respected.** While the user has taken over, input commands are refused.
- **Mouse cursor.** Mouse moves and presses also move the Agent cursor that the user sees.
- **Agent Spaces only.** Your own Spaces are never reachable through this endpoint.
- **Local and private.** Requests that carry an `Origin` header are refused, so web pages can't connect. The token
  is random per run and stored in `cdp.json`, readable only by your user.
- **Port.** It changes each time Tandem starts, unless you set `TANDEM_CDP_PORT`.

Puppeteer works for basic use, but is not fully supported; see the README.

---

## 3. Script API (`tandem-browser nodejs`)

```bash
tandem-browser nodejs <<'JS'
const task = await createTaskSpace("weather");
const page = await task.newPage();
await page.goto("https://wttr.in/Berlin?format=3");
console.log(await page.snapshot());
await task.finish({ keep: [] });
JS
```

The script is an ES module run by Node.js, with top-level `await`. It has these globals:

| Global | Does |
| --- | --- |
| `createTaskSpace(name, { profileId })` | Creates an Agent Space. Fails with `EGO_TASK_SPACE_NAME_IN_USE` if the name is taken. |
| `useTaskSpace(name)` | Opens an Agent Space this agent already works in. |
| `takeOverTaskSpace(name)` | Continues after the user pressed **Hand back**. Before that it fails. Use `task.userPage()` for the page they were on. |
| `claimTaskSpace(nameOrId)` | Asks to work in one of the user's own Spaces. Tandem shows them **Allow** / **Don't allow** every time; no answer within 2 minutes means no. Only do this when the user asks. The Space stays theirs: closing it closes only the tabs you opened. |
| `listTaskSpaces()` | Lists all Spaces: `{ id, name, ownership, … }`. |
| `listProfiles()` | Lists browser profiles. |
| `help(topic?)` | Prints signatures, e.g. `help("page.click")`. |

The script's last line of output always lists the Space's open pages, so the next round knows where it is.
`tandem-browser skill` prints the full usage guide: rounds, waiting, popups, uploads, downloads and CDP notes.

### TaskSpace

| Member | Does |
| --- | --- |
| `spaceId`, `name`, `ownership` | Identity |
| `page(label)` | Handle for `p1`, `p2`, … The handle is always truthy, so check for a tab with `tabs()`. |
| `userPage()` | The page the user was viewing when they handed back. |
| `await pages()` | Page handles |
| `await tabs()` | `[{ label, page, targetId, title, url, active, openedBy }]` |
| `await newPage()` | Opens a tab. Keep at most five open. |
| `await waitForControl(opts)` | Waits until the user hands back. |
| `await handOff()` | Gives control to the user, e.g. for sign-in, a CAPTCHA or 2FA. |
| `await finish({ keep })` | `keep: []` closes your pages. `keep: ["p2"]` leaves `p2` open for the user. |
| `await cdp(method, params)` | `Target.*` and `Browser.*` CDP commands |

### Page

| Group | Members |
| --- | --- |
| State | `label`, `spaceId`, `openedBy`, `targetId`, `url()`, `title()`, `info()` |
| Observe | `snapshot({ scope: "only_within_viewport" \| "full_page" \| "subtree", root })`, `screenshot({ path })` |
| Navigate and wait | `goto(url, { timeout })`, `reload()`, `waitForURL()`, `waitForSelector(sel, { state })`, `waitForLoadState()`, `waitForFunction(fn, arg, { timeout })`, `waitForEvent("popup" \| "download")`, `waitForTimeout(ms)` |
| Act | `click()`, `dblclick()`, `hover()`, `dragAndDrop()`, `fill()`, `selectOption()`, `focus()`, `press()`, `setInputFiles()`, `waitForFileChooser()`, `close()` |
| Dialogs | `acceptDialog(text?)`, `dismissDialog()` |
| Mouse | `mouse.click(x, y, { label })`, `move`, `down`, `up`, `wheel(dx, dy)` |
| Keyboard | `keyboard.press()`, `type()`, `insertText()`, `paste()`, `down()`, `up()` |
| Page code | `evaluate(fn, arg)`, `fetch(url, opts)` (runs in the page, with its cookies), `cdp(method, params)`, `events()` |

### Targets

Element actions accept any of these:

| Form | Example |
| --- | --- |
| Ref | `@21`, `ref=21` |
| Text | `text=Apply` (any case, substring), `text="Apply now"` (exact) |
| CSS | `css=#apply`, or raw CSS |
| Role | `loc=role:button[name="Apply"]`, `loc=role:link[name*="Engineer"]` |
| Link address | `loc=href:/book/123` |
| XPath | `xpath=//button[1]` |
| Nth match | `text=Apply >> nth=0` |

A target must match exactly one element. `click()` and the other actions return a receipt:

- `receipt.popups`: new tabs opened by the action, `[{ label, targetId }]`
- `receipt.dialog`: a JavaScript alert or prompt that opened

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The script finished. |
| `1` | The script threw an error, which is printed to stderr. |
| `3` | Tandem is not running. |

---

## 4. Bridge socket protocol

The low-level channel that the CLI, the MCP server and the CDP endpoint all use. You need it only when you write
your own client.

- **Socket.** A unix socket at `$XDG_RUNTIME_DIR/tandem-$UID/bridge.sock`, mode `600`.
- **Framing.** Newline-delimited JSON, one message per line, in both directions.

Calls:

```json
→ {"t":"call","id":1,"method":"createTaskSpace","space":null,"args":["my-agent"]}
← {"t":"result","id":1,"value":{"id":12,"name":"my-agent", ...}}
← {"t":"result","id":2,"value":{"error":"…","error_code":"EGO_…"},"reject":true}
```

`space` is the numeric Space id. It's required for every method after the first group below.

| Method | Args | Returns |
| --- | --- | --- |
| `hello` | | `{ pid, version }` |
| `getBrowserVersion` | | `{ currentVersion, updateAvailable }` |
| `listProfiles` | | profiles |
| `listTaskSpaces` | | Spaces |
| `createTaskSpace` | `name, profileId?` | `{ id, name, … }` |
| `claimTaskSpace` | `id` | `{ id, name, … }`, once the user allows it |
| `createTab` | `url` | tab |
| `listTabs` | | tabs |
| `snapshot` | `{ scope, root }` | `{ content, refs }` |
| `closeTaskSpace` | | |
| `completeTaskSpace` | | |
| `handOffTaskSpace` | | |
| `takeOverTaskSpace` | | |
| `setAgentTaskState` | `text` | Sets the status line shown under the Space in the sidebar. |
| `animationHighlightMouseToPosition` | `x, y` | Moves the Agent cursor. |

CDP over the socket. Send `{"t":"cdp","space":12,"msg":"<CDP JSON string>"}` and read back:

- `{"t":"cdp","msg":"…"}`: CDP replies and events
- `{"t":"cdpError","message":"…","code":"…"}`: a command was refused

The same `Target.*` filtering as the [CDP endpoint](#2-cdp-endpoint-per-agent-space) applies.

---

## 5. Built-in agents

Both agents use the sidebar chat. You can also run them from a terminal; with `--json` they print one event per
line.

### Qwen (local, Ollama)

```bash
node agent/tandem-qwen.mjs "How many books about space does the city library have?"
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--model` | `qwen3-vl:8b-instruct` (`TANDEM_QWEN_MODEL`) | Ollama model |
| `--steps` | `25` | The most actions before it stops |
| `--start` | `https://duckduckgo.com` | The first page, unless its plan picks a better one |
| `--space` | `qwen-HHMMSS` | Agent Space name |
| `--continue` | | Keep working in `--space` from its current page. |
| `--context` | | Earlier chat to take into account |
| `--no-plan` | | Skip the research-and-plan stage. |

| `--no-finish` | | Leave the Space with the agent for follow-ups. |
| `--close` | | Close the Space at the end instead of handing it to you. |
| `--json` | | Print events as JSON lines. |

Set `TANDEM_RECORD=FOLDER` to keep a private record of each task, one JSON line per step: the page, the action and
whether it worked. It is off by default, nothing is uploaded, and the files hold the text of the pages visited.

Qwen uses the same page reading and sign-in rules as the MCP tools, with smaller pages. It is given a screenshot when a new tab opens or the outline is nearly empty. It acts
by ref, `loc=` locator or visible text. Speed settings:

- `TANDEM_QWEN_CTX` (default `8192`)
- `TANDEM_QWEN_GPU_LAYERS` (`999` puts every layer on the GPU)

At 8k context, an 8B model fits entirely on an 8 GB GPU.

### Claude (Claude Code, headless)

```bash
node agent/tandem-claude.mjs "Find the top story on Hacker News"
```

| Option | Meaning |
| --- | --- |
| `--space` | Agent Space name |
| `--continue` | Resume this Space's Claude session. |
| `--context` | Earlier chat |
| `--model` | Claude model alias (default `sonnet`, or `TANDEM_CLAUDE_MODEL`) |
| `--json` | JSON events |

It runs `claude -p` with Tandem's MCP server as its only tools. `TANDEM_CLAUDE_BIN` points it at a different
`claude` binary.

### Event stream (`--json`)

```json
{"type":"info","text":"Working in Agent Space \"qwen-101500\"."}
{"type":"thought","text":"The search box is ref 8."}
{"type":"action","text":"fill @8 \"space\"  (3.1s)"}
{"type":"note","text":"📝 807 books found"}
{"type":"ask","text":"Signing in is your step…"}
{"type":"done","text":"The library has 807 books about space."}
{"type":"error","text":"Stale ref: @56; take a new snapshot"}
```

`ask` means the agent needs you, for example to sign in or make a choice. `done` carries the answer.

---

## 6. Sequences

A Sequence is a saved flowchart of steps that a built-in agent runs in one Agent Space. You build them in the
sidebar; they're stored in `~/.config/Tandem/sequences.json`.

```json
{
  "id": "k3x9…",
  "name": "Weekend trip ideas",
  "agent": "claude",
  "maxItems": 20,
  "schedule": { "mode": "weekdays", "time": "09:00" },
  "steps": [
    { "id": "open",   "kind": "do",  "text": "Open https://www.example.com/hotels" },
    { "id": "signed", "kind": "if",  "text": "Is someone already signed in?", "yes": "search", "no": "next" },
    { "id": "signin", "kind": "you", "text": "Sign in." },
    { "id": "search", "kind": "do",  "text": "Search for hotels in Lisbon for next weekend", "review": true },
    { "id": "hotels",   "kind": "each","text": "Open each hotel and note the price" }
  ]
}
```

Step kinds:

| Kind | What happens |
| --- | --- |
| `do` | The agent does the step. |
| `if` | The agent answers yes or no, and the run goes to `yes` or `no`. |
| `each` | Runs once for every item the previous step found, up to `maxItems` (default 20). |
| `you` | The run pauses for you. **Hand back** continues it. |

- **Where `yes` and `no` can point:** `next`, `skip`, `end` or a step id.
- **`review: true`:** the run pauses after that step until you press Continue.
- **`agent`:** `claude` or `qwen`. When Qwen can't finish a step, Claude retries it in the same Space.
- **`schedule.mode`:** `off`, `daily`, `weekdays`, `weekly` (with `day` 0–6) or `hourly` (with `hours`). A run that
  was missed by less than 12 hours still runs.

Running one from a terminal:

```bash
node agent/tandem-sequence.mjs --file seq.json --run-dir out/ --json [--step] [--agent qwen] [--previous out-old/] [--unattended]
```

- Commands on stdin: `pause`, `resume`, `step`, `continue`, `stop`.
- Besides the [agent events](#event-stream---json), it prints `{"type":"flow","flow":{…}}`. The flow carries
  `name`, `steps`, `current`, `state`, `done`, `skipped`, `failed` and `item`.

Each run writes a folder, `~/Documents/Tandem Sequences/<name>/<date time>/`, with:

| File | Contents |
| --- | --- |
| `sequence.json` | The steps as they were run |
| `steps/NN-id.json` | `{ summary, items, passed }` for each step |
| `result.json` | All step results |
| `result.csv` | The last list of items. With `--previous`, it adds a `new_since_last_run` column. |
| `summary.txt` | A plain-text summary |
| `log.jsonl` | Every event, with timestamps |

---

## 7. Command line

```
tandem-browser skill           Print the usage guide for this Tandem version
tandem-browser nodejs <<'JS'   Run a browser automation script from stdin
tandem-browser status          Show whether Tandem is running
tandem-browser open            Start Tandem if it is not running (waits up to 20 s)
tandem-browser mcp             Run the MCP server on stdio
tandem-browser cdp SPACE       Print the CDP address of an Agent Space
tandem-browser help
```

---

## 8. Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `TANDEM_MCP_SPACE` | MCP server | Default Agent Space name |
| `TANDEM_BROWSER` | MCP server | Path to the `tandem-browser` CLI |
| `TANDEM_CDP_PORT` | browser | Fixed port for the CDP endpoint (default: random) |
| `TANDEM_SDK_PATH` | CLI | Use a different harness build. |
| `TANDEM_QWEN_MODEL` | Qwen agent | Ollama model |
| `TANDEM_QWEN_CTX` | Qwen agent | Context size (default `8192`) |
| `TANDEM_QWEN_GPU_LAYERS` | Qwen agent | Ollama `num_gpu` (default `999` at 8k context or less) |
| `OLLAMA_HOST` | Qwen agent | Ollama address (default `127.0.0.1:11434`) |
| `TANDEM_CLAUDE_MODEL` | Claude agent | Model alias (default `sonnet`) |
| `TANDEM_CLAUDE_BIN` | Claude agent | Path to `claude` |

---

## 9. Files and folders

| Path | What |
| --- | --- |
| `$XDG_RUNTIME_DIR/tandem-$UID/bridge.sock` | Bridge socket (mode `600`) |
| `$XDG_RUNTIME_DIR/tandem-$UID/cdp.json` | CDP port and token (mode `600`) |
| `$XDG_RUNTIME_DIR/tandem-$UID/claude-sessions.json` | Claude session ids per Space |
| `~/.config/Tandem/` | Browser profile, `sequences.json`, settings |
| `~/.local/state/tandem-browser/` | Script harness state |
| `~/Documents/Tandem Sequences/` | Sequence run results |

---

## 10. Error codes

| Code | Meaning | What to do |
| --- | --- | --- |
| `EGO_TASK_SPACE_USER_IN_CONTROL` | The user has control of the Space. | Stop. Wait until they press Hand back, then use `takeOverTaskSpace`. |
| `EGO_TASK_SPACE_NOT_FOUND` | There's no Space with that name. | `createTaskSpace` |
| `EGO_TASK_SPACE_NAME_IN_USE` | The name is taken. | Use `useTaskSpace` or pick another name. |
| `EGO_TASK_SPACE_NOT_SELECTED` | A low-level call was made with no Space. | Select a Space first. |
| `EGO_WEB_CONTENTS_UNAVAILABLE` | The tab is gone. | Open a new page. |
| `EGO_TASK_SPACE_INACTIVE` | The Space was finished or closed. | Create a new Space. |
| `EGO_SNAPSHOT_FAILED` | The page couldn't be read, e.g. while loading. | Wait and retry. |
| `EGO_NAVIGATION_TIMEOUT` | `goto()` took too long. | Retry, or check the address. |
| `EGO_PAGE_DIALOG_OPENED` | A JavaScript dialog is open. | `acceptDialog()` or `dismissDialog()` |
| `EGO_PAGE_UNRESPONSIVE` | The page stopped responding. | `reload()` |
| `EGO_PAGE_BUDGET_REACHED` | Too many pages are open. | Close some with `page.close()`. |
| `EGO_INVALID_ARGUMENT` | Wrong arguments | See `help()`. |
| `EGO_CDP_CHANNEL_UNAVAILABLE` | The socket closed. | Reconnect. |
| `EGO_TASK_HOST_DISCONNECTED` | Tandem quit mid-call. | Restart Tandem. |
| `Stale ref: @N` | The element is gone, or was drawn anew. | Take a new snapshot. |

---

## 11. Safety model

- Agents work only in Agent Spaces. Your own Spaces are never open to the MCP server or the CDP endpoint. A script can
  ask to use one, and Tandem asks you every time. **Allow** covers all its tabs and the sites you're signed in to there.
- You can take over any Agent Space at any time. While you have it, agents are detached from its pages: they can't act,
  read them, or see their network traffic. Only **Hand back** lets them in again. CDP clients stay connected and get an
  error that says you have control.
- The bridge socket and CDP token are readable only by your user. CDP requests with an `Origin` header are refused,
  so web pages can't connect.
- The MCP tools and the built-in agents refuse to type in password and one-time-code fields, and to press "Sign in
  with …" buttons. This is checked in code, whatever the page or the task says. Sites on your own computer
  (`localhost`) are left out, so you can test your own app.
- **Auto sign-in** in the sidebar lists the sites where agents may press those buttons without asking, and use an
  account you are already signed in to. It is empty until you add a site, and an entry covers its subdomains. Agents
  can't change it. Passwords, codes and CAPTCHAs stay with you there too.
- **Saved passwords** are encrypted with a key in the system keyring. Each one says who may sign in with it: only the
  person (at first), all agents, or chosen ones. The choice is made in a system menu, which agents can't press.
- **Agent IDs** tell Tandem which agent is asking. Create one under **⚿ Passwords** and start the agent with
  `TANDEM_AGENT_KEY` set to its key (in the MCP server's `env`, or in the shell for scripts). Tandem keeps only a hash
  of the key. Without a valid key, an agent can use only the passwords that are open to all agents.
- `tandem_sign_in` works on the exact site a password was saved for (`www.` aside). A filled-in password that was not
  sent is removed before an agent gets the page.
- Scripts and CDP clients act directly on the page, so these checks don't cover them. Build the same rules into your
  own: pause for the person before signing in and before every final Submit.
- The built-in agents are told never to buy, post, send or delete, and to hand those steps to you.
- **Import logins** copies cookies from another browser on this computer only when you press it yourself.
