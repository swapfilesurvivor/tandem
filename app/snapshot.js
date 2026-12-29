// ego.snapshot(): a compact accessibility tree of the page with numbered refs.
// Text format follows ego-lite's harness: two-space indentation under "root",
// one node per line, `role "name" [ref=N, loc=...]`.
import { EgoError } from "./state.js";

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox",
  "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab", "switch", "slider",
  "spinbutton", "treeitem", "textarea", "togglebutton", "popupbutton", "disclosuretriangle",
  "colorwell", "date", "datetime", "inputtime", "scrollbar",
]);
const CONTAINERS = new Set(["generic", "none", "presentation", "genericcontainer", "div", "section", "group"]);
const SKIP = new Set(["inlinetextbox", "linebreak"]);
const RENAME = {
  rootwebarea: "root",
  statictext: "text",
  img: "image",
  graphicsdocument: "svg_root",
  svgroot: "svg_root",
  labeltext: "label",
  iframe: "iframe",
  iframepresentational: "iframe",
};

function roleOf(node) {
  const raw = String(node.role?.value ?? "").replace(/[^A-Za-z]/g, "").toLowerCase();
  if (RENAME[raw]) return RENAME[raw];
  if (CONTAINERS.has(raw)) return raw === "group" && nameOf(node) ? "group" : "container";
  return raw || "container";
}

function nameOf(node) {
  const v = node.name?.value;
  if (v == null) return "";
  return String(v).replace(/[\s ]+/g, " ").replace(/[​-‍﻿]/g, "").trim().slice(0, 240);
}

function prop(node, name) {
  const p = (node.properties || []).find((x) => x.name === name);
  return p ? p.value?.value : undefined;
}

function quote(text) {
  return '"' + text.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

async function ensureDebugger(wc) {
  if (!wc.debugger.isAttached()) {
    try {
      wc.debugger.attach("1.3");
    } catch (e) {
      throw new EgoError(`Cannot inspect page: ${e.message}`, "EGO_WEB_CONTENTS_UNAVAILABLE");
    }
  }
  // A frame from another site (an ad, mostly) can freeze or be replaced while it is asked, and
  // then never answers. It gets a time limit, and after one miss it is left out for a while.
  return (method, params = {}, session) => {
    if (!session) return wc.debugger.sendCommand(method, params);
    if (quietUntil.get(session) > Date.now()) return Promise.reject(new Error("the frame does not answer"));
    return new Promise((resolve, reject) => {
      const giveUp = () => { quietUntil.set(session, Date.now() + 10000); done(reject)(new Error("the frame does not answer")); };
      const timer = setTimeout(giveUp, FRAME_ANSWER_MS);
      const waiting = frameWaits.get(session) || new Set();
      frameWaits.set(session, waiting.add(giveUp));
      const done = (settle) => (value) => {
        clearTimeout(timer);
        waiting.delete(giveUp);
        if (!waiting.size) frameWaits.delete(session);
        settle(value);
      };
      wc.debugger.sendCommand(method, params, session).then(done(resolve), done(reject));
    });
  };
}
const FRAME_ANSWER_MS = 2000;
const frameWaits = new Map(); // sessionId -> what to call when that frame goes away
const quietUntil = new Map(); // sessionId -> when to ask that frame again

// Frames from other sites run in their own process, each with its own CDP session.
const childSessions = new WeakMap(); // wc -> Map(frameId -> sessionId)
async function otherSiteFrames(wc, send) {
  let found = childSessions.get(wc);
  if (!found) {
    childSessions.set(wc, (found = new Map()));
    wc.debugger.on("message", (_e, method, params) => {
      if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") found.set(params.targetInfo.targetId, params.sessionId);
      if (method !== "Target.detachedFromTarget") return;
      for (const [f, s] of found) if (s === params.sessionId) found.delete(f);
      for (const giveUp of [...(frameWaits.get(params.sessionId) || [])]) giveUp();
      quietUntil.delete(params.sessionId);
    });
    wc.debugger.on("detach", () => childSessions.delete(wc));
  }
  const watch = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true };
  await send("Target.setAutoAttach", watch).catch(() => {});
  // Frames inside those frames, a few levels deep. (A page that keeps replacing its ads would never run out.)
  const asked = new Set();
  for (let level = 0; level < 5; level++) {
    const fresh = [...found.values()].filter((s) => !asked.has(s));
    if (!fresh.length) break;
    await Promise.all(fresh.map((s) => (asked.add(s), send("Target.setAutoAttach", watch, s).catch(() => {}))));
  }
  return found;
}

function collectFrames(tree, session, out = []) {
  out.push({ id: tree.frame.id, session });
  for (const c of tree.childFrames || []) collectFrames(c, session, out);
  return out;
}

// Node numbers are only unique within one session, so lookups use both.
const keyOf = (session, bid) => `${session || ""}:${bid}`;

// key -> {attrs, bounds} from one DOMSnapshot call.
function layoutIndex(snap, session, map) {
  const strings = snap.strings;
  for (const doc of snap.documents) {
    const n = doc.nodes;
    const attrsFor = (i) => {
      const a = n.attributes?.[i] || [];
      const o = {};
      for (let k = 0; k + 1 < a.length; k += 2) o[strings[a[k]]] = strings[a[k + 1]];
      return o;
    };
    const boundsByNode = new Map();
    doc.layout.nodeIndex.forEach((ni, li) => {
      const b = doc.layout.bounds[li];
      const prev = boundsByNode.get(ni);
      if (!prev) boundsByNode.set(ni, b);
      else {
        // text nodes can have several boxes; keep their union
        const x = Math.min(prev[0], b[0]);
        const y = Math.min(prev[1], b[1]);
        const r = Math.max(prev[0] + prev[2], b[0] + b[2]);
        const btm = Math.max(prev[1] + prev[3], b[1] + b[3]);
        boundsByNode.set(ni, [x, y, r - x, btm - y]);
      }
    });
    (n.backendNodeId || []).forEach((bid, i) => {
      map.set(keyOf(session, bid), { attrs: attrsFor(i), bounds: boundsByNode.get(i) || null, nodeName: strings[n.nodeName?.[i]], parent: n.backendNodeId[n.parentIndex?.[i]] });
    });
  }
  return map;
}

export async function takeSnapshot(wc, options = {}) {
  const send = await ensureDebugger(wc);
  const scope = options.scope || "full_page";
  const interactiveOnly = Boolean(options.interactiveOnly);
  const markOffScreen = Boolean(options.markOffScreen); // see agent/page-view.mjs
  const wantLoc = Boolean(options.includeStableLocator);
  const maxLen = Number(options.maxResultLength) || 0;

  const { frameTree } = await send("Page.getFrameTree");
  const frames = collectFrames(frameTree);
  const sessions = [undefined];
  // All at once, so several frozen frames cost one time limit, not one each.
  await Promise.all([...(await otherSiteFrames(wc, send)).values()].map(async (session) => {
    try {
      const { frameTree: tree } = await send("Page.getFrameTree", {}, session);
      frames.push(...collectFrames(tree, session));
      sessions.push(session);
    } catch {} // the frame went away or is frozen
  }));
  const rootIds = new Set([frameTree.frame.id]);
  for (const f of frames) if (f.session && !rootIds.has(f.session)) { rootIds.add(f.session); f.top = true; }
  const mainFrameId = frameTree.frame.id;

  // Accessibility trees: the main frame plus every child frame.
  const trees = new Map(); // frameId -> {nodes: Map, root}
  for (const f of frames) {
    try {
      const { nodes } = await send("Accessibility.getFullAXTree", f.id === mainFrameId || f.top ? {} : { frameId: f.id }, f.session);
      const byId = new Map(nodes.map((nd) => [nd.nodeId, nd]));
      const root = nodes.find((nd) => !nd.parentId || !byId.has(nd.parentId));
      if (root) trees.set(f.id, { nodes: byId, root, list: nodes, session: f.session });
    } catch {
      // the frame went away meanwhile
    }
  }
  if (!trees.has(mainFrameId)) throw new EgoError("Page has no accessibility tree yet", "EGO_SNAPSHOT_FAILED");

  // Where child frames hang in their parent: the iframe element's backend node.
  const frameOwner = new Map(); // key of the <iframe> element -> frameId
  for (const f of frames) {
    if (f.id === mainFrameId || !trees.has(f.id)) continue;
    // The element is in the frame's own session, or for a session's top frame in another.
    for (const s of f.top ? sessions.filter((x) => x !== f.session) : [f.session]) {
      try {
        const { backendNodeId } = await send("DOM.getFrameOwner", { frameId: f.id }, s);
        frameOwner.set(keyOf(s, backendNodeId), f.id);
        break;
      } catch {}
    }
  }

  const layout = new Map();
  let viewport = null;
  for (const s of sessions) {
    try {
      layoutIndex(await send("DOMSnapshot.captureSnapshot", { computedStyles: [] }, s), s, layout);
    } catch {}
  }
  if (scope === "only_within_viewport" || markOffScreen) {
    const m = await send("Page.getLayoutMetrics");
    const v = m.cssVisualViewport || m.visualViewport;
    viewport = { x: v.pageX, y: v.pageY, w: v.clientWidth, h: v.clientHeight };
  }

  // Role+name counts across the whole page, for unique role locators.
  const roleNameCount = new Map();
  const idCount = new Map();
  const hrefCount = new Map();
  for (const [, t] of trees) {
    for (const nd of t.list) {
      if (nd.ignored) continue;
      const k = roleOf(nd) + "\u0000" + nameOf(nd);
      roleNameCount.set(k, (roleNameCount.get(k) || 0) + 1);
    }
  }
  for (const [, info] of layout) {
    if (info.attrs.id) idCount.set(info.attrs.id, (idCount.get(info.attrs.id) || 0) + 1);
    if (info.nodeName === "A" && info.attrs.href) hrefCount.set(info.attrs.href, (hrefCount.get(info.attrs.href) || 0) + 1);
  }

  const inViewport = (session, bid) => {
    if (!viewport || session) return true; // positions in other-site frames are relative to the frame
    const b = layout.get(keyOf(session, bid))?.bounds;
    if (!b) return false;
    return b[0] < viewport.x + viewport.w && b[0] + b[2] > viewport.x && b[1] < viewport.y + viewport.h && b[1] + b[3] > viewport.y && (b[2] > 0 || b[3] > 0);
  };

  // A frame's own positions are relative to the frame, so its lines go by the frame's.
  const frameOn = new Map([[mainFrameId, true]]);
  const isOn = (frameId, session, bid) => (frameId === mainFrameId ? inViewport(session, bid) : frameOn.get(frameId) !== false);

  const refs = [];
  let nextRef = 1;

  function locatorFor(role, name, bid) {
    const info = layout.get(keyOf(undefined, bid));
    const id = info?.attrs?.id;
    if (id && idCount.get(id) === 1 && /^[A-Za-z][\w-]*$/.test(id)) return `css:#${id}`;
    if (name && roleNameCount.get(role + "\u0000" + name) === 1 && !/[\]\n]/.test(name)) {
      return `role:${role}[name=${quote(name)}]`;
    }
    const href = info?.attrs?.href;
    if (role === "link" && href && hrefCount.get(href) === 1 && !/[\s\]]/.test(href)) return `href:${href}`;
    return null;
  }

  // Build an output tree: {text, children}. Returns [] when the node prints nothing.
  function build(frameId, nd, parentName = "") {
    const tree = trees.get(frameId);
    const role = roleOf(nd);
    const rawRole = String(nd.role?.value ?? "").toLowerCase();
    if (SKIP.has(rawRole)) return [];
    const childNodes = (nd.childIds || []).map((id) => tree.nodes.get(id)).filter(Boolean);
    const name = nameOf(nd);
    const bid = nd.backendDOMNodeId;

    let children = [];
    const hostKey = keyOf(tree.session, bid);
    const isFrameHost = bid != null && frameOwner.has(hostKey);
    if (isFrameHost) {
      const childFrame = frameOwner.get(hostKey);
      if (markOffScreen) frameOn.set(childFrame, isOn(frameId, tree.session, bid));
      const ct = trees.get(childFrame);
      for (const c of (ct.root.childIds || []).map((id) => ct.nodes.get(id)).filter(Boolean)) {
        children.push(...build(childFrame, c, name));
      }
    }
    for (const c of childNodes) children.push(...build(frameId, c, name));

    if (nd.ignored) return children; // promote children of ignored nodes
    if (role === "root" && frameId !== mainFrameId) return children;

    const interactive = INTERACTIVE.has(role) || (prop(nd, "editable") && role !== "root" && role !== "container");
    const on = role === "root" || (markOffScreen ? isOn(frameId, tree.session, bid) : inViewport(tree.session, bid));
    const visible = on || markOffScreen;

    if (role === "text") {
      if (!name || !visible) return [];
      if (parentName && parentName.includes(name)) return []; // repeated by the parent's name
      return interactiveOnly ? [] : [{ text: `text ${quote(name)}`, on, children: [] }];
    }

    if (!visible && children.length === 0) return [];
    if (!interactive && interactiveOnly && role !== "root") return children;

    let line = role;
    if (name) line += " " + quote(name);
    const level = prop(nd, "level");
    if (role === "heading" && level) line += ` level=${level}`;
    const checked = prop(nd, "checked");
    if (checked !== undefined && checked !== "false" && checked !== false) line += ` checked=${checked}`;
    if (prop(nd, "expanded") !== undefined) line += ` expanded=${prop(nd, "expanded")}`;
    if (prop(nd, "disabled")) line += " disabled";
    const attrs = layout.get(hostKey)?.attrs;
    const secret = attrs?.type?.toLowerCase() === "password";
    if (secret || /\bone-time-code\b/.test(attrs?.autocomplete || "")) line += " password";
    if (/^https:\/\/(accounts\.google|appleid\.apple)\.com\//.test(attrs?.href || "")) line += " sign-in";
    const value = nd.value?.value;
    if (interactive && value != null && String(value) !== "" && String(value) !== name) {
      line += ` value=${quote(secret ? "••••••••" : String(value).slice(0, 200))}`; // not how long it is either
    }

    if (interactive && visible && bid != null) {
      const refId = nextRef++;
      const ref = { refId, backendNodeId: bid, role, name };
      if (frameId !== mainFrameId) ref.frameId = frameId;
      const loc = wantLoc && frameId === mainFrameId ? locatorFor(role, name, bid) : null;
      if (loc) ref.loc = loc;
      refs.push(ref);
      line += ` [ref=${refId}${loc ? `, loc=${loc}` : ""}]`;
    }
    return [{ text: line, on, children }];
  }

  let roots;
  if (scope === "subtree") {
    const rootBid = Number(options.root);
    if (!Number.isFinite(rootBid)) throw new EgoError("subtree scope needs a root backendNodeId", "EGO_INVALID_ARGUMENT");
    const matches = [];
    const collect = (bid) => { for (const [fid, t] of trees) for (const nd of t.list) if (nd.backendDOMNodeId === bid) matches.push([fid, nd]); };
    collect(rootBid);
    // nearest: the icon or text inside a button has no node of its own; take the button.
    if (options.nearest && !matches.length) {
      const inside = [...layout].find(([key]) => key.endsWith(`:${rootBid}`));
      const session = inside?.[0].slice(0, inside[0].lastIndexOf(":"));
      for (let up = inside?.[1].parent; up != null && !matches.length; up = layout.get(keyOf(session, up))?.parent) collect(up);
    }
    if (matches.length === 0) throw new EgoError(`No node with backendNodeId ${rootBid}`, "EGO_SNAPSHOT_FAILED");
    if (new Set(matches.map((m) => m[0])).size > 1) throw new EgoError(`backendNodeId ${rootBid} is ambiguous across frames`, "EGO_SNAPSHOT_FAILED");
    roots = build(matches[0][0], matches[0][1]);
  } else {
    roots = build(mainFrameId, trees.get(mainFrameId).root);
  }

  const lines = [];
  const render = (nodes, depth) => {
    for (const n of nodes) {
      lines.push((n.on || !markOffScreen ? "" : "\u2063") + "  ".repeat(depth) + n.text);
      render(n.children, depth + 1);
    }
  };
  render(roots, 0);
  let content = lines.join("\n");
  if (maxLen > 0 && content.length > maxLen) {
    const cut = content.lastIndexOf("\n", maxLen);
    content = content.slice(0, cut > 0 ? cut : maxLen) + "\n… (truncated)";
    const shown = new Set([...content.matchAll(/\[ref=(\d+)/g)].map((m) => Number(m[1])));
    return { content, refs: refs.filter((r) => shown.has(r.refId)) };
  }
  return { content, refs };
}
