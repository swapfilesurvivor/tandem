// Electron pages have no prompt(). Ask Tandem and wait for the answer, as a browser does.
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.executeInMainWorld({
  func: (ask) => { window.prompt = function prompt(message = "", value = "") { return ask(String(message), String(value)); }; },
  args: [(message, value) => ipcRenderer.sendSync("page:prompt", message, value)],
});
