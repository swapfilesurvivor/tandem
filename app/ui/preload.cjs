const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tandem", {
  ready: () => ipcRenderer.invoke("ui:ready"),
  onState: (fn) => ipcRenderer.on("state", (_e, s) => fn(s)),
  onFocusUrl: (fn) => ipcRenderer.on("focus-url", () => fn()),
  ask: (channel, payload) => (typeof channel === "string" && channel.startsWith("ui:") ? ipcRenderer.invoke(channel, payload) : Promise.reject(new Error("bad channel"))),
  send: (channel, payload) => {
    if (typeof channel === "string" && channel.startsWith("ui:")) ipcRenderer.send(channel, payload);
  },
});
