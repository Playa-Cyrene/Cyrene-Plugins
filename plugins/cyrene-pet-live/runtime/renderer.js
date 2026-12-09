/**
 * 昔涟 · 桌宠渲染层（Cyrene 版）
 *
 * 把 Cubism 3 的昔涟模型塞进一个透明 PIXI 画布：
 *   · 自动眨眼、轻微呼吸浮动、跟着鼠标看过来
 *   · 点一下会随机演一个小动作 + 配一句她自己的话
 *   · 按住拖动能把整只挪走（拖动超过 5px 就不算点击）
 *   · 头顶气泡承接插件推来的话
 */
"use strict";

const MODEL_URL = "../assets/models/cyrene/Cyrene.model3.json";
const PET = window.cyrenePet || {
  personRatio: 0.98,
  onSay() {},
  onPlay() {},
  onClickThrough() {},
  onVoiceStop() {},
  onConfig() {},
  onChat() {},
  ready() {},
  dragStart() {},
  dragMove() {},
  dragEnd() {},
  log() {},
};

/* ---- 自报状态：宿主可通过 executeJavaScript 直接读，不依赖 preload ---- */
window.__cyreneState = { phase: "boot", steps: [], errors: [] };

function mark(step, extra) {
  try {
    window.__cyreneState.phase = step;
    window.__cyreneState.steps.push(extra !== undefined ? step + ":" + JSON.stringify(extra) : step);
    if (window.__cyreneState.steps.length > 40) window.__cyreneState.steps.shift();
  } catch {
    /* 忽略 */
  }
  try {
    PET.log(step, extra !== undefined ? extra : "");
  } catch {
    /* 忽略 */
  }
}

window.addEventListener("error", (e) => {
  const msg = (e && e.message) || "unknown error";
  window.__cyreneState.errors.push(
    String(msg) + " @@" + (e && e.filename ? e.filename.split("/").pop() : "?") + ":" + (e && e.lineno),
  );
  mark("window.error", String(msg));
});

window.addEventListener("unhandledrejection", (e) => {
  const msg = (e && e.reason && (e.reason.message || String(e.reason))) || "rejection";
  window.__cyreneState.errors.push("rejection: " + msg);
  mark("unhandledrejection", String(msg));
});

const stageEl = document.getElementById("stage");
const bubbleEl = document.getElementById("bubble");
const chatEl = document.getElementById("chat");
const chatListEl = document.getElementById("chatList");
const hintEl = document.getElementById("hint");

let app = null;
let model = null;
let baseY = 0;
let talkTimer = 0;
let hintTimer = 0;

/**
 * 模型解码完成前，宿主推来的 say / play 先排在这里。
 *
 * 主进程建好 BrowserWindow 就认为窗口是活的，工具会立刻返回
 * 「已经显示 / 演了一下」；而 Live2DModel.from() 在慢机器上解码
 * 4096×4096 贴图可能远超固定延时。监听器必须一开始就挂上，
 * 不能让这段时间的指令掉在地上。
 */
let modelReady = false;
const pendingCommands = [];
const PENDING_COMMANDS_MAX = 24;

/**
 * 「一键静音」的代次。
 *
 * 模型还在解码时点「试听一句」，这条 say 会带着 forceVoice 排进 pendingCommands；
 * 紧接着点静音，只 cancel 掉当前朗读是不够的——队列里那条回放时照样出声。
 * 所以每条强制试听记下入队时的代次，回放时对不上就只显示文字、不再朗读。
 */
let voiceStopGeneration = 0;

/**
 * 这个窗口里宿主有没有让它说过话（含还在排队的那些）。
 *
 * 开场招呼是自动播的；如果启动期正好排了一条外部 say，回放之后那句招呼
 * 会把气泡顶掉、也会 cancel 掉正在朗读的语音，而工具早就回报成功了。
 * 所以只要宿主开过口，这句招呼就免了。
 */
let hostSpoke = false;

/**
 * 宿主推过来的配置有没有到手。
 *
 * 聊天窗和语音的开关都在配置里，没等到就回放指令，这一句会按默认的
 * 「聊天窗开、语音关」执行；用户明明关了聊天窗，工具却回报说过了。
 * 所以回放要等配置，等不到也要有个上限，不能把调用方卡死。
 */
let configApplied = false;
let flushTimer = 0;
const CONFIG_GRACE_MS = 1500;

/* ---- 聊天窗 / 语音的运行态，等宿主推配置过来再更新 ---- */
let chatEnabled = true;
let chatHoldSec = 24;
let chatMaxMessages = 8;
let chatTimer = 0;

let voiceEnabled = false;
let voiceRate = 1;
let voiceVolume = 1;
let voicePitch = 1;
let voiceName = "";
let voices = [];

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/* ------------------------------------------------------------ 提示 */

function hint(text, isError = false) {
  if (!hintEl) return;
  hintEl.textContent = text;
  hintEl.classList.add("show");
  hintEl.classList.toggle("err", !!isError);
  clearTimeout(hintTimer);
  if (!isError) hintTimer = setTimeout(() => hintEl.classList.remove("show"), 2600);
  mark(isError ? "hint-error" : "hint", text);
}

function hideHint() {
  if (hintEl) hintEl.classList.remove("show");
  clearTimeout(hintTimer);
}

/* --------------------------------------------------- 气泡 / 聊天窗 */

function showBubble(text, ms) {
  const body = String(text || "").trim();
  if (!bubbleEl || !body) return;
  bubbleEl.textContent = body;
  bubbleEl.classList.add("show");
  clearTimeout(talkTimer);
  const stay = Number(ms) > 0 ? Number(ms) : Math.max(3200, Math.min(11000, body.length * 190));
  talkTimer = setTimeout(() => bubbleEl.classList.remove("show"), stay);
}

function hideBubble() {
  if (!bubbleEl) return;
  bubbleEl.classList.remove("show");
  clearTimeout(talkTimer);
}

function showChatWindow() {
  if (!chatEl) return;
  chatEl.classList.add("show");
  document.body.classList.add("chat-open");
  if (chatTimer) clearTimeout(chatTimer);
  chatTimer = setTimeout(() => {
    chatTimer = 0;
    if (chatEl) chatEl.classList.remove("show");
    document.body.classList.remove("chat-open");
  }, Math.max(4, chatHoldSec) * 1000);
}

function appendChat(text) {
  const body = String(text || "").trim();
  if (!chatListEl || !body) return;
  // 聊天窗弹出来时把单条气泡收掉，别两个叠在一起
  hideBubble();

  const node = document.createElement("div");
  node.className = "msg";
  node.textContent = body;
  chatListEl.appendChild(node);

  const keep = Math.max(1, Math.round(chatMaxMessages));
  while (chatListEl.children.length > keep) chatListEl.removeChild(chatListEl.firstChild);

  chatListEl.scrollTop = chatListEl.scrollHeight;
  showChatWindow();
  // 只记长度，不把对话正文写进 pet.log
  mark("chat", { length: body.length });
}

/** 立刻收起聊天窗并清掉收起定时器（关掉开关、清空时都用它）。 */
function hideChatWindow() {
  if (chatEl) chatEl.classList.remove("show");
  document.body.classList.remove("chat-open");
  if (chatTimer) {
    clearTimeout(chatTimer);
    chatTimer = 0;
  }
}

function clearChat() {
  if (chatListEl) chatListEl.innerHTML = "";
  hideChatWindow();
}

/* ------------------------------------------------------------ 语音 */

function refreshVoices() {
  try {
    const list = window.speechSynthesis ? window.speechSynthesis.getVoices() : null;
    voices = Array.isArray(list) ? list : [];
  } catch {
    voices = [];
  }
  return voices;
}

function pickVoice() {
  if (!voices.length) refreshVoices();
  const want = String(voiceName || "").trim();
  if (want) {
    const hit = voices.find((v) => v && v.name === want);
    if (hit) return hit;
  }
  return (
    voices.find((v) => v && /^zh[-_]CN/i.test(v.lang || "")) ||
    voices.find((v) => v && /^zh/i.test(v.lang || "")) ||
    voices.find((v) => v && /chinese|huihui|xiaoxiao|yaoyao|kangkang|hanhan/i.test(v.name || "")) ||
    null
  );
}

function speakText(text, force) {
  const body = String(text || "").trim();
  if (!body) return;
  if (!voiceEnabled && !force) return;

  if (!window.speechSynthesis) {
    mark("voice-unavailable");
    return;
  }

  try {
    const u = new SpeechSynthesisUtterance(body);
    const v = pickVoice();
    if (v) {
      u.voice = v;
      u.lang = v.lang || "zh-CN";
    } else {
      u.lang = "zh-CN";
    }
    u.rate = clampNum(voiceRate, 0.5, 2, 1);
    u.volume = clampNum(voiceVolume, 0, 1, 1);
    u.pitch = clampNum(voicePitch, 0.5, 2, 1);
    u.onerror = (e) => mark("voice-error", String((e && e.error) || ""));
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(u);
    mark("voice-say", v ? v.name : "default");
  } catch (e) {
    mark("voice-failed", String(e && e.message ? e.message : e));
  }
}

/** 立刻掐掉正在朗读的那一条（「一键静音」要马上生效，不能等它念完）。 */
function stopSpeaking() {
  try {
    if (window.speechSynthesis) window.speechSynthesis.cancel();
  } catch {
    /* 没有语音引擎就什么都不用做 */
  }
}

try {
  refreshVoices();
  if (window.speechSynthesis) window.speechSynthesis.onvoiceschanged = refreshVoices;
} catch {
  /* 忽略 */
}

/* ------------------------------------------------------------ 说话 */

function say(payload) {
  const body = String((payload && payload.text) || "").trim();
  if (!body) return;
  const mode = String((payload && payload.mode) || "auto").toLowerCase();
  const useChat = mode === "chat" || (mode === "auto" && chatEnabled);

  // muteVoice：排队期间用户已经点了静音，文字照显、声音不再补播
  if (!(payload && payload.muteVoice)) {
    speakText(body, !!(payload && payload.forceVoice));
  }

  if (useChat) appendChat(body);
  else showBubble(body, payload && payload.ms);
}

/* ------------------------------------------------------------ 动作 */

/**
 * 动作池：外部用短名（wave / wink / smile / sway / random），
 * 这里映射到模型里真实存在的动作组和下标。
 */
const MOTIONS = {
  wave: { group: "动作#6", index: 1, text: "嗯？在叫我吗♪" },
  wink: { group: "动作#6", index: 1, text: "悄悄眨一下眼——看见了吗？" },
  smile: { group: "动作#6", index: 3, text: "笑一笑，心情就好啦♪" },
  sway: { group: "Tick3", index: 3, text: "来做点什么呢……" },
};

const RANDOM_POOL = ["wave", "wink", "smile", "sway"];
const EXPRESSIONS = ["星星眼", "闪耀", "表情回正"];

function play(name) {
  if (!model) return;

  const key = String(name || "").toLowerCase();
  const picked =
    MOTIONS[key] || MOTIONS[RANDOM_POOL[Math.floor(Math.random() * RANDOM_POOL.length)]] || MOTIONS.wave;

  try {
    model.motion(picked.group, picked.index, 3);
  } catch (e) {
    PET.log("motion 失败", picked.group, picked.index, String(e));
  }

  if (Math.random() < 0.45) {
    try {
      model.expression(EXPRESSIONS[Math.floor(Math.random() * EXPRESSIONS.length)]);
    } catch {
      /* 这个模型没这个表情就算了 */
    }
    setTimeout(() => {
      try {
        model.expression("表情回正");
      } catch {
        /* 忽略 */
      }
    }, 2200);
  }

  if (picked.text) say({ text: picked.text });
}

/* ------------------------------------------------------------ 布局 */

/**
 * 模型画布 4200×3500，但人物实际只占其中一块（上下都有空白）。
 * 这些是实测出来的「人物内容框」，按模型原始单位算；换模型时可以改这里。
 */
const CONTENT = { x: 463, y: 248, w: 3359, h: 2958 };

const PERSON_RATIO_0 =
  PET && Number.isFinite(Number(PET.personRatio)) && Number(PET.personRatio) > 0.1
    ? Number(PET.personRatio)
    : Number(window.__cyrenePersonRatio || 0.98);

/** 模型本体缩放：1 = 自适应铺满，>1 放大（会略微裁边），<1 缩小。可在运行时改。 */
let modelZoom =
  PET && Number.isFinite(Number(PET.modelZoom)) && Number(PET.modelZoom) > 0.1 ? Number(PET.modelZoom) : 1;

let personRatio = PERSON_RATIO_0;

/**
 * 布局基准：主进程下发的「配置里的窗口逻辑尺寸」。
 *
 * 拖动只改变窗口位置，不应该让模型大小跟着变。之前这里用
 * renderer.width ÷ devicePixelRatio 现算，Windows 在 150% 缩放、
 * 拖动透明置顶窗的过程中 devicePixelRatio / renderer 尺寸会有瞬时抖动，
 * 那一下就会把模型放大或缩小，拖完还停在新的大小上。
 * 现在模型缩放只认配置尺寸，窗口自己的 resize 不再参与缩放计算。
 */
let layoutWidth = 0;
let layoutHeight = 0;

/** 当前窗口的 CSS 逻辑尺寸。PIXI 的 screen 在 autoDensity 下就是 CSS 像素，比除 DPR 稳。 */
function currentScreenSize() {
  const w = Number(app && app.screen && app.screen.width) || Number(window.innerWidth) || 1;
  const h = Number(app && app.screen && app.screen.height) || Number(window.innerHeight) || 1;
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

function layout() {
  if (!app || !model) return;

  const screen = currentScreenSize();
  // 配置尺寸优先；还没收到配置时才退回当前窗口尺寸
  const W = layoutWidth > 0 ? layoutWidth : screen.w;
  const H = layoutHeight > 0 ? layoutHeight : screen.h;

  // 先按窗口算「自适应铺满」，再乘上手动缩放
  const base = Math.min((W * 0.92) / CONTENT.w, (H * personRatio) / CONTENT.h);
  const scale = base * modelZoom;

  model.scale.set(scale);
  baseY = H - CONTENT.h * scale - H * 0.012;
  model.x = (W - CONTENT.w * scale) / 2 - CONTENT.x * scale;
  model.y = baseY - CONTENT.y * scale;
}

/** 把模型整体平移一点点（呼吸用），基于已算好的 y。 */
function breathe(offset) {
  if (!model) return;
  model.y = baseY - CONTENT.y * model.scale.y + offset;
}

/* ------------------------------------------------------------ 交互 */

function bindInput() {
  let down = false;
  let moved = false;
  let sx = 0;
  let sy = 0;

  const onDown = (e) => {
    if (e.button !== 0) return;
    down = true;
    moved = false;
    sx = e.screenX;
    sy = e.screenY;
    PET.dragStart();
  };

  const onMove = (e) => {
    // 视线跟随：Live2DModel.focus 收的是画布像素，内部会先 toModelPosition
    // 逆变换再归一化。这里若先压成 -1..1，等于把整屏的输入都塞进模型左上角，
    // 光标怎么动眼神都不跟。
    if (model) {
      try {
        model.focus(e.clientX, e.clientY);
      } catch {
        /* 忽略 */
      }
    }

    if (!down) return;
    const dx = e.screenX - sx;
    const dy = e.screenY - sy;
    if (!moved && Math.abs(dx) + Math.abs(dy) > 5) moved = true;
    if (moved) PET.dragMove(dx, dy);
  };

  const onUp = (e) => {
    if (!down) return;
    down = false;
    PET.dragEnd();
    if (moved) return;
    // 聊天窗开着时，点击只用来查看内容或把它收起来，不再播动作：
    // 播动作会顺手追加一句台词，反而把用户正在看的消息挤掉。
    if (chatEl && chatEl.classList.contains("show")) {
      const overChat = !!(e && e.target && chatEl.contains(e.target));
      if (!overChat) hideChatWindow();
      return;
    }
    play("random");
  };

  window.addEventListener("pointerdown", onDown);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", () => {
    if (down) PET.dragEnd();
    down = false;
  });

  // 右键：交给宿主弹简版设置，位置取鼠标的屏幕坐标
  window.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    try {
      PET.contextMenu({ x: e.screenX, y: e.screenY });
    } catch {
      /* 忽略 */
    }
  });
}

/* ------------------------------------------------------------ 启动 */

/** 模型好了就直接做；没好就先记下来，等 flushPendingCommands 回放。 */
function runOrQueue(fn) {
  if (modelReady) {
    fn();
    return;
  }
  if (pendingCommands.length >= PENDING_COMMANDS_MAX) pendingCommands.shift();
  pendingCommands.push(fn);
}

/** 模型侧可用了（或确定起不来）：之后新来的指令不再排队。 */
function markModelReady() {
  modelReady = true;
  flushPendingCommands();
}

/**
 * 模型 ready（或确定起不来）后，把这段窗口期攒下的指令按顺序执行一遍。
 *
 * 配置没到就先等等——它决定这条指令是进聊天窗还是气泡、要不要朗读。
 * CONFIG_GRACE_MS 内还没等到，就照常回放，别让调用方一直等着。
 */
function flushPendingCommands(force = false) {
  if (!modelReady) return;
  if (!configApplied && !force) {
    if (!flushTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = 0;
        flushPendingCommands(true);
      }, CONFIG_GRACE_MS);
    }
    return;
  }
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = 0;
  }
  while (pendingCommands.length) {
    const fn = pendingCommands.shift();
    try {
      fn();
    } catch (e) {
      PET.log("待执行指令失败", String(e && e.message ? e.message : e));
    }
  }
}

/** 宿主改了配置：尺寸 / 聊天窗 / 语音都从这里同步。不依赖模型，随时可应用。 */
function applyConfig(payload) {
  if (!payload) return;

  const nextRatio = Number(payload.personRatio);
  const nextZoom = Number(payload.modelZoom);
  if (Number.isFinite(nextRatio) && nextRatio > 0.1 && nextRatio <= 1) personRatio = nextRatio;
  if (Number.isFinite(nextZoom) && nextZoom > 0.1 && nextZoom <= 3) modelZoom = nextZoom;

  // 窗口尺寸只在这个时候更新——用户主动调大小。
  // 拖动时窗口哪怕被系统推了 1~2px，也不会再改变模型的缩放。
  const nextW = Number(payload.width);
  const nextH = Number(payload.height);
  if (Number.isFinite(nextW) && nextW >= 160) layoutWidth = nextW;
  if (Number.isFinite(nextH) && nextH >= 180) layoutHeight = nextH;

  if (payload.chatEnabled != null) {
    const nextChat = payload.chatEnabled !== false;
    // 只在「开 → 关」这一下收窗：每次广播都收的话，
    // 别处刚显示出来的内容会被下一次刷新顺手抹掉。
    if (chatEnabled && !nextChat) hideChatWindow();
    chatEnabled = nextChat;
  }
  if (payload.chatHoldSec != null) chatHoldSec = clampNum(payload.chatHoldSec, 4, 600, chatHoldSec);
  if (payload.chatMaxMessages != null) chatMaxMessages = clampNum(payload.chatMaxMessages, 1, 20, chatMaxMessages);

  if (payload.voiceEnabled != null) {
    // 这里只改开关。正在念的那一条要不要停，由单独的 voice-stop 指令决定：
    // 配置快照里的 voiceEnabled 常常一直是 false，靠它判断会在
    // 「正在试听 + 顺手抓了张屏」时把试听掐断。
    voiceEnabled = !!payload.voiceEnabled;
  }
  if (payload.voiceRate != null) voiceRate = clampNum(payload.voiceRate, 0.5, 2, 1);
  if (payload.voiceVolume != null) voiceVolume = clampNum(payload.voiceVolume, 0, 1, 1);
  if (payload.voicePitch != null) voicePitch = clampNum(payload.voicePitch, 0.5, 2, 1);
  if (payload.voiceName != null) voiceName = String(payload.voiceName || "");

  layout();
  mark("config-applied", {
    ratio: personRatio,
    zoom: modelZoom,
    width: layoutWidth,
    height: layoutHeight,
    chat: chatEnabled,
    voice: voiceEnabled,
  });

  // 配置到手：窗口期攒下的指令现在可以按用户真正的开关回放了
  configApplied = true;
  flushPendingCommands();
}

/**
 * 一开始就挂上宿主的 IPC 监听。
 *
 * 这些必须在 boot() 的任何 await / return 之前完成：窗口在 Live2D
 * 解码前就已经是 alive 状态，晚注册就会丢指令。
 */
function bindHostMessages() {
  PET.onSay((payload) => {
    // 记下来：开场招呼看到这个标志就不播了，免得顶掉这条
    hostSpoke = true;
    const forceVoice = !!(payload && payload.forceVoice);
    const generation = voiceStopGeneration;
    runOrQueue(() => {
      // 排队期间点过静音：这条试听作废，只把文字显示出来
      if (forceVoice && generation !== voiceStopGeneration) {
        say(Object.assign({}, payload, { forceVoice: false, muteVoice: true }));
        return;
      }
      say(payload);
    });
  });
  PET.onPlay((payload) => {
    // 动作也会带一句台词：让它也算「宿主开过口」，免得开场招呼把它顶掉
    hostSpoke = true;
    runOrQueue(() => play((payload && payload.name) || "random"));
  });
  PET.onClickThrough(() => {
    document.body.style.cursor = "default";
  });

  // 聊天窗的显示/清空指令
  PET.onChat((payload) => {
    const action = payload && payload.action;
    if (action === "clear") clearChat();
    else showChatWindow();
  });

  // 宿主改了配置
  PET.onConfig((payload) => applyConfig(payload));

  // 用户明确要求静音：立刻停掉正在念的那一条（含试听），并作废还在排队的试听
  if (typeof PET.onVoiceStop === "function") {
    PET.onVoiceStop(() => {
      voiceStopGeneration += 1;
      stopSpeaking();
      mark("voice-stopped");
    });
  }
}

async function boot() {
  mark("boot-start", {
    pixi: typeof PIXI,
    pixiVer: window.PIXI ? String(PIXI.VERSION || "?") : "-",
    hasApp: window.PIXI ? typeof PIXI.Application : "-",
    live2d: typeof (window.PIXI && PIXI.live2d),
    core: typeof window.Live2DCubismCore,
    pet: typeof window.cyrenePet,
    ratio: personRatio,
    zoom: modelZoom,
  });

  if (typeof PIXI === "undefined") {
    hint("PIXI 没加载起来，检查 assets/vendor 里的三个 js", true);
    // 模型没有也能显示气泡：把排队的指令放出去，别让调用方白等
    markModelReady();
    return;
  }
  if (!PIXI.live2d || !PIXI.live2d.Live2DModel) {
    hint("Live2D 运行库没注册成功，检查 cubism4.min.js 与 live2dcubismcore.min.js 的加载顺序", true);
    markModelReady();
    return;
  }
  if (typeof Live2DCubismCore === "undefined") {
    hint("Cubism Core 没加载，模型解析不了", true);
    markModelReady();
    return;
  }

  hint("人家正在醒过来……");
  mark("libs-ok");

  app = new PIXI.Application({
    resizeTo: window,
    backgroundAlpha: 0,
    transparent: true,
    antialias: true,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
    powerPreference: "high-performance",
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
    hint("模型没读出来：" + (e && e.message ? e.message : String(e)), true);
    mark("model-error", String(e && e.stack ? e.stack : e).slice(0, 400));
    markModelReady();
    return;
  }

  mark("model-loaded", { w: Math.round(model.width), h: Math.round(model.height) });

  app.stage.addChild(model);
  layout();
  hideHint();

  // 呼吸：整体极轻微地上下浮动，幅度随身高走
  let t = 0;
  app.ticker.add(() => {
    t += app.ticker.deltaMS / 1000;
    breathe(Math.sin(t * 1.15) * 2.2);
  });

  // 开场招呼：宿主这段时间里已经让它说过话就跳过，
  // 别把排队回放的那句顶掉，也别 cancel 正在朗读的语音
  setTimeout(() => {
    if (hostSpoke) return;
    say({ text: "嗨♪ 人家在这儿呢。" });
    try {
      model.motion("Start", 0, 3);
    } catch {
      /* 没这个组就算了 */
    }
  }, 700);

  PET.log("模型就绪", Math.round(model.width), "x", Math.round(model.height));

  // 监听器在 bindHostMessages() 里早就挂上了；这里把窗口期攒的指令放出来
  markModelReady();

  // 告诉宿主「我准备好了」，请它把当前配置推一遍
  try {
    PET.ready();
  } catch {
    /* 忽略 */
  }

  // 窗口尺寸基准已经由配置锁定，resize 只在还没拿到配置时兜一次。
  // 拖动窗口时 Windows 会发来 1~2px 的假 resize，这种抖动不能让模型重新缩放。
  window.addEventListener("resize", () => {
    if (!layoutWidth || !layoutHeight) layout();
  });
}

// 监听器必须早于 boot()：窗口在模型解码前就已经能收到主进程的消息
bindHostMessages();
bindInput();

// 先跟宿主握手要配置，再开始解码模型。
// 模型解码可能要好几百毫秒甚至更久，这期间配置就能落地；
// 放到模型就绪之后再要，启动期排队的 say 会先用默认开关执行一遍。
try {
  PET.ready();
} catch {
  /* 忽略 */
}

boot().catch((e) => {
  hint("启动失败：" + (e && e.message ? e.message : String(e)), true);
  PET.log("boot 失败", String(e && e.stack ? e.stack : e));
  // boot 中途抛错时也要把排队的指令放出去，否则调用方会一直等到超时
  markModelReady();
});
