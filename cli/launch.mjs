// Which program starts the Tandem window: the AppImage, the Electron of a source
// checkout, or (an installed .deb) the Tandem program this command runs in.
import fs from "node:fs";
import path from "node:path";

export function launchCommand(root, { appimage = process.env.APPIMAGE, execPath = process.execPath, inElectron = Boolean(process.versions.electron) } = {}) {
  if (appimage) return { cmd: appimage, args: [] };
  const dev = path.join(root, "node_modules", ".bin", "electron");
  if (fs.existsSync(dev)) return { cmd: dev, args: [root] };
  return inElectron ? { cmd: execPath, args: [] } : null;
}
