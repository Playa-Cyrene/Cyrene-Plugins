/**
 * 昔涟 · 直播姬浏览器源 —— 启动入口
 *
 * 用法：
 *   node start.cjs
 *   node start.cjs --open          // 起完顺手打开浏览器预览
 *   node start.cjs --port 9000     // 换端口
 *   node start.cjs --room 12345    // 临时指定直播间号并开弹幕
 *   node start.cjs --mock          // 本地演练：不用真开播，自动喂一串假弹幕
 *
 * 直播姬那边填的地址就是 http://127.0.0.1:<端口>/
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const { createServer } = require("./server/app.cjs");
const { startDanmakuBridge } = require("./server/danmaku.cjs");
const { createInteraction, normalize } = require("./server/interact.cjs");
const { createAiEngine, DEFAULTS: AI_DEFAULTS } = require("./server/ai.cjs");
const { buildNextConfig, assertConfigShape } = require("./server/config-guard.cjs");

const ROOT = path.resolve(__dirname);
const CONFIG_PATH = path.join(ROOT, "config.json");
const VERSION = "1.1.6";

/**
 * 弹幕段的默认值。
 *
 * 互动引擎那套配置（关键词表、进场欢迎、礼物/上舰模板）都在 interact.cjs 里，
 * 这里只补上弹幕桥自己的开关和房间号。少了这些字段，设置页会拿空数组和空串
 * 去填，用户随手保存一次就把内置默认值写没了。
 */
const DANMAKU_DEFAULTS = { ...normalize(), enabled: false, roomId: 0 };

const DEFAULT_CONFIG = {
  port: 8848,
  personRatio: 0.98,
  modelZoom: 1,
  bubbleMs: 6000,
  danmaku: DANMAKU_DEFAULTS,
  ai: AI_DEFAULTS,
};

/** 补全 danmaku 段：互动字段走 interact 的默认值，开关和房间号单独留 */
function mergeDanmaku(raw) {
  const d = raw && typeof raw === "object" ? raw : {};
  return {
    ...normalize(d),
    enabled: d.enabled === true,
    roomId: Math.max(0, Math.round(Number(d.roomId) || 0)),
  };
}

/**
 * 独立模式的配置更新：合并 → 形状校验 → 数值兜底 → 补全弹幕段。
 *
 * 形状校验必须发生在任何写盘动作之前。`{"ai": null}` / `{"danmaku": null}`
 * 这类补丁一旦落进 config.json，下次启动时 readConfig 会用默认值把那一段
 * 顶掉，用户的 key、模型、关键词就全没了。
 *
 * 校验规则和插件模式共用 server/config-guard.cjs，不另外维护一套。
 */
function buildStandaloneConfig(current, patch) {
  // 不要写 `patch || {}`：那会把 null 洗成空对象，非法补丁就被悄悄放行了
  const next = buildNextConfig(current, patch);

  // 数值兜底
  next.port = Math.round(Math.min(65535, Math.max(1024, Number(next.port) || 8848)));
  next.bubbleMs = Math.round(Math.min(30000, Math.max(1000, Number(next.bubbleMs) || 6000)));
  next.personRatio = Math.min(1.2, Math.max(0.3, Number(next.personRatio) || 0.98));
  next.modelZoom = Math.min(2.5, Math.max(0.3, Number(next.modelZoom) || 1));

  // 弹幕段兜底：缺的互动字段按默认值补齐，别把空值写进 config.json
  next.danmaku = mergeDanmaku(next.danmaku);

  // 归一化之后再验一次：写进磁盘的对象必须是校验通过的那个
  return assertConfigShape(next);
}

function readConfig() {
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch (e) {
    if (e && e.code !== "ENOENT") {
      console.warn(`[配置] config.json 读不动：${e.message}，先用默认值`);
    }
    raw = null;
  }
  const rawAi = (raw && raw.ai) || {};
  const cfg = {
    ...DEFAULT_CONFIG,
    ...(raw || {}),
    danmaku: mergeDanmaku(raw && raw.danmaku),
    ai: {
      ...AI_DEFAULTS,
      ...rawAi,
      llm: { ...AI_DEFAULTS.llm, ...(rawAi.llm || {}) },
      tts: { ...AI_DEFAULTS.tts, ...(rawAi.tts || {}) },
      reply: {
        ...AI_DEFAULTS.reply,
        ...(rawAi.reply || {}),
        kinds: { ...AI_DEFAULTS.reply.kinds, ...((rawAi.reply && rawAi.reply.kinds) || {}) },
      },
    },
  };
  return cfg;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--open") out.open = true;
    else if (token === "--mock") out.mock = true;
    else if (token === "--port") out.port = Number(argv[++i]) || 0;
    else if (token === "--room") out.room = Number(argv[++i]) || 0;
    else if (token === "--help" || token === "-h") out.help = true;
  }
  return out;
}

function printHelp() {
  console.log(`
昔涟 · 直播姬浏览器源 v${VERSION}

  node start.cjs                启动（读 config.json）
  node start.cjs --open         启动并打开预览
  node start.cjs --port 9000    指定端口
  node start.cjs --room 12345   指定直播间号并开弹幕
  node start.cjs --mock         本地演练，自动喂假弹幕（不需要真开播）

直播姬里新建「浏览器源」，地址填 http://127.0.0.1:<端口>/
`);
}

async function listenWithFallback(app, wantedPort) {
  let port = wantedPort;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    app.config.port = port;
    try {
      await app.listen();
      return port;
    } catch (e) {
      if (e && e.code === "EADDRINUSE") {
        console.warn(`[端口] ${port} 被占用，试 ${port + 1}`);
        port += 1;
        continue;
      }
      throw e;
    }
  }
  throw new Error("连续十几个端口都被占用，换个 --port 再试");
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    /* 打不开就算了，地址已经打出来了 */
  }
}

/* ---------------------------------------------------------- 本地演练 */

/**
 * 没人发弹幕时也能验证互动链路。
 * 走的是和真实弹幕完全相同的互动引擎与 SSE 通道，
 * 区别只在于事件是这里造的。
 */
function runMock(inter, log) {
  const script = [
    { wait: 600, fn: () => inter.handleDanmaku({ text: "你好呀，第一次来看", user: "路过的风", uid: 1001 }) },
    { wait: 900, fn: () => inter.handleDanmaku({ text: "昔涟好可爱", user: "一朵云", uid: 1002 }) },
    { wait: 900, fn: () => inter.handleDanmaku({ text: "哈哈哈哈", user: "复读机", uid: 1003 }) },
    { wait: 700, fn: () => inter.handleDanmaku({ text: "哈哈哈哈", user: "复读机", uid: 1003 }) },
    { wait: 900, fn: () => inter.handleEnter({ user: "新来的朋友", uid: 1004 }) },
    { wait: 1100, fn: () => inter.handleGift({ user: "小礼物", giftName: "辣条", num: 1, price: 100 }) },
    { wait: 1200, fn: () => inter.handleGift({ user: "土豪哥", giftName: "火箭", num: 1, price: 100000 }) },
    { wait: 1200, fn: () => inter.handleGuard({ user: "舰长同学", guardLevel: 3, num: 1 }) },
    { wait: 1200, fn: () => inter.handleSuperChat({ user: "醒目留言的用户", text: "昔涟念一下我这句话", price: 30000 }) },
    { wait: 1200, fn: () => inter.handleDanmaku({ text: "为什么这么卡？", user: "好奇宝宝", uid: 1005 }) },
    { wait: 1200, fn: () => inter.handleDanmaku({ text: "666", user: "惊叹的人", uid: 1006 }) },
  ];

  log("开始本地演练，共 " + script.length + " 条事件");
  let at = 0;
  for (const step of script) {
    at += step.wait;
    setTimeout(() => {
      try {
        step.fn();
      } catch (e) {
        log("演练出错", e && e.message ? e.message : String(e));
      }
    }, at);
  }
  setTimeout(() => {
    log("演练结束", JSON.stringify(inter.stats()));
  }, at + 600);
}

/* ---------------------------------------------------------- 主流程 */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  let cfg = readConfig();

  // --room 是本次运行的临时覆盖：写进 cfg 再交给运行时，不直接改 config.json。
  if (args.room) {
    cfg = {
      ...cfg,
      danmaku: { ...cfg.danmaku, enabled: true, roomId: Number(args.room) || 0 },
    };
  }

  // 端到端自检专用：固定走模板链路，不调用真实模型（BILI_PET_NO_AI=1）
  if (process.env.BILI_PET_NO_AI === "1") {
    cfg = { ...cfg, ai: { ...cfg.ai, enabled: false } };
  }

  /** 运行时：AI / 互动 / 弹幕桥，保存设置后整体重建 */
  const rt = { ai: null, gate: null, inter: null, bridge: null };

  /* ---------------- 运行时构建 / 拆解 ---------------- */

  function teardownRuntime() {
    if (rt.bridge) {
      try {
        rt.bridge.stop();
      } catch {
        /* 忽略 */
      }
      rt.bridge = null;
    }
    if (rt.inter) {
      try {
        rt.inter.stop();
      } catch {
        /* 忽略 */
      }
      rt.inter = null;
    }
    if (rt.ai) {
      try {
        rt.ai.stop();
      } catch {
        /* 忽略 */
      }
      rt.ai = null;
    }
    rt.gate = null;
  }

  /** 交给 AI 接一句；没接管就返回 null，模板气泡已经发出去了 */
  function letAiReply(kind, event) {
    if (!rt.ai || !rt.ai.enabled || !rt.ai.willHandle(kind)) return null;
    return rt.ai.handle(kind, event, rt.gate.emit, rt.gate.takePending() || undefined, rt.gate.rawEmit);
  }

  function buildRuntime() {
    // AI 先建好：互动引擎的 emit 要根据它决定模板气泡是发出去还是让位
    rt.ai = createAiEngine({
      config: cfg.ai,
      log: (...a) => console.log("[AI]", ...a),
    });
    app.ai = rt.ai;

    rt.gate = rt.ai.wrapEmit((payload) => app.hub.broadcast(payload));

    // 预热参考音频，别让第一条弹幕等 IO
    try {
      rt.ai.warmup();
    } catch {
      /* 预热失败不影响后面 */
    }

    rt.inter = createInteraction({
      danmaku: cfg.danmaku,
      bubbleMs: cfg.bubbleMs,
      emit: rt.gate.emit,
      log: (...a) => console.log("[互动]", ...a),
    });
    app.interaction = rt.inter;

    if (rt.ai.enabled) {
      console.log(
        `  AI 互动：开（模型 ${rt.ai.config.llm.model}，语音 ${rt.ai.ttsEnabled ? rt.ai.config.tts.model : "关"}）`,
      );
    } else {
      console.log("  AI 互动：关（设置界面里打开 AI 互动）");
    }

    /* ---------------- 弹幕桥 ---------------- */

    const roomId = Number(cfg.danmaku.roomId) || 0;
    const danmakuOn = cfg.danmaku.enabled === true && roomId > 0;

    if (danmakuOn) {
      rt.bridge = startDanmakuBridge({
        roomId,
        log: (...a) => console.log("[弹幕]", ...a),
        onStatus: (s) => {
          app.state.danmaku = { ...s, stats: rt.inter.stats() };
          const tag =
            {
              idle: "未启用",
              connecting: "连接中",
              online: "已连接",
              offline: "断开",
              retrying: "重连中",
              failed: "失败",
            }[s.state] || s.state;
          console.log(`[弹幕] ${tag}${s.detail ? " —— " + s.detail : ""}`);
        },
        onDanmaku: (e) => {
          const r = rt.inter.handleDanmaku(e);
          if (r && r.ok) void letAiReply("danmaku", e);
        },
        onGift: (e) => {
          const r = rt.inter.handleGift(e);
          if (r && r.ok) void letAiReply("gift", e);
        },
        onSuperChat: (e) => {
          const r = rt.inter.handleSuperChat(e);
          if (r && r.ok) void letAiReply("superChat", e);
        },
        onEnter: (e) => {
          const r = rt.inter.handleEnter(e);
          if (r && r.ok) void letAiReply("enter", e);
        },
        onFollow: (e) => {
          const r = rt.inter.handleEnter(e);
          if (r && r.ok) void letAiReply("enter", e);
        },
        onGuard: (e) => {
          const r = rt.inter.handleGuard(e);
          if (r && r.ok) void letAiReply("guard", e);
        },
        onLike: (e) => rt.inter.handleLike(e),
      });
    } else {
      app.state.danmaku = {
        state: "idle",
        detail: roomId ? "弹幕开关没打开" : "没填直播间号",
      };
      console.log(
        roomId ? "  弹幕桥：未启用（开关没打开）" : "  弹幕桥：未启用（设置界面里填直播间号）",
      );
      console.log("");
    }
  }

  /* ---------------- 设置读写 ---------------- */

  /** 参考音频是否真的在，给界面一个明确提示 */
  function voiceFileNote(pathValue) {
    const raw = String(pathValue || "").trim();
    if (!raw) return "没填参考音频，音色克隆不会生效。";
    const file = path.isAbsolute(raw) ? raw : path.join(__dirname, raw);
    try {
      const st = fs.statSync(file);
      const mb = (st.size / 1024 / 1024).toFixed(2);
      const isWav = /\.wav$/i.test(file);
      return `文件在，${mb} MB${isWav ? "（WAV，可按秒数截短）" : "（不是 WAV，会整段上传，慢一些）"}`;
    } catch {
      return "找不到这个文件。";
    }
  }

  function maskKey(k) {
    const s = String(k || "");
    if (!s) return "";
    if (s.length <= 8) return "********";
    return s.slice(0, 4) + "…" + s.slice(-4);
  }

  /** 给设置界面看的一份配置（key 脱敏） */
  function getSettings() {
    const masked = JSON.parse(JSON.stringify(cfg));
    if (masked.ai && masked.ai.llm) masked.ai.llm.apiKey = maskKey(masked.ai.llm.apiKey);
    if (masked.ai && masked.ai.tts) masked.ai.tts.apiKey = maskKey(masked.ai.tts.apiKey);

    return {
      config: masked,
      base: app.__base || `http://127.0.0.1:${app.config.port}`,
      voiceFileNote: voiceFileNote(cfg.ai && cfg.ai.tts && cfg.ai.tts.voiceAudioPath),
      configPath: CONFIG_PATH,
    };
  }

  /** 保存：写文件 + 重建运行时 */
  async function applySettings(patch) {
    if (!patch || typeof patch !== "object") throw new Error("patch 必须是对象");

    const beforePort = Number(cfg.port) || 8848;

    // key 传空字符串 = 不改（界面留空表示保持原值）
    const clean = JSON.parse(JSON.stringify(patch));
    if (clean.ai && clean.ai.llm && !String(clean.ai.llm.apiKey || "").trim()) delete clean.ai.llm.apiKey;
    if (clean.ai && clean.ai.tts && !String(clean.ai.tts.apiKey || "").trim()) delete clean.ai.tts.apiKey;

    // 形状校验、数值兜底、弹幕补全都在这里完成；非法补丁会直接抛错，
    // 下面那行 writeFileSync 根本走不到，磁盘上的旧配置保持原样。
    const next = buildStandaloneConfig(cfg, clean);

    fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", "utf8");
    cfg = next;

    // 画面参数立刻生效，不用重建
    app.runtime.personRatio = cfg.personRatio;
    app.runtime.modelZoom = cfg.modelZoom;
    app.runtime.bubbleMs = cfg.bubbleMs;
    app.broadcastConfig();

    // 其余配置重建运行时
    teardownRuntime();
    try {
      buildRuntime();
    } catch (e) {
      console.log("[配置] 重建运行时失败", e && e.message ? e.message : String(e));
    }

    const portChanged = Number(cfg.port) !== beforePort;

    return {
      message: portChanged
        ? `已保存。端口改成 ${cfg.port} 需要重启服务才生效。`
        : "已保存，立刻生效。",
      needRestart: portChanged,
    };
  }

  const app = createServer({
    port: args.port || cfg.port,
    personRatio: cfg.personRatio,
    modelZoom: cfg.modelZoom,
    bubbleMs: cfg.bubbleMs,
    version: VERSION,
    getSettings,
    applySettings,
  });

  const port = await listenWithFallback(app, Number(args.port || cfg.port) || 8848);
  const base = `http://127.0.0.1:${port}`;
  app.__base = base;

  console.log("");
  console.log("  昔涟 · 直播姬浏览器源  v" + VERSION);
  console.log("  ────────────────────────────────────────");
  console.log(`  挂件地址   ${base}/`);
  console.log(`  设置界面   ${base}/settings`);
  console.log(`  健康检查   ${base}/api/health`);
  console.log(`  互动统计   ${base}/api/stats`);
  console.log("");
  console.log("  直播姬里：来源 → 加来源 → 浏览器");
  console.log(`  网址填 ${base}/   分辨率按你的画布比例设，背景默认透明`);
  console.log("");

  buildRuntime();

  // 本地演练：单独起一个假事件流，验证互动链路
  if (args.mock) {
    if (rt.bridge) {
      console.warn("  [演练] 当前已连真实弹幕，演练事件会和真实弹幕混在一起");
    }
    console.log("");

    // 演练也走 AI 通道，否则看不到「生成 + 语音」这一段
    const mockInter = {
      stats: () => rt.inter.stats(),
      handleDanmaku: (e) => {
        const r = rt.inter.handleDanmaku(e);
        if (r && r.ok) void letAiReply("danmaku", e);
        return r;
      },
      handleGift: (e) => {
        const r = rt.inter.handleGift(e);
        if (r && r.ok) void letAiReply("gift", e);
        return r;
      },
      handleSuperChat: (e) => {
        const r = rt.inter.handleSuperChat(e);
        if (r && r.ok) void letAiReply("superChat", e);
        return r;
      },
      handleEnter: (e) => {
        const r = rt.inter.handleEnter(e);
        if (r && r.ok) void letAiReply("enter", e);
        return r;
      },
      handleGuard: (e) => {
        const r = rt.inter.handleGuard(e);
        if (r && r.ok) void letAiReply("guard", e);
        return r;
      },
      handleLike: (e) => rt.inter.handleLike(e),
    };

    runMock(mockInter, (...a) => console.log("[演练]", ...a));
  }

  if (args.open) openBrowser(`${base}/`);

  /* ---------------- 收尾 ---------------- */

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n[退出] 收到 ${signal}，正在关掉服务…`);
    teardownRuntime();
    try {
      await app.close();
    } catch {
      /* 忽略 */
    }
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("Ctrl+C"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  process.on("unhandledRejection", (e) => {
    console.warn("[未处理] ", e && e.message ? e.message : String(e));
  });
}

if (require.main === module) {
  main().catch((e) => {
    console.error("启动失败：", e && e.message ? e.message : String(e));
    process.exit(1);
  });
}

// 单独跑脚本时才启动服务；被 require 进来时只暴露纯函数，方便回归测试
module.exports = { buildStandaloneConfig, mergeDanmaku, readConfig };
