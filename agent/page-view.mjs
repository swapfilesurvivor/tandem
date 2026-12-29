// What an agent gets to read of a page. A snapshot covers the whole page, one element per
// line; lines outside the window start with OFF. From it this makes the part to show now
// (what is on screen), what an action changed, the next part, and search results.
export const OFF = "\u2063"; // an invisible character no page uses at the start of a line

// Lines that only say "something is in here" are left out, and what they hold moves up.
const EMPTY = /^\s*(container|paragraph|insertion|deletion|emphasis|strong|generic|none)\s*$|^\[p\d+ /;

export function parse(content) {
  const lines = [];
  const kept = []; // the depths of the kept lines that the current one is in
  for (const raw of String(content || "").split("\n")) {
    const off = raw.startsWith(OFF);
    const line = off ? raw.slice(1) : raw;
    const depth = line.search(/\S/);
    if (depth < 0) continue;
    while (kept.length && kept.at(-1) >= depth) kept.pop();
    if (EMPTY.test(line)) continue;
    const text = "  ".repeat(kept.length) + line.slice(depth);
    kept.push(depth);
    const m = /^\s*(\w+)(?: "((?:[^"\\]|\\.)*)")?/.exec(text) || [];
    lines.push({ text, off, role: m[1] || "", name: m[2] || "", ref: Number(/\[ref=(\d+)[,\]]/.exec(text)?.[1]) || null });
  }
  return lines;
}

const size = (lines) => lines.reduce((n, l) => n + l.text.length + 1, 0);
const textOf = (lines) => lines.map((l) => l.text).join("\n");
const bare = (l) => l.text.replace(/\s*\[ref=.*$/, "").trim();

// As many of the lines as fit.
function fit(lines, max) {
  let n = 0;
  let i = 0;
  while (i < lines.length && (n += lines[i].text.length + 1) <= max) i++;
  return lines.slice(0, Math.max(i, 1));
}

// Where "the next part" begins: after the largest run of lines just shown. A fixed header or
// a dialog is also on screen, but sits elsewhere in the page's order.
function lastOfMain(lines, shown) {
  let best = { n: 0, end: 0 };
  let run = { n: 0, end: -10 };
  lines.forEach((l, i) => {
    if (!shown.has(l)) return;
    run = i - run.end <= 5 ? { n: run.n + 1, end: i } : { n: 1, end: i };
    if (run.n >= best.n) best = run;
  });
  return best.end;
}

// {text, cursor}: a short page whole, a long one as far as it is on screen. When little is on
// screen (a small window, a big picture), what comes right after it is added, up to `least`.
export function show(lines, { max = 12000, whole = 8000, least = 3000, full = false } = {}) {
  const all = full || size(lines) <= Math.min(whole, max);
  const picked = all ? lines : lines.filter((l) => !l.off);
  let shown = fit(picked.length ? picked : lines, max);
  if (size(shown) < least) {
    const set = new Set(shown);
    for (let i = lastOfMain(lines, set) + 1, n = size(shown); i < lines.length && (n += lines[i].text.length + 1) <= least; i++) set.add(lines[i]);
    shown = lines.filter((l) => set.has(l));
  }
  const cursor = lastOfMain(lines, new Set(shown));
  const hidden = lines.length - shown.length;
  return { text: textOf(shown), cursor: { at: cursor, line: lines[cursor] ? bare(lines[cursor]) : "" }, hidden, onScreen: !all };
}

// The part after `cursor`, in a page that may have moved a little since.
export function next(lines, cursor, { max = 12000 } = {}) {
  let at = Math.min(cursor?.at ?? -1, lines.length - 1);
  if (cursor?.line && (!lines[at] || bare(lines[at]) !== cursor.line)) {
    const same = lines.map((l, i) => i).filter((i) => bare(lines[i]) === cursor.line);
    if (same.length) at = same.reduce((a, b) => (Math.abs(b - at) < Math.abs(a - at) ? b : a));
  }
  const rest = lines.slice(at + 1);
  if (!rest.length) return { text: "", cursor, left: 0 };
  const part = fit(rest, max);
  const end = at + part.length;
  return { text: textOf(part), cursor: { at: end, line: bare(lines[end]) }, left: lines.length - 1 - end };
}

// Lines that hold the words, each with the heading it stands under.
export function find(lines, query, { max = 30 } = {}) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { found: [], total: 0 };
  const words = q.split(/\s+/);
  const has = (test) => {
    let heading = "";
    const out = [];
    for (const l of lines) {
      if (test(l.text.toLowerCase())) out.push(l.text.trim() + (heading && l.role !== "heading" ? `   (under "${heading}")` : ""));
      if (l.role === "heading") heading = l.name.slice(0, 60);
    }
    return out;
  };
  const exact = has((t) => t.includes(q));
  const all = exact.length ? exact : has((t) => words.every((w) => t.includes(w)));
  return { found: all.slice(0, max), total: all.length };
}

// What an action did to a page: {appeared: [...], changed: [...], gone: n, replaced}.
// By role and name; numbers are left out, since a redraw gives an element a new one.
export function diff(before, after) {
  const index = (lines) => {
    const map = new Map();
    for (const l of lines) {
      if (!l.name) continue;
      const key = `${l.role} ${l.name}`;
      if (!map.has(key)) map.set(key, l);
    }
    return map;
  };
  const [old, now] = [index(before), index(after)];
  const fresh = [...now].filter(([k]) => !old.has(k)).map(([, l]) => l);
  const gone = [...old.keys()].filter((k) => !now.has(k)).length;
  const changed = [...now].filter(([k, l]) => old.has(k) && bare(old.get(k)) !== bare(l)).map(([, l]) => l);
  // What can be acted on first: a menu's options matter more than its texts.
  const order = [...fresh.filter((l) => l.ref), ...fresh.filter((l) => !l.ref)];
  return {
    appeared: order.slice(0, 15).map((l) => l.text.trim().slice(0, 200)),
    more: Math.max(0, order.length - 15),
    changed: changed.slice(0, 5).map((l) => l.text.trim().slice(0, 200)),
    gone,
    replaced: fresh.length > 40 && fresh.length > now.size * 0.7,
  };
}
