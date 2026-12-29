// The sign-in rules every Tandem agent works under, whatever its task says:
//   - it never types into a password or code field;
//   - it presses "Sign in with Google" and the like only on sites where the person turned on
//     Auto sign-in. Pages on this computer (localhost) are the person's own and are free.
export const SIGN_IN_BUTTON = /\b(sign|log)\s?in with\b|\bcontinue with (google|apple|linkedin|facebook|microsoft|github|email)\b|accounts\.google\.com|appleid\.apple\.com/i;
const SECRET = /\b(password|passcode|one-time|verification code|security code|otp)\b/i;

// Where "Sign in with ..." leads: the person picks (or auto sign-in uses) an account there.
const PROVIDERS = ["accounts.google.com", "appleid.apple.com", "login.microsoftonline.com", "login.live.com", "github.com", "facebook.com", "linkedin.com"];
export const isProvider = (host) => PROVIDERS.some((p) => host === p || host.endsWith("." + p));

// Pages where every button is a step of signing in, such as picking an account.
export const isAccountPage = (host) => host === "accounts.google.com" || host === "appleid.apple.com";

export function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}
export const isLocal = (host) => host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]";

// Snapshot lines. After the name, Tandem marks password and one-time-code fields with the
// word password, and links to Google's and Apple's sign-in pages with the word sign-in.
const split = (line) => {
  const [quoted = "", name = ""] = /"((?:[^"\\]|\\.)*)"/.exec(line) || [];
  return { name, marks: line.replace(quoted, "").replace(/ value="[\s\S]*|\s*\[ref=[\s\S]*/, "") };
};
export function isSignInLine(line = "") {
  if (!/^\s*(button|link|menuitem|text|image)\b/.test(line)) return false;
  return / sign-in\b/.test(split(line).marks) || SIGN_IN_BUTTON.test(line);
}
export function isSecretLine(line = "") {
  if (!/^\s*(textbox|spinbutton|combobox)\b/.test(line)) return false;
  const { name, marks } = split(line);
  return / password\b/.test(marks) || SECRET.test(name);
}

// Asked of the page itself, for a CSS selector or the focused element (selector null): what
// it says, and whether it is a secret field. Looks into shadow roots and same-site frames.
export function describeElement(selector) {
  const deep = (root) => {
    let hit = null;
    try { hit = root.querySelector(selector); } catch { return null; }
    if (hit) return hit;
    for (const el of root.querySelectorAll("*")) {
      let inner = el.shadowRoot;
      if (!inner && el.tagName === "IFRAME") try { inner = el.contentDocument; } catch {}
      const found = inner && deep(inner);
      if (found) return found;
    }
    return null;
  };
  let e;
  if (selector) e = deep(document);
  else {
    e = document.activeElement;
    for (let inner; e && (inner = e.shadowRoot?.activeElement || (e.tagName === "IFRAME" && (() => { try { return e.contentDocument?.activeElement; } catch { return null; } })())); ) e = inner;
  }
  if (!e) return { label: "", secret: false, frame: false };
  let frame = false; // another site's frame: its inside cannot be seen from here
  if (e.tagName === "IFRAME") try { frame = !e.contentDocument; } catch { frame = true; }
  const secret = e.matches("input[type=password], input[autocomplete~=one-time-code]");
  const b = e.closest("a,button,[role=button],[role=link]") || e;
  const label = b === document.body ? "" : [b.innerText, b.value, b.title, b.href, b.getAttribute("aria-label"), ...[...b.querySelectorAll("img[alt]")].map((i) => i.alt)].filter((x) => typeof x === "string" && x).join(" ").slice(0, 500);
  return { label: secret ? "" : label, secret, frame };
}

export const NO_SECRETS = "Passwords and codes are typed only by the person. Ask them to do this step.";
export const noSignIn = (host) => `Signing in is the person's step on ${host}. Ask them to do it. (They can let agents press sign-in buttons there: Auto sign-in in Tandem's sidebar.)`;
