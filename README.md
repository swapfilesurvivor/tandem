# Tandem

A Linux browser where you and your AI agents browse side by side.

Each agent works in its own **Space**: a separate set of tabs that never takes
over yours. You can watch an agent work, **take over** at any moment, and hand
it back. Spaces use **profiles**, so an agent can use the sites you are signed
in to (in the profile you choose) without you sharing a password.

Tandem speaks the same agent interface as [ego lite](https://github.com/citrolabs/ego-lite),
which ships for macOS and Windows only, and bundles ego lite's open-source agent
harness. Agents drive Tandem with the `tandem-browser` command and its Skill.

![Qwen, a local model, researches a question, plans, reads Wikipedia and checks the answer on YC's own site, all in its own Agent Space](docs/demo.gif)

*Above, at 5× speed: the built-in Qwen agent gets "Who founded Y Combinator and who is its president?". It searches, writes a plan, reads Wikipedia, checks YC's own site and answers, in its own Space next to yours.*

## Install

Download `Tandem-<version>-x86_64.AppImage` from Releases, then:

```bash
chmod +x Tandem-*.AppImage
./Tandem-*.AppImage
```

On first launch Tandem adds the `tandem-browser` command to `~/.local/bin`
and installs the agent Skill into `~/.agents/skills/tandem-browser` (and
`~/.claude/skills/tandem-browser` when Claude Code is installed). It never
overwrites a copy you installed yourself.

## Use it with an agent

Tell your agent (Claude Code, Codex, ...) to use the tandem-browser skill, or
paste:

```
Use tandem-browser for browser tasks. Run `tandem-browser skill` first.
```

A script the agent runs looks like this:

```bash
tandem-browser nodejs <<'JS'
const task = await createTaskSpace('research')
const page = task.page('p1')
await page.goto('https://en.wikipedia.org')
console.log(await page.snapshot())
JS
```

## Connect any agent: MCP

Any MCP client can browse in Tandem: Claude Code, the Claude app, Cursor,
VS Code, Codex, the OpenAI Agents SDK. Each client gets its own Agent Space.

```bash
claude mcp add tandem -- tandem-browser mcp
```

For other clients, add a stdio server with the command `tandem-browser` and the
argument `mcp`. The tools are `tandem_open`, `tandem_snapshot`, `tandem_find`,
`tandem_more`, `tandem_click`, `tandem_fill`, `tandem_select`, `tandem_upload`,
`tandem_press`, `tandem_scroll`, `tandem_back`, `tandem_read`,
`tandem_screenshot`, `tandem_new_tab`, `tandem_switch_tab`, `tandem_ask_person`,
`tandem_finish` and `tandem_cdp_url`. Set `TANDEM_MCP_SPACE` to choose the
Space's name.

After each action the agent gets what changed and what is on screen, not the
whole page again, so long pages stay cheap to work with. `tandem_find` searches
the whole page and `tandem_more` reads on. When a click opens a new tab, the
agent is moved to it.

Full reference for every interface (MCP, CDP, scripts, the bridge socket, the
built-in agents and Sequences): [docs/API.md](docs/API.md).

## Connect any agent: CDP (Playwright)

Every Agent Space has its own Chrome DevTools Protocol address. Playwright,
browser-use, Stagehand and other CDP tools see an ordinary Chrome that holds
only that Space's tabs:

```bash
tandem-browser cdp research     # prints http://127.0.0.1:PORT/TOKEN/research/
```

```js
const browser = await chromium.connectOverCDP(url);
const page = browser.contexts()[0].pages()[0];
```

Create the Space first (with the MCP server or a `tandem-browser` script). Only
Agent Spaces have an address; yours never do. The token in the address changes
each time Tandem starts and is kept in `$XDG_RUNTIME_DIR/tandem-$UID/cdp.json`
(readable only by you). Requests from web pages are refused. Set
`TANDEM_CDP_PORT` for a fixed port.

## Built-in agents: Claude or Qwen

The sidebar has an **Agent** chat. Type a task ("find the founding year of
Y Combinator on Wikipedia") and the agent opens its own Agent Space and works
there while you watch. A **Claude | Qwen** switch next to Send picks the agent
for a new task; a chat keeps the agent it started with.

**Claude** (the default) runs through [Claude Code](https://claude.com/claude-code)
and your own Claude sign-in and plan. It drives the Space through Tandem's MCP
server and is given only the Tandem browser tools: no shell, no files, none of
your other MCP servers. Follow-ups continue the same Claude conversation. It
uses the Sonnet model; set `TANDEM_CLAUDE_MODEL` to change it. From a terminal:

```bash
agent/tandem-claude.mjs "open Hacker News and tell me the top story"
```

**Qwen** runs entirely on your computer: Qwen 3 VL 8B through
[Ollama](https://ollama.com). It is slower and makes more mistakes, but nothing
but its web searches leaves your machine.

With either agent, its thoughts and actions stream into the chat and its answer
lands there too. Send a follow-up to keep going in the same Space.

Before it acts, Qwen researches the task: it writes a Google search, reads the
results (and Google's AI overview when there is one) in a short-lived tab of its
Space, and turns them into a step-by-step plan shown in the chat. It follows the
plan one step at a time, can search again mid-task, and makes a new plan when
stuck. Use `--no-plan` to skip this.

Needs Ollama running with the model pulled:

```bash
ollama pull qwen3-vl:8b-instruct
```

The same agent runs from a terminal:

```bash
agent/tandem-qwen.mjs "search Wikipedia for Y Combinator and tell me who founded it"
```

Options: `--model`, `--steps` (default 25), `--start <url>`, `--close`, `--no-plan`.

What it can do: open pages, click (by element, by visible text or by CSS
selector), type and press keys, scroll, go back, read a page's text or the HTML
of one part, search the web, and take a screenshot when the text is not
enough. When a click opens a new tab (a sign-in page, a popup) it follows it,
and it knows which tab opened which. If an element's number goes stale on a
page that keeps redrawing, it finds the element again by its role and name. It stops and
asks you before passwords, payments, buying, posting, sending or deleting.
An orange agent cursor shows where it points; your own mouse never moves.

## Sequences: jobs that run themselves

A **Sequence** is a job written as a flowchart of plain-English steps that
Claude runs from start to finish in its own Agent Space, deciding the clicks
itself. Make one with **+ New sequence** in the sidebar. Each box is one of:

- **Do**: one step, such as "Search for hotels in Lisbon for next weekend".
- **For each**: repeats a step for every item the last list-making step found,
  such as "open each hotel and note the price" (up to 20 items).
- **You do this**: a step for you, such as signing in. The run pauses and
  shows the step as instructions; press Take over, do it, and Hand back to
  continue. Claude never types passwords.
- **Check**: a yes/no decision with its own exits: next step, skip the next
  step, end, or jump to any step. That lets a sequence branch and loop back,
  like a decision tree.

Tick **Ask me before continuing** on a box to pause there and check its result.
Press **Run**, or **Run step by step** to approve each step. While it runs, the
live flow above the chat shows which box it is on, with Pause, Step and
Continue. Claude stops only for passwords, payments, or sending, posting and
deleting.

Give a sequence a **schedule** (every day, every weekday, every week or every
few hours) and it runs in the background while Tandem is open. A run missed
while Tandem was closed happens when you open it, if less than 12 hours late.
Each run marks the rows that are new since the last good run
(`new_since_last_run` in the table), and you get a notification when it
finishes. The editor lists past runs.

Each run saves its results to `Documents/Tandem Sequences/<name>/<date time>/`:
`summary.txt`, `result.csv` (the last list, as a table), `result.json`, one file
per step and a log. From a terminal:

```bash
agent/tandem-sequence.mjs --file my-sequence.json --run-dir ./run1
```

## Import logins (Google and others)

Google refuses to sign in inside Electron-based browsers, Tandem included. Sign
in with Chrome, Chromium, Brave or Edge instead, then use **⇩ Import logins**
in the sidebar: pick the browser profile and the sites (google.com,
youtube.com by default), and Tandem copies those logins into the profile of the
Space you are looking at. It reads the browser's cookie file on your computer
and unlocks it with the browser's key from your system keyring; nothing leaves
your computer. Spaces in that profile, Agent Spaces included, can use the
logins.

## Auto sign-in

Agents never press "Sign in with Google" and similar buttons: they stop and
hand that step to you. To let them do it on a site you choose, open it, click
**✓ Auto sign-in** in the sidebar and press **Allow**. On those sites, agents may
press the sign-in buttons and use an account you are already signed in to. The
list is empty until you add a site, an entry covers its subdomains, and only you
can change it. Passwords, codes and CAPTCHAs always stay with you.

## Saved passwords

When you sign in somewhere, Tandem asks whether to save the password. Next time,
click **⚿** next to the address and pick the username. You can also add, show and
delete passwords under **⚿ Passwords** in the sidebar.

Sites, usernames and passwords are kept in one encrypted file on your computer.
Its key is in your system keyring (GNOME Keyring or KWallet). Without a keyring,
Tandem does not save passwords. They are kept for `https` sites and for apps on
your own computer.

**Letting agents sign in.** Every password starts as **Only me**. Click that button
to choose **All agents** or just some of them. Those agents can then sign in on that
site: Tandem fills in the password and sends the form, and the agent is told how it
went, not what the password is. Codes and CAPTCHAs still come to you.

Claude and Qwen in Tandem's sidebar are in the list already. For an agent you start
yourself, create an **Agent ID** in the same window and start the agent with its key:

```json
{ "mcpServers": { "tandem": { "command": "tandem-browser", "args": ["mcp"],
  "env": { "TANDEM_AGENT_KEY": "tandem_..." } } } }
```

What this does not protect against: another program running under your own user
account can ask the keyring too, as with other browsers. And an agent that runs its
own scripts on a page (through CDP or `tandem-browser nodejs`) could read what is
typed there, so only let agents you trust sign in.

## What the sign-in rules cover

These checks cover the MCP tools and the built-in agents. A script or a CDP
client acts directly on the page.

## Site permissions

When a site asks for your location, notifications, camera, microphone and the like,
press **Always allow** or **Always block** and it isn't asked again, in your Spaces
or in an agent's. While an agent works, location and notifications get a no by
themselves, so to let an agent's pages have one, add the site under
**◉ Permissions** (or press Always allow when it asks in your own tab). **◉ Permissions**
in the sidebar lists what you decided, where you can change or remove it, or add a
site. An entry covers its subdomains. **Allow** and **Deny** count only once. Agents
can't change this list.

Allowing location answers the question, so nothing waits. In this build a site
still gets no actual position, because there is no location service.

## Site storage

Some sites ask for storage access, for example Google when it is embedded in
another page and wants to keep you signed in. Click **Always allow** on the
prompt, or add sites under **Site storage** in the sidebar, and they get it
without asking from then on. An entry covers its subdomains (`google.com`
covers `accounts.google.com`). The list is saved in Tandem's settings.
While an agent is driving, sites that are not on the list are refused without
asking, so an ad cannot stop its work.

## How it works

```
agent ──> tandem-browser (Node) ──> ego-browser harness ──> globalThis.ego
                                                              │ local socket
Tandem (Electron/Chromium) <── bridge: task spaces, snapshots, filtered CDP
```

- `app/main.js`: the browser window, Spaces, tabs, profiles, permission prompts.
- `app/bridge.js`: serves ego's native bindings on a local socket
  (`$XDG_RUNTIME_DIR/tandem-<uid>/bridge.sock`, mode 0600) and a CDP channel
  filtered so an agent only sees the tabs of Spaces it owns. Browser-wide
  methods that could reach your tabs (for example browser-level auto-attach)
  are refused.
- `app/snapshot.js`: the accessibility snapshot with numbered refs and stable
  locators.
- `agent/tandem.mjs` and `agent/actions.mjs`: how an agent acts and what it is
  told, shared by the MCP server and the built-in Qwen agent. `page-view.mjs`
  picks what to show of a page, `sign-in-guard.mjs` holds the sign-in rules.
- `cli/tandem-browser.mjs`: the agent command; `sdk/` is the bundled harness.

## Safety

- Agents only reach Spaces they created. To use one of yours they have to ask,
  every time, and they can never close it.
- While an agent works, pages that ask for your location, notifications or
  storage access get a no (storage: unless you listed the site). Any other
  permission prompt (camera, microphone, ...) pauses the agent and asks you.
  What you decided for a site with **Always allow** or **Always block** comes
  first.
- While you have control of a Space, agents see nothing of it and every command
  fails. Only your Hand back lets them in again.
- Nothing listens on the network: the bridge is a user-only Unix socket. The
  Chromium debugging port is bound to 127.0.0.1.

## Report a bug

**Report a bug** at the top of the sidebar takes a picture of the window and shows
it to you. **Write email** then opens a Gmail message with the picture and details
filled in. Nothing is sent until you press Send. The address you enter is kept on
your computer only.

## Develop

```bash
npm install
npm run build:sdk    # bundle the ego-browser harness from ../_ref/ego-lite
npm start            # run Tandem
npm run dist         # build the AppImage into dist/
```

## Not yet

- Agent Spaces do not survive a browser restart.
- Puppeteer 22+ over CDP (it expects Chrome's "tab" targets). Playwright works.

## License

MIT. See LICENSE and THIRD_PARTY_NOTICES.md.
