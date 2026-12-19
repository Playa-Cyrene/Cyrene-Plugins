/**
 * 昔涟 · 桌宠设置面板 preload
 *
 * 只暴露四个动作：读配置 / 写配置 / 触发操作 / 订阅外部变更。
 * 页面拿不到 require、拿不到 Node。
 */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const PREFIX = "plugin:cyrene-pet-live:";

contextBridge.exposeInMainWorld("petSettings", {
  getConfig() {
    return ipcRenderer.invoke(PREFIX + "get-config");
  },

  update(patch) {
    return ipcRenderer.invoke(PREFIX + "update-config", patch);
  },

  action(name) {
    return ipcRenderer.invoke(PREFIX + "action", name);
  },

  /** 外部（对话里的工具）改了大小，面板跟着同步 */
  onConfigChange(handler) {
    if (typeof handler !== "function") return;
    ipcRenderer.on(PREFIX + "config-changed", (_event, payload) => {
      try {
        handler(payload);
      } catch {
        /* 忽略 */
      }
    });
  },
});
