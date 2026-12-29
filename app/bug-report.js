// "Report a bug": a picture of the window and a few words, as an email the person sends.
// Nothing leaves the computer until they press Send in their own Gmail.
import { clipboard, ClipboardItem } from "electron";
import os from "node:os";

const GMAIL = process.env.TANDEM_MAIL_URL || "https://mail.google.com/mail/?view=cm&fs=1"; // the variable is for tests
const WAIT_MS = 180000; // they may have to sign in first

// The sidebar and the page are separate pictures; ui.js puts them together for the preview.
export async function takeSnap(win, tab, version) {
  const [ui, page] = await Promise.all([win.webContents.capturePage(), tab?.wc.capturePage().catch(() => null)]);
  const address = /^https?:/.test(tab?.wc.getURL() || "") ? new URL(tab.wc.getURL()) : null;
  return {
    ui: ui.toDataURL(),
    page: page && !page.isEmpty() ? page.toDataURL() : null,
    bounds: tab?.view.getBounds(),
    width: win.getContentSize()[0],
    details: [
      `Tandem ${version}, Electron ${process.versions.electron}, ${os.type()} ${os.release()}, ${process.env.XDG_SESSION_TYPE || "unknown display"}`,
      ...(address ? [`Page: ${address.origin}${address.pathname}`] : []), // what follows "?" can hold secrets
    ].join("\n"),
  };
}

// Opens a new message with everything filled in. Resolves to whether the picture was put in.
export async function writeMail({ to, text, picture }, openTab) {
  const wc = openTab(`${GMAIL}&to=${encodeURIComponent(to)}&su=${encodeURIComponent("Tandem bug report")}`).wc;
  const site = new URL(GMAIL).origin;
  const png = new Blob([Buffer.from(picture.split(",")[1], "base64")], { type: "image/png" });
  await clipboard.write([new ClipboardItem({ "image/png": png })]); // stays there, so Ctrl+V works too
  for (const end = Date.now() + WAIT_MS; Date.now() < end; await new Promise((r) => setTimeout(r, 400))) {
    if (wc.isDestroyed()) return false;
    if (!wc.getURL().startsWith(site) || wc.isLoading()) continue;
    const ready = await wc
      .executeJavaScript(`(() => { const body = document.querySelector('div[g_editable="true"]'); body?.focus(); return !!body && document.activeElement === body; })()`)
      .catch(() => false);
    if (!ready) continue;
    await wc.insertText(`${text}\n\n`);
    wc.paste();
    return true;
  }
  return false;
}
