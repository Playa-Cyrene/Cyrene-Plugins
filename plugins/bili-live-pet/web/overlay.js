/**
 * 昔涟 · 直播姬浏览器源 —— 页面主逻辑
 *
 * 关键约束：
 *   · 背景必须完全透明，叠在直播画面上
 *   · 模型按窗口尺寸自适应，源尺寸变了跟着重排
 *   · 所有指令从 /api/events（SSE）来，页面不主动推数据出去
 */
"use strict";

/* ---------------------------------------------------------- 常量 */

const MODEL_URL = "/assets/models/cyrene/Cyrene.model3.json";

/** 模型在画布里的有效内容框：x / y 是左上角偏移，w / h 是本体尺寸 */
const CONTENT = { x: 463, y: 248, w: 3359, h: 2958 };

/** 动作别名 → [组名, 序号] */
const MOTION_ALIAS = {
  start: ["Start", 0],
  reset: ["动作#6", 0],
  wink: ["动作#6", 1],
  cute: ["动作#6", 2],
  smile: ["动作#6", 3],
  sway: ["Tick3", 3],
};

/** 待机时会随机挑的动作 */
const IDLE_MOTIONS = [
  ["Tick3", 0],
  ["Tick3", 1],
  ["Tick3", 2],
  ["Tick3", 3],
];

/* ---------------------------------------------------------- 状态 */

let app = null;
let model = null;

let personRatio = 0.98;
let modelZoom = 1;
/** 整体缩放：窗口大小由直播姬决定，这里把画面内容按倍数放大/缩小 */
let viewScale = 1;
let baseY = 0;
let breatheT = 0;

let idleTimer = 0;
let lastActionAt = 0;

const state = {
  phase: "boot",
  errors: [],
  bubbles: 0,
  lastText: "",
};

/* ---------------------------------------------------------- DOM */

const stageEl = document.getElementById("stage");
const bubbleEl = document.getElementById("bubble");
const bubbleNameEl = document.getElementById("bubbleName");
const bubbleTextEl = document.getElementById("bubbleText");
const hintEl = document.getElementById("hint");
const debugEl = document.getElementById("debug");

function hint(text, sticky) {
  if (!hintEl) return;
  hintEl.textContent = text || "";
  hintEl.classList.toggle("show", !!text);
  if (sticky) return;
  clearTimeout(hint.__timer);
  hint.__timer = setTimeout(() => {
    hintEl.classList.remove("show");
  }, 2600);
}

function refreshDebug() {
  if (!debugEl) return;
  const W = app ? Math.round(app.screen.width) : 0;
  const H = app ? Math.round(app.screen.height) : 0;
  debugEl.textContent = [
    `phase: ${state.phase}`,
    `screen: ${W}x${H}`,
    `ratio: ${personRatio}  zoom: ${modelZoom}  view: ${viewScale}`,
    `bubbles: ${state.bubbles}`,
    `errors: ${state.errors.length}`,
  ].join("\n");
}

/* ---------------------------------------------------------- 布局 */

function layout() {
  if (!app || !model) return;
  const W = app.screen.width;
  const H = app.screen.height;
  if (!(W > 0 && H > 0)) return;

  // 先按窗口算「自适应铺满」，再乘上手动缩放与整体缩放
  const base = Math.min((W * 0.92) / CONTENT.w, (H * personRatio) / CONTENT.h);
  const scale = base * modelZoom * viewScale;

  model.scale.set(scale);
  baseY = H - CONTENT.h * scale - H * 0.012;
  model.x = (W - CONTENT.w * scale) / 2 - CONTENT.x * scale;
  model.y = baseY - CONTENT.y * scale;

  refreshDebug();
}

/** 呼吸：整体极轻微地上下浮动 */
function breathe(offset) {
  if (!model) return;
  model.y = baseY - CONTENT.y * model.scale.y + offset;
}

/* ---------------------------------------------------------- 气泡 */

const bubbleQueue = [];
let bubbleShowing = false;

function pushBubble(text, opts = {}) {
  const clean = String(text || "").trim();
  if (!clean) return;

  // 弹幕刷太快时，队列会越积越长；只留最近的几条
  if (bubbleQueue.length > 6) bubbleQueue.splice(0, bubbleQueue.length - 6);
  bubbleQueue.push({
    text: clean.slice(0, 200),
    name: String(opts.name || "").trim().slice(0, 24),
    ms: Math.max(800, Math.min(30000, Number(opts.ms) || 6000)),
  });

  if (!bubbleShowing) nextBubble();
}

function nextBubble() {
  if (!bubbleQueue.length) {
    bubbleShowing = false;
    return;
  }
  bubbleShowing = true;
  const item = bubbleQueue.shift();

  bubbleNameEl.textContent = item.name;
  bubbleTextEl.textContent = item.text;
  bubbleEl.classList.add("show");

  state.bubbles += 1;
  state.lastText = item.name ? `${item.name}：${item.text}` : item.text;
  refreshDebug();

  setTimeout(() => {
    bubbleEl.classList.remove("show");
    // 等淡出动画走完再上下一条，避免文字硬切
    setTimeout(nextBubble, 240);
  }, item.ms);
}

/* ---------------------------------------------------------- 动作 */

function playMotion(name) {
  if (!model) return false;
  const key = String(name || "").trim();

  let target = null;

  if (key === "random" || !key) {
    target = MOTION_ALIAS[["wink", "cute", "smile"][Math.floor(Math.random() * 3)]];
  } else if (MOTION_ALIAS[key]) {
    target = MOTION_ALIAS[key];
  } else if (key.includes(":")) {
    // 允许直接写「组名:序号」，方便以后加动作
    const [group, idx] = key.split(":");
    target = [group, Number(idx) || 0];
  }

  if (!target) return false;

  try {
    model.motion(target[0], target[1], 2);
    lastActionAt = Date.now();
    return true;
  } catch (e) {
    state.errors.push("motion: " + (e && e.message ? e.message : String(e)));
    return false;
  }
}

function playExpression(name) {
  if (!model) return false;
  const key = String(name || "").trim();
  if (!key) return false;
  try {
    model.expression(key);
    lastActionAt = Date.now();
    return true;
  } catch (e) {
    state.errors.push("expression: " + (e && e.message ? e.message : String(e)));
    return false;
  }
}

/** 待机：隔二十几秒轻轻动一下，别让画面像定格 */
function scheduleIdle() {
  clearTimeout(idleTimer);
  const wait = 18000 + Math.random() * 26000;
  idleTimer = setTimeout(() => {
    // 刚被弹幕触发过就先别抢戏
    if (Date.now() - lastActionAt > 4000 && !bubbleShowing) {
      const pick = IDLE_MOTIONS[Math.floor(Math.random() * IDLE_MOTIONS.length)];
      try {
        model.motion(pick[0], pick[1], 1);
      } catch {
        /* 忽略 */
      }
    }
    scheduleIdle();
  }, wait);
}

/* ---------------------------------------------------------- 语音 */

/**
 * 语音走服务端的 /tts/<id>。<audio> 排一条队，避免几条弹幕同时念、
 * 声音叠在一起听不清。
 */
const voiceQueue = [];
let voicePlaying = false;
let voiceEl = null;

function nextVoice() {
  const item = voiceQueue.shift();
  if (!item) {
    voicePlaying = false;
    return;
  }

  voicePlaying = true;

  try {
    if (!voiceEl) {
      voiceEl = new Audio();
      voiceEl.preload = "auto";
    }

    // error 事件和 play() 的拒绝可能对同一段音频各通知一次。
    // 一次性的 settled 保证每次播放只推进一次队列：第二下进来时
    // 下一条已经接管了共享的 Audio 元素，再推就会把它顶掉。
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      voiceEl.onended = null;
      voiceEl.onerror = null;
      voicePlaying = false;
      nextVoice();
    };

    voiceEl.onended = done;
    voiceEl.onerror = done;
    voiceEl.src = item.url;

    const p = voiceEl.play();
    if (p && typeof p.catch === "function") {
      p.catch(() => done());
    }
  } catch {
    // 同步抛错时 onended / onerror 可能已经挂上，清掉再推进，
    // 免得这段残留的回调半路又推一次队列
    try {
      if (voiceEl) {
        voiceEl.onended = null;
        voiceEl.onerror = null;
      }
    } catch {
      /* 忽略 */
    }
    voicePlaying = false;
    nextVoice();
  }
}

function playVoice(url, text) {
  const src = String(url || "").trim();
  if (!src) return;

  // 积压太多只留最近的几条
  if (voiceQueue.length > 4) voiceQueue.splice(0, voiceQueue.length - 4);
  voiceQueue.push({ url: src, text: String(text || "").slice(0, 200) });

  if (!voicePlaying) nextVoice();
}

/**
 * 直播姬的 CEF 可能拦自动播放。启动时用一段极短的静音把播放权限要下来，
 * 之后服务端推来的音频才不用每次都等用户操作。
 */
function warmupAudio() {
  try {
    const a = new Audio(
      "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAESsAABErAAABAAgAZGF0YQAAAAA=",
    );
    a.volume = 0;
    const p = a.play();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    /* 拿不到就算了，真播的时候再试 */
  }
}

/* ---------------------------------------------------------- SSE */

function connectEvents() {
  let retry = 0;

  const clientId = "c" + Math.random().toString(36).slice(2, 10);

  function open() {
    const es = new EventSource(`/api/events?client=${encodeURIComponent(clientId)}`);

    es.onopen = () => {
      retry = 0;
      state.phase = "online";
      refreshDebug();
    };

    es.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleEvent(msg);
    };

    es.onerror = () => {
      state.phase = "reconnecting";
      refreshDebug();
      // EventSource 自己会重连，但浏览器源长时间挂着时偶尔会僵住，手动补一次
      retry += 1;
      if (retry > 3) {
        es.close();
        setTimeout(open, Math.min(15000, 1500 * retry));
      }
    };
  }

  open();
}

function handleEvent(msg) {
  if (!msg || typeof msg !== "object") return;

  switch (msg.type) {
    case "config": {
      const r = Number(msg.personRatio);
      const z = Number(msg.modelZoom);
      const v = Number(msg.scale);
      if (Number.isFinite(r) && r > 0.1 && r <= 1.2) personRatio = r;
      if (Number.isFinite(z) && z > 0.1 && z <= 3) modelZoom = z;
      if (Number.isFinite(v) && v >= 0.05 && v <= 5) viewScale = v;
      layout();
      break;
    }

    case "say": {
      pushBubble(msg.text, { name: msg.name, ms: msg.ms });
      // 说话顺手带个小动作，画面不至于干巴巴
      if (Math.random() < 0.35) playMotion("random");
      break;
    }

    case "play": {
      playMotion(msg.name);
      break;
    }

    case "expression": {
      playExpression(msg.name);
      break;
    }

    case "voice": {
      playVoice(msg.url, msg.text);
      break;
    }

    case "reload": {
      location.reload();
      break;
    }

    default:
      break;
  }
}

/* ---------------------------------------------------------- 启动 */

async function boot() {
  if (typeof PIXI === "undefined") {
    state.phase = "no-pixi";
    hint("PIXI 没加载起来，检查 assets/vendor", true);
    refreshDebug();
    return;
  }
  if (typeof PIXI.live2d === "undefined" || !PIXI.live2d.Live2DModel) {
    state.phase = "no-live2d";
    hint("Live2D 运行时没加载起来，检查 cubism4.min.js", true);
    refreshDebug();
    return;
  }

  hint("人家正在醒过来……");

  app = new PIXI.Application({
    resizeTo: window,
    backgroundAlpha: 0,
    transparent: true,
    antialias: true,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
  });

  const view = app.view;
  view.style.position = "absolute";
  view.style.inset = "0";
  stageEl.appendChild(view);

  try {
    model = await PIXI.live2d.Live2DModel.from(MODEL_URL, {
      autoInteract: false,
      autoUpdate: true,
    });
  } catch (e) {
    state.phase = "model-failed";
    state.errors.push("model: " + (e && e.message ? e.message : String(e)));
    hint("模型没加载起来：" + (e && e.message ? e.message : String(e)), true);
    refreshDebug();
    return;
  }

  app.stage.addChild(model);
  layout();
  hint("");

  // 呼吸
  app.ticker.add(() => {
    breatheT += app.ticker.deltaMS / 1000;
    breathe(Math.sin(breatheT * 1.15) * 2.2);
  });

  // 窗口或源尺寸变化时重排
  let resizeTimer = 0;
  const onResize = () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(layout, 60);
  };
  window.addEventListener("resize", onResize);
  if (typeof ResizeObserver !== "undefined") {
    try {
      new ResizeObserver(onResize).observe(document.documentElement);
    } catch {
      /* 忽略 */
    }
  }

  // 开场
  state.phase = "ready";
  refreshDebug();

  setTimeout(() => {
    try {
      model.motion("Start", 0, 3);
    } catch {
      /* 没这个组就算了 */
    }
  }, 260);

  scheduleIdle();
  connectEvents();
  warmupAudio();

  // 按 H 看状态，直播时不会露出来
  window.addEventListener("keydown", (e) => {
    if (e.key === "h" || e.key === "H") {
      document.body.classList.toggle("debug");
    }
  });
}

boot().catch((e) => {
  state.phase = "boot-failed";
  state.errors.push(String(e && e.message ? e.message : e));
  hint("启动失败：" + (e && e.message ? e.message : String(e)), true);
  refreshDebug();
});
