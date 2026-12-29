// Signing in is always the person's step: the Qwen agent never clicks "Sign in with
// Google" and the like, whatever the goal says.
export const SIGN_IN_BUTTON = /\b(sign|log)\s?in with\b|\bcontinue with (google|apple|linkedin|facebook|microsoft|github|email)\b|accounts\.google\.com|appleid\.apple\.com/i;

// The snapshot line of an element: role, name, ref and locator.
export function lineFor(snapshot, ref) {
  return String(snapshot || "").split("\n").find((l) => new RegExp(`\\[ref=${Number(ref)}[,\\]]`).test(l)) || "";
}

// What can be told before the click: its text, its whole snapshot line, its selector.
export function isSignInClick(a, snapshot) {
  return a.action === "click" && SIGN_IN_BUTTON.test(`${a.text || ""} ${a.ref != null ? lineFor(snapshot, a.ref) : ""} ${a.selector || ""}`);
}

// A selector does not say what the button is, so the page is asked just before the click.
export const SIGN_IN_STOP = "SIGN_IN_STEP";
export function selectorCheck(selector) {
  return `const label = await page.evaluate((sel) => {
  let e; try { e = document.querySelector(sel); } catch { return ""; }
  e = e?.closest("a,button,[role=button],[role=link]") || e;
  return e ? [e.innerText, e.value, e.title, e.href, e.getAttribute("aria-label"), ...[...e.querySelectorAll("img[alt]")].map((i) => i.alt)].filter(Boolean).join(" ") : "";
}, ${JSON.stringify(selector)});
if (${SIGN_IN_BUTTON}.test(label)) throw new Error("${SIGN_IN_STOP}");
`;
}
