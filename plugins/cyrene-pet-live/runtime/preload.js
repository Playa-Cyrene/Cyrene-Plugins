/**
 * 昔涟 · 桌宠 preload
 *
 * 只暴露一条窄通道给页面：收气泡 / 收动作 / 拖窗 / 回报日志。
 * 页面拿不到 require、拿不到 Node，也开不了新窗口。
 *
 * 所有通道都带插件前缀：plugin:cyrene-pet-live:*
 */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

const PREFIX = "plugin:cyrene-pet-live:";

function argValue(name, fallback) {
  try {
    const hit = process.argv.find((item) => item.startsWith(`--${name}=`));
    if (!hit) return fallback;
    return hit.slice(name.length + 3);
  } catch {
    return fallback;
  }
}

function subscribe(name, handler) {
  if (typeof handler !== "function") return;
  ipcRenderer.on(PREFIX + name, (_event, payload) => {
    try {
      handler(payload);
    } catch {
      /* 页面自己的错，别炸通道 */
    }
  });
}

contextBridge.exposeInMainWorld("cyrenePet", {
  /** 人物高度占比（主进程用 additionalArguments 传进来） */
  personRatio: (() => {
    const n = Number(argValue("cyrene-pet-ratio", "0.98"));
    return Number.isFinite(n) && n > 0.1 && n <= 1 ? n : 0.98;
  })(),

  /** 模型本体缩放（1 = 自适应铺满） */
  modelZoom: (() => {
    const n = Number(argValue("cyrene-pet-zoom", "1"));
    return Number.isFinite(n) && n > 0.1 && n <= 3 ? n : 1;
  })(),

  /** 订阅「说一句话」：{ text, ms, mood } */
  onSay(handler) {
    subscribe("say", handler);
  },

  /** 订阅「播一个动作」：{ name } */
  onPlay(handler) {
    subscribe("play", handler);
  },

  /** 订阅「穿透模式变了」：{ on } */
  onClickThrough(handler) {
    subscribe("click-through", handler);
  },

  /** 订阅「配置变了」：{ personRatio, modelZoom, chatEnabled, voiceEnabled, ... } */
  onConfig(handler) {
    subscribe("config", handler);
  },

  /** 订阅「用户明确要求静音」：立刻停掉正在念的那一条 */
  onVoiceStop(handler) {
    subscribe("voice-stop", handler);
  },

  /** 订阅聊天窗指令：{ action: "show" | "clear" } */
  onChat(handler) {
    subscribe("chat", handler);
  },

  /** 告诉宿主「窗口里的脚本准备好了」，请它推一遍配置 */
  ready() {
    ipcRenderer.send(PREFIX + "ready");
  },

  dragStart() {
    ipcRenderer.send(PREFIX + "drag-start");
  },

  /** 右键她：请宿主在鼠标位置弹简版设置 */
  contextMenu(at) {
    ipcRenderer.send(PREFIX + "context-menu", at && { x: at.x, y: at.y });
  },

  dragMove(dx, dy) {
    ipcRenderer.send(PREFIX + "drag-move", dx, dy);
  },

  dragEnd() {
    ipcRenderer.send(PREFIX + "drag-end");
  },

  log(...args) {
    ipcRenderer.send(
      PREFIX + "log",
      ...args.map((item) => {
        if (typeof item === "string") return item;
        try {
          return JSON.stringify(item);
        } catch {
          return String(item);
        }
      }),
    );
  },
});
