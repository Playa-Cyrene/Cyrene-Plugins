/**
 * 昔涟 · 桌面 Live2D 桌宠（cyrene-pet-live）—— Cyrene 插件入口
 *
 * 和 DSH 版的区别：
 *   · 不再 spawn 一只独立 Electron，也不开 HTTP 控制口；
 *   · 窗口直接由 Cyrene 主进程创建，插件和窗口用 IPC 说话；
 *   · 模型、vendor、页面都从插件目录里读，装完即用。
 *
 * 窗口半边在 runtime/：
 *   index.html   透明页面骨架 + 气泡
 *   preload.js   窄通道（只暴露气泡 / 动作 / 拖动 / 日志）
 *   renderer.js  PIXI + Cubism 渲染
 */
"use strict";

const path = require("node:path");
const fs = require("node:fs");

const PLUGIN_ID = "cyrene-pet-live";
const PLUGIN_VERSION = "0.6.2";
const ch = (name) => `plugin:${PLUGIN_ID}:${name}`;

const ROOT = __dirname;
const RUNTIME_DIR = path.join(ROOT, "runtime");
const ENTRY_HTML = path.join(RUNTIME_DIR, "index.html");
const PRELOAD_JS = path.join(RUNTIME_DIR, "preload.js");
const SETTINGS_HTML = path.join(RUNTIME_DIR, "settings.html");
const SETTINGS_PRELOAD = path.join(RUNTIME_DIR, "settings-preload.js");
const MINI_HTML = path.join(RUNTIME_DIR, "mini.html");
const MINI_W = 300;
const MINI_H = 545;

/** 整体大小 = 1 的时候的窗口尺寸，调大小都以它为基准。 */
const BASE_W = 460;
const BASE_H = 580;

/**
 * 窗口单边像素上限。
 * loadConfig() 读配置时按它收，fitToScreen() 也算它——两处必须是同一个数，
 * 否则用户存下 3000，重启被读成 2000，比例和尺寸都会对不上。
 */
const MAX_SIDE = 2000;

const DEFAULT_CONFIG = {
  width: BASE_W,
  height: BASE_H,
  /** 模型占窗口高度的上限（0.3–1），宽度先撞线时它不起作用，保留作微调 */
  personRatio: 0.98,
  /** 模型本体缩放：1 = 自适应铺满，>1 会略微裁边，<1 会变小 */
  modelZoom: 1,
  clickThrough: false,
  x: null,
  y: null,
  showOnEnable: true,

  /* ---------------- 读屏 ---------------- */
  /** 定时抓屏总开关：开着才会按间隔截图，供昔涟看 */
  watchEnabled: false,
  /** 抓一次屏的间隔秒数 */
  watchIntervalSec: 300,
  /** 抓屏缩略图尺寸 */
  watchWidth: 1280,
  watchHeight: 720,
  /** 抓屏后是否在下一轮对话里主动提醒昔涟去看 */
  watchNotify: true,
  /** 抓屏后是否要求昔涟给出评价（她读图说话，说完整条链路才算完） */
  watchEvaluate: true,
  /**
   * 截图存放目录。留空 = 插件私有存储下的 shots/。
   * 填绝对路径（或相对插件目录的路径）可把图放到对话侧 Read 读得到的位置——
   * project-read-only 档位只允许读工作区，插件私有存储会被拒绝。
   */
  shotDir: "",

  /* ---------------- 聊天窗口 ---------------- */
  /** 用头顶的聊天窗口承接她的话（关掉就退回单条气泡） */
  chatEnabled: true,
  /** 最后一条消息之后多久收起窗口（秒） */
  chatHoldSec: 24,
  /** 聊天窗里最多留几条 */
  chatMaxMessages: 8,

  /* ---------------- 语音 ---------------- */
  /** 她说话时是否朗读。默认关，别一上来就吵人 */
  voiceEnabled: false,
  voiceRate: 1,
  voiceVolume: 1,
  voicePitch: 1,
  /** 指定音色名，留空自动挑中文音色 */
  voiceName: "",
};

/* ------------------------------------------------------------ 状态 */

let currentCtx = null;
let win = null;
let panel = null;
let panelLoading = null;
let ipcHandlers = [];
let ipcInvokes = [];
let dragging = null;
let cfg = { ...DEFAULT_CONFIG };
let opening = null;
let bootTimer = 0;
let sizeVerifyTimer = 0;
/** 「临时放开 resizable → 改完锁回」的锁回定时器，拖动开始时必须能立刻取消 */
let resizeLockTimer = 0;
let rebuildAttempts = 0;
let miniPanel = null;
let miniLoading = null;
/** 读屏定时器 */
let watchTimer = 0;
/**
 * 自动抓屏的代次。关闭读屏或停用插件时 +1：
 * 已经在等桌面截图接口返回的那一次抓屏，回来时发现自己过期就不落盘、不入队。
 */
let watchGeneration = 0;
/** 插件是否还在跑。unregister 之后进行中的抓屏一律作废。 */
let pluginAlive = true;
/** 最近一次自动抓屏的结果，供提示词与面板读取 */
let lastShot = null;
/** 抓了图还没评价的那一条：{ path, at, asked } */
let pendingReview = null;
/**
 * 被新截图顶下来的旧待办：{ path, at, asked }。
 * 一次 Read 加模型回复可能超过抓屏间隔，pendingReview 会被下一张覆盖；
 * 旧的这张不能就这么丢了，先记在这里，等它的评价回来时按路径核销。
 */
const REVIEW_BACKLOG_MAX = 3;
const reviewBacklog = [];

function electron() {
  // 延迟到真正要用的时候再解析，加载阶段不碰窗口
  // eslint-disable-next-line global-require
  return require("electron");
}

/** pet.log 的上限：超过就只留最近一半，避免长期开着把磁盘写满 */
const LOG_MAX_BYTES = 1024 * 1024;

function log(...args) {
  const line = `[${new Date().toISOString()}] v${PLUGIN_VERSION} ${args
    .map((a) => (typeof a === "string" ? a : safeJson(a)))
    .join(" ")}`;
  try {
    if (currentCtx && typeof currentCtx.log === "function") currentCtx.log("[cyrene-pet-live]", ...args);
  } catch {
    /* 忽略 */
  }
  try {
    const file = path.join(dataDir(), "pet.log");
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) {
        const raw = fs.readFileSync(file, "utf8");
        fs.writeFileSync(file, raw.slice(-Math.floor(LOG_MAX_BYTES / 2)), "utf8");
      }
    } catch {
      /* 文件还不存在，交给下面的 append 新建 */
    }
    fs.appendFileSync(file, line + "\n", "utf8");
  } catch {
    /* 日志写不下就算了 */
  }
}

/* ------------------------------------------------------------ 配置 */

function loadConfig(ctx) {
  let saved = null;
  try {
    saved = ctx.storage && typeof ctx.storage.get === "function" ? ctx.storage.get("config") : null;
  } catch {
    saved = null;
  }
  const next = { ...DEFAULT_CONFIG, ...(saved && typeof saved === "object" ? saved : {}) };
  // 下限要和 fitToScreen / 设置界面一致：35% 大约是 161×203，
  // 这里若卡 200×220，用户存下的合法小尺寸重启后会被悄悄放大。
  next.width = clampNumber(next.width, 160, MAX_SIDE, DEFAULT_CONFIG.width);
  next.height = clampNumber(next.height, 180, MAX_SIDE, DEFAULT_CONFIG.height);
  next.personRatio = clampNumber(next.personRatio, 0.3, 1, DEFAULT_CONFIG.personRatio);
  next.modelZoom = clampNumber(next.modelZoom, 0.3, 2.5, DEFAULT_CONFIG.modelZoom);
  next.clickThrough = !!next.clickThrough;

  // 读屏
  next.watchEnabled = !!next.watchEnabled;
  next.watchNotify = next.watchNotify !== false;
  next.watchEvaluate = next.watchEvaluate !== false;

  // 聊天窗
  next.chatEnabled = next.chatEnabled !== false;
  next.chatHoldSec = Math.round(clampNumber(next.chatHoldSec, 4, 600, DEFAULT_CONFIG.chatHoldSec));
  next.chatMaxMessages = Math.round(clampNumber(next.chatMaxMessages, 1, 20, DEFAULT_CONFIG.chatMaxMessages));

  // 语音
  next.voiceEnabled = !!next.voiceEnabled;
  next.voiceRate = clampNumber(next.voiceRate, 0.5, 2, DEFAULT_CONFIG.voiceRate);
  next.voiceVolume = clampNumber(next.voiceVolume, 0, 1, DEFAULT_CONFIG.voiceVolume);
  next.voicePitch = clampNumber(next.voicePitch, 0.5, 2, DEFAULT_CONFIG.voicePitch);
  next.voiceName = typeof next.voiceName === "string" ? next.voiceName.slice(0, 120) : "";
  next.watchIntervalSec = Math.round(clampNumber(next.watchIntervalSec, 30, 3600, DEFAULT_CONFIG.watchIntervalSec));
  next.watchWidth = Math.round(clampNumber(next.watchWidth, 320, 3840, DEFAULT_CONFIG.watchWidth));
  next.watchHeight = Math.round(clampNumber(next.watchHeight, 200, 2160, DEFAULT_CONFIG.watchHeight));
  next.shotDir = typeof next.shotDir === "string" ? next.shotDir.trim().slice(0, 400) : "";
  return next;
}

/**
 * 写入配置。
 *
 * 事务语义：先算出完整的 next，落盘成功之后才更新内存 cfg。
 * 落盘失败时内存保持原样，调用方拿到 ok:false——不能把没存住当成已生效。
 *
 * 返回：
 *   ok        这次修改是否已经生效（内存 cfg 是否更新）
 *   persisted 是否真的写进了存储（重启后还在）
 *   message   失败原因；完全成功时为空串
 *   config    实际生效的配置（失败时是旧配置）
 *
 * storage 不可用（宿主没给 storage，或没有 set）属于「能生效但存不下」：
 * ok:true、persisted:false。这时插件照常运行，但结果里明确标出没落盘，
 * 调用方必须据此如实提示，不能报成「已保存」。
 * storage.set 抛错属于「连内存都不改」：ok:false、persisted:false。
 */
function saveConfig(patch) {
  const next = { ...cfg, ...(patch && typeof patch === "object" ? patch : {}) };

  if (!currentCtx || !currentCtx.storage || typeof currentCtx.storage.set !== "function") {
    cfg = next;
    const message = "宿主没有可用的存储，配置只在本次运行内有效";
    log("配置未持久化", message, safeJson(patch));
    return { ok: true, persisted: false, message, config: cfg };
  }

  try {
    currentCtx.storage.set("config", next);
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    log("配置保存失败", message);
    return { ok: false, persisted: false, message, config: cfg };
  }

  cfg = next;
  return { ok: true, persisted: true, message: "", config: cfg };
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 插件自己的数据目录，放截图和日志。 */
function dataDir() {
  try {
    if (currentCtx && currentCtx.storage && typeof currentCtx.storage.rootDir === "function") {
      return currentCtx.storage.rootDir();
    }
  } catch {
    /* 落到下面兜底 */
  }
  try {
    return path.join(electron().app.getPath("userData"), "plugin-data", PLUGIN_ID);
  } catch {
    return path.join(ROOT, "plugin-data");
  }
}

/**
 * 截图落到哪里。
 * 默认是插件私有存储下的 shots/；如果配置了 shotDir，就用它——
 * 有些权限档位（比如 project-read-only）只允许对话侧读工作区，
 * 私有存储里的图会被 Read 拒掉，这时把目录指到工作区内就能走通。
 *
 * create = false 时只算路径、不碰磁盘。状态查询、配置快照这类声明为只读的地方
 * 必须用它——否则「看一眼状态」会顺手把目录建出来，宿主按 safe 放行的操作
 * 实际带了文件写入。
 */
function shotsDir({ create = true } = {}) {
  const custom = cfg && typeof cfg.shotDir === "string" ? cfg.shotDir.trim() : "";
  const dir = custom ? (path.isAbsolute(custom) ? custom : path.resolve(ROOT, custom)) : path.join(dataDir(), "shots");
  if (!create) return dir;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* 忽略 */
  }
  return dir;
}

/** 截图留存上限：读屏每 30 秒一张，不封顶的话一天就能堆满磁盘。 */
const SHOTS_KEEP = 20;

/**
 * 本插件自己生成的截图名：screen-<stamp>.png / self-<stamp>.png。
 *
 * shotDir 可以指向工作区里已有的目录（见 shotsDir 注释），那边还躺着项目自己的图。
 * 名字只是第二道闸：真正的所有权判断靠下面的截图索引，
 * 这里负责「形状不对的，连索引都不必查」。
 *
 * 而且不能只认前缀：用户自己的 screen-design.png、self-portrait.png 同样长得像。
 * 这里锚定 stamp() 实际产出的格式 YYYYMMDD-HHmmss-SSS，只放行这个形状的文件名，
 * 认不出来的一律当别人的图，宁可留着自己看也不删。
 *
 * 末尾的可选序号来自 writeShotFile()：同一毫秒并发抓屏会撞名，那里会加 -1、-2 重试。
 */
const SHOT_NAME_RE = /^(?:screen|self)-\d{8}-\d{6}-\d{3}(?:-\d{1,3})?\.png$/;

/* ------------------------------------------------------- 截图索引 */

/**
 * 截图索引：只登记「本插件确实写入过」的文件。
 *
 * 文件名不是所有权证明。shotDir 可以指向工作区，用户自己的
 * screen-20261210-120000-123.png 和插件产物同名同格式，
 * 只按名字清理就会删掉别人的文件，而且不可逆。
 * 所以落盘时把完整路径记下来，清理时只认索引里的条目；
 * 索引之外的文件，哪怕名字一模一样，也一律不碰。
 *
 * 索引损坏按「一条都不认」处理：这一轮不清理，也不删任何文件。
 */
const SHOT_INDEX_NAME = "shots-index.json";
const SHOT_INDEX_VERSION = 1;
/** 索引条数上限；超出时优先保留还在等评价的那些。 */
const SHOT_INDEX_MAX = 500;

function shotIndexFile() {
  return path.join(dataDir(), SHOT_INDEX_NAME);
}

/** 统一成绝对路径；失败返回空串，调用方按「不可信」处理。 */
function normalizeShotPath(target) {
  try {
    const raw = String(target == null ? "" : target).trim();
    if (!raw) return "";
    return path.resolve(raw);
  } catch {
    return "";
  }
}

/** Windows 下路径不区分大小写，比较前统一大小写。 */
function shotPathKey(target) {
  const full = normalizeShotPath(target);
  if (!full) return "";
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function samePath(a, b) {
  const left = shotPathKey(a);
  const right = shotPathKey(b);
  return !!left && left === right;
}

/**
 * 读索引。
 * ok=false 表示索引不可信（坏了 / 结构不认识），调用方必须跳过清理。
 */
function readShotIndex() {
  let raw = null;
  try {
    raw = fs.readFileSync(shotIndexFile(), "utf8");
  } catch (e) {
    // 还没抓过图时索引本来就不存在，这是正常情况
    if (e && e.code === "ENOENT") return { ok: true, entries: [] };
    log("截图索引读取失败", e && e.message ? e.message : String(e));
    return { ok: false, entries: [] };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log("截图索引不是合法 JSON，这轮不清理");
    return { ok: false, entries: [] };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== SHOT_INDEX_VERSION ||
    !Array.isArray(parsed.files)
  ) {
    log("截图索引结构不认识，这轮不清理");
    return { ok: false, entries: [] };
  }

  const entries = [];
  const seen = new Set();
  for (const item of parsed.files) {
    if (!item || typeof item !== "object") continue;
    const full = normalizeShotPath(item.path);
    const at = Number(item.at);
    // path / at 类型不对、时间为负、名字不像插件产物的，一律丢弃
    if (!full || !Number.isFinite(at) || at <= 0) continue;
    if (!SHOT_NAME_RE.test(path.basename(full))) continue;
    const key = shotPathKey(full);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    entries.push({ path: full, at });
  }
  return { ok: true, entries };
}

/** 原子写索引：先写 .tmp 再改名，避免读到写了一半的 JSON。 */
function writeShotIndex(entries) {
  const file = shotIndexFile();
  const tmp = `${file}.tmp`;
  const body = JSON.stringify({ version: SHOT_INDEX_VERSION, files: entries });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, body, "utf8");
  fs.renameSync(tmp, file);
}

/**
 * 索引超过上限时裁剪。
 * 还在等评价的截图先保住，剩下的按登记时间从新到旧补足名额；
 * 受保护的条目自己就超过上限时全部保留——宁可索引大一点，也不能清掉待办图。
 */
function trimShotIndex(entries, protect = []) {
  if (entries.length <= SHOT_INDEX_MAX) return entries;

  const protectedKeys = new Set();
  for (const p of Array.isArray(protect) ? protect : [protect]) {
    const key = shotPathKey(p);
    if (key) protectedKeys.add(key);
  }

  const kept = [];
  const normal = [];
  for (const entry of entries) {
    if (protectedKeys.has(shotPathKey(entry.path))) kept.push(entry);
    else normal.push(entry);
  }
  normal.sort((a, b) => b.at - a.at);
  const room = Math.max(0, SHOT_INDEX_MAX - kept.length);
  return kept.concat(normal.slice(0, room)).sort((a, b) => a.at - b.at);
}

/**
 * 登记一张刚落盘的截图。
 * 索引写不进去只记日志：图已经写成功了，不能因为记账失败让调用方以为截图没成。
 */
function rememberShot(file) {
  const full = normalizeShotPath(file);
  if (!full) return;
  try {
    const idx = readShotIndex();
    if (!idx.ok) {
      // 坏索引先留个备份，再从空表重建，避免历史记录被无声覆盖
      try {
        fs.renameSync(shotIndexFile(), `${shotIndexFile()}.bad-${Date.now()}`);
      } catch {
        /* 备份不了就算了，下面照样重建 */
      }
    }
    const entries = (idx.ok ? idx.entries : []).filter((entry) => !samePath(entry.path, full));
    entries.push({ path: full, at: Date.now() });
    writeShotIndex(trimShotIndex(entries, unresolvedShotPaths()));
  } catch (e) {
    log("截图索引写入失败", e && e.message ? e.message : String(e));
  }
}

/**
 * 落盘一张截图，保证文件名唯一。
 *
 * stamp() 只到毫秒，两次抓屏落在同一毫秒时路径会完全一样；
 * 普通 writeFileSync 会静默覆盖前一张，两个调用都回报成功，
 * 但先返回的那个路径已经指向后一次的画面，后续 Read 和按 shot 核销就都错位了。
 * 这里用 wx 排他创建，撞上就加序号重试。
 */
function writeShotFile(prefix, png) {
  const dir = shotsDir();
  const base = `${prefix}-${stamp()}`;
  for (let i = 0; i < 50; i++) {
    const file = path.join(dir, i === 0 ? `${base}.png` : `${base}-${i}.png`);
    try {
      fs.writeFileSync(file, png, { flag: "wx" });
      // 只登记真正写成功的这一张；登记失败不影响本次截图
      rememberShot(file);
      return file;
    } catch (e) {
      if (e && e.code === "EEXIST") continue;
      throw e;
    }
  }
  throw new Error("截图文件名连续冲突，这次没能落盘");
}

/**
 * 还在等评价的截图路径。
 *
 * pendingReview / reviewBacklog 里的路径会被 Prompt Provider 下一轮继续要求 Read，
 * 文件被清理掉，这条待办就永远补不上了——所以清理时必须整批保住，不能只保最新那张。
 */
function unresolvedShotPaths() {
  const list = [];
  if (pendingReview && pendingReview.path) list.push(pendingReview.path);
  for (const item of reviewBacklog) {
    if (item && item.path) list.push(item.path);
  }
  return list;
}

/**
 * 只留最近 keep 张截图。
 *
 * 候选只来自索引登记过的文件，并且删除前还要过三道闸：
 *   1. 规范化后的路径必须直接位于当前 shotsDir 内（越界记录只摘掉、不删文件）；
 *   2. 文件名仍要符合 SHOT_NAME_RE（索引被改坏也不能变成任意删除）；
 *   3. 受保护的（待评价 / 显式传入）按完整路径比对，一律保留。
 *
 * 索引不可信时整轮跳过：宁可这次不清理，也不能误删。
 */
function pruneShots(keep = SHOTS_KEEP, protect = "") {
  try {
    const dir = normalizeShotPath(shotsDir());
    if (!dir) return;

    // 完整路径比较：不同目录下可能有同名文件
    const protectedPaths = [];
    for (const item of unresolvedShotPaths()) protectedPaths.push(item);
    for (const p of Array.isArray(protect) ? protect : [protect]) {
      if (p) protectedPaths.push(p);
    }

    const idx = readShotIndex();
    if (!idx.ok) {
      log("截图索引不可用，这轮不清理");
      return;
    }

    const alive = [];
    const candidates = [];
    let presentProtected = 0;

    for (const entry of idx.entries) {
      const full = normalizeShotPath(entry.path);
      if (!full) continue;

      // 只处理直接位于当前截图目录内的文件；越界记录摘掉，文件不碰
      if (!samePath(path.dirname(full), dir)) continue;
      if (!SHOT_NAME_RE.test(path.basename(full))) continue;

      let stat = null;
      try {
        stat = fs.statSync(full);
      } catch {
        // 文件已经不在：这条记录失效，摘掉即可
        continue;
      }
      if (!stat.isFile()) continue;

      if (protectedPaths.some((p) => samePath(p, full))) {
        presentProtected += 1;
        alive.push(entry);
        continue;
      }
      candidates.push({ entry, full, at: entry.at });
    }

    // 新的排前面；受保护的已经排除，剩下的从第 keep 张开始删
    candidates.sort((a, b) => b.at - a.at);
    const keepCount = Math.max(0, keep - presentProtected);
    const survivors = candidates.slice(0, keepCount);
    const doomed = candidates.slice(keepCount);

    for (const item of doomed) {
      try {
        fs.unlinkSync(item.full);
      } catch {
        // 被占用之类，下次再清；这条记录继续留着
        survivors.push(item);
      }
    }

    const nextIndex = alive.concat(survivors.map((item) => item.entry)).sort((a, b) => a.at - b.at);
    try {
      writeShotIndex(trimShotIndex(nextIndex, protectedPaths));
    } catch (e) {
      log("截图索引写入失败", e && e.message ? e.message : String(e));
    }
  } catch (e) {
    /* 清理失败不影响抓屏 */
    log("截图清理失败", e && e.message ? e.message : String(e));
  }
}

/* ------------------------------------------------------------ 窗口 */

function isAlive() {
  return !!(win && !win.isDestroyed());
}

/**
 * 页面加载完之前，webContents.send() 不会报错，但渲染层的监听还没挂上，
 * 指令就这么掉在地上了。
 *
 * isAlive() 只看 BrowserWindow 还在不在，覆盖不到「win 已赋值、loadFile() 还没完成」
 * 这一段；自动开窗 / 重建期间正好来一条 say 或 play，就会「回报成功但没显示」。
 * 所以窗口活着但页面没 ready 时先排队，did-finish-load 之后再补发。
 */
const pendingSends = [];
const PENDING_SENDS_MAX = 32;
let pageReady = false;

/**
 * 待补发的配置快照，只留最新一份。
 *
 * 设置页拖滑块时每 90ms 就广播一次完整配置。以前它和 say / play 共用同一个队列
 * 和同一个上限，连着调几十下缩放就能把已经向调用方回报成功的用户指令挤掉，
 * 页面加载完之后只说得出配置、说不出话。配置是幂等快照，留最新一份就够，
 * 单独放一边，不占指令的容量。
 */
let pendingConfig = null;

function flushPendingSends() {
  // 配置先到：渲染层拿到开关后才回放指令，那句打招呼才知道该进聊天窗还是气泡
  if (pendingConfig) {
    const item = pendingConfig;
    pendingConfig = null;
    if (isAlive() && item.win === win) {
      try {
        item.win.webContents.send(item.channel, item.payload);
      } catch {
        /* 刚好关掉了，这份就丢 */
      }
    }
  }

  while (pendingSends.length) {
    const item = pendingSends.shift();
    // 窗口换了一茬，旧指令不要补到新页面上
    if (!isAlive() || item.win !== win) continue;
    try {
      item.win.webContents.send(item.channel, item.payload);
    } catch {
      /* 刚好关掉了，这条就丢 */
    }
  }
}

/** 发给桌宠页面的唯一入口：页面就绪前先排队，就绪后统一补发。 */
function sendToPet(channel, payload) {
  if (!isAlive()) return false;
  if (!pageReady) {
    // 配置走单独槽位，只保留最新；其余指令按上限排队
    if (channel === ch("config")) {
      pendingConfig = { channel, payload, win };
      return true;
    }
    if (pendingSends.length >= PENDING_SENDS_MAX) pendingSends.shift();
    pendingSends.push({ channel, payload, win });
    return true;
  }
  try {
    win.webContents.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * 用户此刻期望窗口是否可见。
 *
 * ensureWindow({ show }) 传进来的只是「建完之后要不要显示」这一次的意图。
 * 如果 loadFile() 还没完成就有人调用 hide，那个局部参数不会变，
 * ready-to-show 和加载完成后的兜底就会把窗口又显示出来，隐藏请求被吃掉。
 * 所以可见性记成模块级状态：showWindow / hideWindow 都改它，异步回调一律读它。
 */
let wantVisible = false;

/**
 * 显隐请求的代次。
 *
 * 一次 show 可能要等 ensureWindow() 把 loadFile() 走完才回来。等待期间用户点了 hide，
 * hideWindow 已经把 wantVisible 改成 false 并回报成功，可那个 await 一恢复就无条件
 * 再调 showWindow()，又把期望值翻回 true、把窗口显示出来——后到的隐藏请求被吃掉。
 * 所以每个请求领一个号，恢复后先比号：号变了说明有更新的显隐请求，这次就别动手。
 */
let visibilitySeq = 0;

/** 领一个显隐请求号，供 await 之后校验。 */
function nextVisibilityTicket() {
  visibilitySeq += 1;
  return visibilitySeq;
}

/**
 * 显式静音的代次。
 *
 * 试听在窗口没起来时会先 await 开窗再补 700ms，这段等待里用户点了「一键静音」，
 * voice-stop 先发出去，可等待一结束那条 forceVoice 又发出去，声音照样响。
 * 渲染层的代次只保护「已经收到」的消息，管不到还留在主进程手里的这一条。
 * 所以静音时把号推一格，试听恢复后先比号，号变了就不发。
 */
let voiceStopSeq = 0;

function showWindow() {
  wantVisible = true;
  nextVisibilityTicket();
  if (!isAlive()) return false;
  try {
    win.showInactive();
    win.setAlwaysOnTop(true, "screen-saver");
  } catch {
    return false;
  }
  // 设置页 / 右键快捷面板靠 config-changed 刷新「桌宠在不在桌面上」。
  // 显隐不广播的话，它们会一直画着上一次的快照，直到别处无关的配置更新。
  broadcastConfig();
  return true;
}

function hideWindow() {
  wantVisible = false;
  nextVisibilityTicket();
  if (!isAlive()) return false;
  try {
    win.hide();
  } catch {
    return false;
  }
  // 同上：隐藏也要让开着的设置页立刻知道 visible 已经变成 false
  broadcastConfig();
  return true;
}

async function ensureWindow({ show = true } = {}) {
  // 这一次调用表达的是「之后希望它可见 / 不可见」，写进模块状态。
  // 加载过程中真正的 show / hide 会改写它，下面两处回调都读最终值。
  wantVisible = !!show;
  if (isAlive()) {
    if (show) showWindow();
    return win;
  }
  if (opening) return opening;

  // created 提到外面：loadFile 拒绝时要能在 catch 里把它销毁掉，
  // 只把 win 置空会把那个原生窗口和它的渲染进程永远留在宿主里
  let created = null;

  opening = (async () => {
    const { app, BrowserWindow, screen, shell } = electron();
    await app.whenReady();

    if (currentCtx && currentCtx.signal && currentCtx.signal.aborted) return null;

    // 首次创建还没有窗口，按鼠标所在屏算出初始右下角
    const area = workArea(screen.getCursorScreenPoint());
    const rawWidth = Math.round(cfg.width);
    const rawHeight = Math.round(cfg.height);
    // 注意：Number(null) === 0，不能用 isFinite(Number(x)) 判断「有没有存过位置」
    const hasX = cfg.x !== null && cfg.x !== undefined && Number.isFinite(Number(cfg.x));
    const hasY = cfg.y !== null && cfg.y !== undefined && Number.isFinite(Number(cfg.y));
    const wantX = hasX ? Math.round(Number(cfg.x)) : Math.round(area.x + area.width - rawWidth - 24);
    const wantY = hasY ? Math.round(Number(cfg.y)) : Math.round(area.y + area.height - rawHeight - 8);

    // 存下来的位置可能属于一块已经拔掉的副屏；尺寸也可能超过当前工作区。
    // 先夹回真实存在的显示器，再拿这个边界去建窗口。
    const bounds = clampWindowBounds(wantX, wantY, rawWidth, rawHeight);
    const { x, y, width, height } = bounds;

    if (width !== rawWidth || height !== rawHeight) {
      // 建窗是主路径：配置存不下只影响下次启动，不能因此拒绝建窗
      const saved = saveConfig({ width, height });
      if (!saved.ok) log("窗口尺寸校正没能保存", saved.message);
      log("保存的窗口尺寸超出当前屏幕，已收缩", `${rawWidth}×${rawHeight}`, "→", `${width}×${height}`);
    } else if (x !== wantX || y !== wantY) {
      log("保存的窗口位置不在当前显示器内，已校正", `${wantX},${wantY}`, "→", `${x},${y}`);
    }

    created = new BrowserWindow({
      width,
      height,
      x,
      y,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      // 常态必须 resizable:false —— 否则 Windows 会把窗口边缘当成缩放热区，
      // 用户拖她的时候会顺手把窗口拉变形。
      // 程序改尺寸时由 applyWindowBox() 临时放开、改完立刻锁回。
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      alwaysOnTop: true,
      webPreferences: {
        preload: PRELOAD_JS,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        backgroundThrottling: false,
        spellcheck: false,
        // 渲染层靠这两个值算布局（页面脚本一加载就要用）
        additionalArguments: [
          `--cyrene-pet-ratio=${cfg.personRatio}`,
          `--cyrene-pet-zoom=${cfg.modelZoom}`,
        ],
      },
    });

    win = created;
    // 新窗口的页面还没加载，先别往里发指令
    pageReady = false;
    created.webContents.once("did-finish-load", () => {
      if (win !== created) return;
      pageReady = true;
      flushPendingSends();
    });

    try {
      created.setAlwaysOnTop(true, "screen-saver");
      created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      if (cfg.clickThrough) created.setIgnoreMouseEvents(true, { forward: true });
    } catch {
      /* 某些平台没有这些档位 */
    }

    // 建好就把尺寸钉死：min = max = 配置尺寸。
    // 之后系统无论怎么拖、怎么 snap，都改不动这个窗口的大小。
    applySizeGuard(width, height);

    created.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) {
        try {
          shell.openExternal(url);
        } catch {
          /* 忽略 */
        }
      }
      return { action: "deny" };
    });

    created.on("closed", () => {
      if (win === created) {
        win = null;
        pageReady = false;
        // 这些指令属于刚关掉的那个页面，别在下一个窗口上补发
        pendingSends.length = 0;
        pendingConfig = null;
      }
    });

    created.once("ready-to-show", () => {
      if (!isAlive() || win !== created) return;
      // 读模块级期望值，不用创建时的局部参数：加载期间可能已经被 hide 覆盖
      try {
        if (wantVisible) created.showInactive();
        else created.hide();
      } catch {
        /* 忽略 */
      }
    });

    await created.loadFile(ENTRY_HTML);
    // did-finish-load 是主路径；这里再兜一次，防止个别驱动上事件没等到
    if (win === created && !pageReady) {
      pageReady = true;
      flushPendingSends();
    }

    // 透明窗在个别驱动上不会触发 ready-to-show，这里兜一层，保证叫得出来。
    // 同样读 wantVisible：加载期间用户点了 hide，这里不能又把人显出来。
    if (wantVisible) {
      try {
        created.showInactive();
      } catch {
        /* 忽略 */
      }
    } else {
      try {
        created.hide();
      } catch {
        /* 忽略 */
      }
    }
    return created;
  })()
    .catch((e) => {
      log("桌面窗口起不来", e && e.message ? e.message : String(e));
      // loadFile 之类的失败会让这个窗口停在半成品状态：只把 win 置空，
      // 原生窗口和它的渲染进程就永远留在宿主里，unregister 也够不着。
      // 先销毁再清引用。
      if (created && typeof created.isDestroyed === "function" && !created.isDestroyed()) {
        try {
          created.destroy();
        } catch {
          /* 已经没了就算了 */
        }
      }
      if (win === created) win = null;
      pageReady = false;
      pendingSends.length = 0;
      pendingConfig = null;
      return null;
    })
    .finally(() => {
      opening = null;
    });

  return opening;
}

/* ------------------------------------------------------------ 尺寸 */

/**
 * 取一块屏幕的可用区域。
 *
 * 传 point（鼠标位置）就按那块屏算；不传时优先跟桌宠窗口，
 * 窗口还没起来才看鼠标在哪；最后才回主屏。
 * 多显示器下不能写死 getPrimaryDisplay，否则副屏上的桌宠会被搬回主屏。
 */
function workArea(point) {
  try {
    const screen = electron().screen;
    if (point && Number.isFinite(Number(point.x)) && Number.isFinite(Number(point.y))) {
      return screen.getDisplayNearestPoint({ x: Number(point.x), y: Number(point.y) }).workArea;
    }
    if (win && !win.isDestroyed()) {
      return screen.getDisplayMatching(win.getBounds()).workArea;
    }
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  } catch {
    return { x: 0, y: 0, width: 1920, height: 1080 };
  }
}

/**
 * 尺寸收进「屏幕装得下、且不超过 MAX_SIDE」的范围；超限时等比收，保持窗口比例。
 * 上限和 loadConfig() 用同一个数：不然 4K 屏上存下 3000，重启会被读成 2000。
 */
function fitToScreen(width, height, area = workArea()) {
  const maxW = Math.min(MAX_SIDE, Math.round(area.width * 0.95));
  const maxH = Math.min(MAX_SIDE, Math.round(area.height * 0.95));

  // 先算原始尺寸，再统一乘缩比；不要先各自 clamp，否则比例会歪
  const w = clampNumber(width, 160, Number.MAX_SAFE_INTEGER, BASE_W);
  const h = clampNumber(height, 180, Number.MAX_SAFE_INTEGER, BASE_H);
  const k = Math.min(1, maxW / w, maxH / h);

  return {
    width: Math.max(160, Math.round(w * k)),
    height: Math.max(180, Math.round(h * k)),
  };
}

/**
 * 把保存的窗口位置和尺寸夹回当前真实存在的显示器。
 *
 * 用户可能把桌宠拖到副屏，下次启用时副屏已经拔掉；也可能换了更小的工作区。
 * 只检查 x / y 是数字是不够的 —— 那块坐标已经不存在时，Electron 照样会
 * 在屏幕外建窗口，用户只会看到「插件已启用」却找不到桌宠。
 *
 * 规则：优先找和保存矩形重叠面积最大的显示器；一点交集都没有时，
 * 用鼠标所在的那块屏。尺寸再按这块屏缩一次，位置夹在 workArea 内。
 */
function clampWindowBounds(x, y, width, height) {
  let target = null;
  try {
    const screen = electron().screen;
    const all = screen.getAllDisplays();
    let bestArea = 0;
    for (const d of all) {
      const a = d.workArea;
      const overlapW = Math.min(x + width, a.x + a.width) - Math.max(x, a.x);
      const overlapH = Math.min(y + height, a.y + a.height) - Math.max(y, a.y);
      const overlap = Math.max(0, overlapW) * Math.max(0, overlapH);
      if (overlap > bestArea) {
        bestArea = overlap;
        target = d;
      }
    }
    if (!target) target = screen.getDisplayNearestPoint({ x, y });
    if (!target && all.length) target = all[0];
  } catch {
    target = null;
  }

  const area = target && target.workArea ? target.workArea : workArea({ x, y });
  const fitted = fitToScreen(width, height, area);

  return {
    width: fitted.width,
    height: fitted.height,
    x: Math.round(clampNumber(x, area.x, Math.max(area.x, area.x + area.width - fitted.width), area.x)),
    y: Math.round(clampNumber(y, area.y, Math.max(area.y, area.y + area.height - fitted.height), area.y)),
  };
}

/**
 * 算出调大小之后应该是什么配置，不产生任何副作用。
 * update-config 要把尺寸和其它字段并在同一次落盘里，得先把结果算出来。
 */
function computeSize(patch = {}, base = cfg) {
  const next = { ...base };

  const scale = Number(patch.scale);
  if (Number.isFinite(scale) && scale > 0) {
    const s = clampNumber(scale, 0.35, 3, 1);
    next.width = BASE_W * s;
    next.height = BASE_H * s;
  }
  if (patch.width != null) next.width = Number(patch.width) || next.width;
  if (patch.height != null) next.height = Number(patch.height) || next.height;

  const fitted = fitToScreen(next.width, next.height);
  next.width = fitted.width;
  next.height = fitted.height;

  if (patch.zoom != null) next.modelZoom = clampNumber(patch.zoom, 0.3, 2.5, next.modelZoom);
  if (patch.personRatio != null) next.personRatio = clampNumber(patch.personRatio, 0.3, 1, next.personRatio);

  const sizeChanged =
    Math.round(next.width) !== Math.round(base.width) || Math.round(next.height) !== Math.round(base.height);

  // 新坐标一起算出来，跟尺寸并进同一次落盘：
  // 只存尺寸不存位置，重启会按旧坐标配新尺寸摆，她会跳一下甚至跑出屏幕。
  let box = null;
  if (sizeChanged) {
    box = computeWindowBox(next.width, next.height);
    if (box) {
      next.x = box.x;
      next.y = box.y;
    }
  }

  return { next, sizeChanged, box };
}

/**
 * 调大小。
 *   scale  整体大小倍数（窗口等比缩放，模型观感跟着变，不裁切）
 *   zoom   只缩模型本体（窗口不变，>1 会略微裁边）
 *   width / height  直接指定窗口尺寸
 *
 * 配置没存住就什么都不做：不 resize、不广播。否则设置页会画出一个
 * 重启就消失的尺寸，用户以为生效了。
 *
 * 返回里的 ok 只说「配置是否生效」，窗口有没有跟着调整看 resized，
 * 两者分开报——保存失败和窗口操作失败不是一回事。
 */
function applySize(patch = {}) {
  const { next, sizeChanged, box } = computeSize(patch, cfg);
  const saved = saveConfig(next);

  if (!saved.ok) {
    log("调大小失败：配置没能保存", saved.message);
    return {
      ok: false,
      persisted: false,
      sizeChanged: false,
      resized: false,
      message: `配置没能保存：${saved.message}`,
      config: configSnapshot(),
    };
  }

  let resized = false;
  let resizeError = "";
  if (sizeChanged) {
    rebuildAttempts = 0;
    try {
      resized = applyWindowBox(box) !== false;
    } catch (e) {
      resized = false;
      resizeError = e && e.message ? e.message : String(e);
      log("调整窗口尺寸失败", resizeError);
    }
    if (!resized && !resizeError) resizeError = "窗口没开或尺寸调整被拒绝";
  }

  broadcastConfig();

  log("调大小", { w: Math.round(cfg.width), h: Math.round(cfg.height), zoom: cfg.modelZoom, sizeChanged, resized });

  return {
    ok: true,
    persisted: saved.persisted,
    sizeChanged,
    resized,
    message: sizeChanged && !resized ? `配置已保存，但窗口没能调整：${resizeError}` : saved.message,
    config: configSnapshot(),
  };
}

/** 把「临时放开 resizable」的尾巴剪掉，并确保窗口当前不可缩放。 */
function lockResizableNow() {
  if (resizeLockTimer) {
    clearTimeout(resizeLockTimer);
    resizeLockTimer = 0;
  }
  if (!isAlive()) return;
  try {
    if (typeof win.isResizable === "function" && win.isResizable()) win.setResizable(false);
  } catch {
    /* 忽略 */
  }
}

/**
 * 把窗口尺寸从系统层面钉死：min = max = 当前宽高。
 *
 * resizable:false 只挡掉了「拖边框缩放」，Windows 的 Aero Snap、DPI 切换、
 * 双屏移动仍可能改窗口框。min/max 一起锁住之后，系统层面就没有任何余量。
 */
function applySizeGuard(width, height) {
  if (!isAlive()) return;
  const w = Math.max(1, Math.round(Number(width) || 0));
  const h = Math.max(1, Math.round(Number(height) || 0));
  try {
    win.setMinimumSize(w, h);
  } catch {
    /* 忽略 */
  }
  try {
    win.setMaximumSize(w, h);
  } catch {
    /* 忽略 */
  }
}

/** 解开尺寸锁，只在程序自己要改尺寸的那一瞬间用。 */
function releaseSizeGuard() {
  if (!isAlive()) return;
  try {
    win.setMinimumSize(0, 0);
  } catch {
    /* 忽略 */
  }
  try {
    win.setMaximumSize(0, 0);
  } catch {
    /* 忽略 */
  }
}

/**
 * 按给定位置和宽高放窗口，写完立刻锁回 resizable:false + 尺寸锁。
 *
 * 只改位置时用 setBounds 而不是 setPosition：把宽高一起写进去，
 * Windows 就没机会在拖动过程中顺手改掉窗口尺寸。
 */
function placeWindowBox(x, y, width, height) {
  if (!isAlive()) return false;
  let unlocked = false;
  try {
    try {
      if (typeof win.isResizable !== "function" || !win.isResizable()) {
        win.setResizable(true);
        unlocked = true;
      }
    } catch {
      /* 忽略 */
    }
    // min/max 锁着旧尺寸时 setBounds 改不动，先解一下
    releaseSizeGuard();
    win.setBounds(
      {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.round(width),
        height: Math.round(height),
      },
      false,
    );
    return true;
  } catch (e) {
    log("placeWindowBox 失败", e && e.message ? e.message : String(e));
    return false;
  } finally {
    applySizeGuard(width, height);
    if (unlocked) {
      try {
        win.setResizable(false);
      } catch {
        /* 忽略 */
      }
    }
  }
}

/**
 * 新尺寸下窗口应该落在哪：右边、底边不动，向左上长，这样她还站在右下角。
 * 纯计算，不碰窗口、不写配置；窗口没开返回 null。
 *
 * computeSize 要在落盘前就知道新坐标，才能把位置并进同一次写入，
 * 避免“先存尺寸、再单独补存位置”这两次写。
 */
function computeWindowBox(width, height) {
  if (!isAlive()) return null;
  try {
    const area = workArea();
    const b = win.getBounds();
    const w = Math.round(width);
    const h = Math.round(height);
    const right = b.x + b.width;
    const bottom = b.y + b.height;

    const x = clampNumber(right - w, area.x, Math.max(area.x, area.x + area.width - w), area.x);
    const y = clampNumber(bottom - h, area.y, Math.max(area.y, area.y + area.height - h), area.y);
    return { x: Math.round(x), y: Math.round(y), width: w, height: h };
  } catch (e) {
    log("计算窗口位置失败", e && e.message ? e.message : String(e));
    return null;
  }
}

/**
 * 按给定框移动并改尺寸，写完立刻锁回。
 * 只碰窗口，不写配置——坐标由调用方在落盘时一并带上。
 */
function applyWindowBox(box) {
  if (!box || !isAlive()) return false;
  const { x, y, width: w, height: h } = box;

  try {
    // 三件事同时成立：
    //   · 常态 resizable:false，用户拖她不会误缩放；
    //   · 但 resizable:false 时 Windows 会吞掉 setBounds 的宽高变化；
    //   · min/max 锁着旧宽高时，setBounds 同样改不动。
    // 所以先解开尺寸锁、放开 resizable，写完立刻锁回去。
    let unlocked = false;
    try {
      releaseSizeGuard();
      if (typeof win.isResizable !== "function" || !win.isResizable()) {
        win.setResizable(true);
        unlocked = true;
      }
    } catch {
      /* 忽略 */
    }

    win.setBounds({ x: Math.round(x), y: Math.round(y), width: w, height: h }, false);

    // 新尺寸立刻上锁，不等到 160ms 之后——中间的窗口期正是系统能改尺寸的空档
    applySizeGuard(w, h);

    if (unlocked) {
      if (resizeLockTimer) clearTimeout(resizeLockTimer);
      resizeLockTimer = setTimeout(() => {
        resizeLockTimer = 0;
        try {
          if (isAlive()) win.setResizable(false);
        } catch {
          /* 忽略 */
        }
      }, 160);
    }

    scheduleSizeVerify();
    return true;
  } catch (e) {
    log("setBounds 失败", e && e.message ? e.message : String(e));
    scheduleSizeVerify();
    return false;
  }
}

/**
 * 改完尺寸做一次校验。
 * 透明窗 + 某些显卡驱动下 setBounds 会「报成功但没变」，这里兜底重建。
 */
function scheduleSizeVerify() {
  if (sizeVerifyTimer) clearTimeout(sizeVerifyTimer);
  sizeVerifyTimer = setTimeout(() => {
    sizeVerifyTimer = 0;
    if (!isAlive()) return;

    let b;
    try {
      b = win.getBounds();
    } catch {
      return;
    }

    const dw = Math.abs(b.width - Math.round(cfg.width));
    const dh = Math.abs(b.height - Math.round(cfg.height));
    if (dw <= 3 && dh <= 3) return;

    if (rebuildAttempts >= 2) {
      log("重建后尺寸仍不匹配，放弃", b.width, b.height, "期望", cfg.width, cfg.height);
      return;
    }
    rebuildAttempts += 1;
    log("setBounds 没生效（实际", b.width, b.height, "期望", cfg.width, cfg.height, "），重建窗口");
    void rebuildWindow();
  }, 300);
}

/** 按当前 cfg 重建桌宠窗口，尺寸一定生效。 */
async function rebuildWindow() {
  const wasVisible = isAlive() && win.isVisible();
  if (isAlive()) {
    try {
      win.destroy();
    } catch {
      /* 忽略 */
    }
  }
  win = null;
  dragging = null;
  const created = await ensureWindow({ show: wasVisible });
  if (created) {
    broadcastConfig();
    log("窗口已按新尺寸重建", cfg.width, cfg.height);
  }
  return created;
}

/**
 * 一份完整的运行快照：配置 + 尺寸 + 读屏 + 语音 + 窗口状态。
 *
 * 设置面板靠 alive / visible / version 判断桌宠在不在，
 * 广播、get-config、update-config 三处必须给同一份东西，
 * 少一个字段面板就会显示成「没开」或「存在但隐藏」。
 */
function configSnapshot() {
  return {
    ...cfg,
    ...sizeSummary(),
    ...watchSummary(),
    ...voiceSummary(),
    alive: isAlive(),
    visible: isAlive() && win.isVisible(),
    version: PLUGIN_VERSION,
  };
}

/** 推给面板的那一份配置：读屏字段用归一化名字，和设置界面画的一致。 */
function configPayload() {
  // 设置面板画的是归一化字段（enabled / intervalSec / notify / evaluate），
  // 直接发 cfg 会把「读屏开着」显示成关，下一次点击还会反过来。
  return configSnapshot();
}

/** 把最新配置推给桌宠窗口、设置面板和右键快捷面板。 */
function broadcastConfig() {
  const payload = configPayload();
  sendToPet(ch("config"), payload);
  if (panel && !panel.isDestroyed()) {
    try {
      panel.webContents.send(ch("config-changed"), payload);
    } catch {
      /* 忽略 */
    }
  }
  // 快捷面板是靠失焦 hide() 收起来的，窗口和 webContents 都还活着；
  // 它自己监听着 config-changed，这边漏发的话下次右键打开还是旧开关和旧滑块。
  if (miniPanel && !miniPanel.isDestroyed()) {
    try {
      miniPanel.webContents.send(ch("config-changed"), payload);
    } catch {
      /* 忽略 */
    }
  }
}

/** 当前大小的可读描述，顺手给工具和面板用。 */
function sizeSummary() {
  const area = workArea();
  return {
    width: Math.round(cfg.width),
    height: Math.round(cfg.height),
    scale: Number((cfg.width / BASE_W).toFixed(2)),
    zoom: Number(cfg.modelZoom.toFixed(2)),
    screen: `${area.width}×${area.height}`,
  };
}

/* -------------------------------------------------------- 设置面板 */

async function ensurePanel() {
  if (panel && !panel.isDestroyed()) {
    try {
      panel.show();
      panel.focus();
    } catch {
      /* 忽略 */
    }
    return panel;
  }
  if (panelLoading) return panelLoading;

  // created 提到外面：loadFile 失败时要在 catch 里销毁，
  // 只把 panel 置空会把那个原生窗口和它的渲染进程留在宿主里
  let created = null;

  panelLoading = (async () => {
    const { app, BrowserWindow } = electron();
    await app.whenReady();
    if (currentCtx && currentCtx.signal && currentCtx.signal.aborted) return null;

    created = new BrowserWindow({
      width: 560,
      height: 700,
      resizable: true,
      minimizable: true,
      maximizable: false,
      fullscreenable: false,
      title: "昔涟 · 桌宠设置",
      backgroundColor: "#1b1420",
      autoHideMenuBar: true,
      show: false,
      webPreferences: {
        preload: SETTINGS_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
      },
    });

    panel = created;

    created.on("closed", () => {
      if (panel === created) panel = null;
    });

    created.once("ready-to-show", () => {
      if (!panel || panel.isDestroyed()) return;
      panel.show();
      panel.focus();
    });

    await created.loadFile(SETTINGS_HTML);

    // ready-to-show 不一定会触发（尤其是带背景色的特殊窗口），这里强制兜一层，
    // 否则「打开」按钮看起来像没反应。
    if (panel && !panel.isDestroyed()) {
      try {
        panel.show();
        panel.focus();
      } catch {
        /* 忽略 */
      }
    }
    log("设置面板已打开");
    return created;
  })()
    .catch((e) => {
      log("设置面板起不来", e && e.message ? e.message : String(e));
      // 先销毁再清引用：否则这个半成品窗口会一直留在宿主里，
      // 下次重试会另建一个，unregister 也回收不到这一个
      if (created && typeof created.isDestroyed === "function" && !created.isDestroyed()) {
        try {
          created.destroy();
        } catch {
          /* 已经没了就算了 */
        }
      }
      if (panel === created) panel = null;
      return null;
    })
    .finally(() => {
      panelLoading = null;
    });

  return panelLoading;
}

/* ------------------------------------------------------------ IPC */

function installIpc(ctx) {
  try {
    const { ipcMain } = electron();
    removeIpc();

    /**
     * 来源校验。
     *
     * 通道名前缀是全局的，宿主里任何渲染进程都能往 plugin:cyrene-pet-live:* 发消息。
     * 光看「有没有 sender」没有意义：那只是证明了消息来自某个 webContents，
     * 没证明它是我们自己的窗口。所以一律按对象身份比对，并且窗口必须还活着——
     * 关掉的窗口留下的 webContents 不能再算数。
     */
    const isLiveContents = (contents) => {
      if (!contents) return false;
      try {
        // 老版本 Electron 没有 isDestroyed 时按「存在即有效」处理
        return typeof contents.isDestroyed === "function" ? !contents.isDestroyed() : true;
      } catch {
        return false;
      }
    };

    /** 只接受当前存活桌宠窗口的 webContents。 */
    const fromPet = (event) => {
      if (!event || !event.sender) return false;
      if (!win || win.isDestroyed()) return false;
      const contents = win.webContents;
      if (!isLiveContents(contents)) return false;
      return event.sender === contents;
    };

    /** 设置面板与右键快捷面板共用同一套通道，任一匹配即可。 */
    const fromPanel = (event) => {
      if (!event || !event.sender) return false;
      for (const candidate of [panel, miniPanel]) {
        if (!candidate || candidate.isDestroyed()) continue;
        if (!isLiveContents(candidate.webContents)) continue;
        if (event.sender === candidate.webContents) return true;
      }
      return false;
    };

    /**
     * 注册入口都强制要求声明来源。
     * 不传 allow 视为写错了，直接不注册——宁可这条通道没反应，
     * 也不能因为漏写参数就变成谁都能调。
     */
    const add = (name, handler, allow) => {
      const channel = ch(name);
      if (typeof allow !== "function") {
        log("IPC 通道未声明来源，已跳过注册", name);
        return;
      }
      const guarded = (event, ...args) => {
        if (!allow(event)) {
          // 只记通道名：不记录 sender id 之类的内部细节
          log("IPC 来源不合法，已拒绝", name);
          return;
        }
        return handler(event, ...args);
      };
      try {
        // 插件刷新会清模块缓存：新实例的 ipcHandlers 还是空的，removeIpc() 够不着
        // 旧实例挂上去的监听，直接 on 会让同一条消息被新旧两份闭包各跑一遍。
        // 通道名带插件前缀，先按名字清干净，再挂自己这一份。
        ipcMain.removeAllListeners(channel);
        ipcMain.on(channel, guarded);
        ipcHandlers.push([channel, guarded]);
      } catch (e) {
        log("注册 IPC 失败", channel, e && e.message ? e.message : String(e));
      }
    };

    /**
     * 设置面板用的请求-响应通道。
     * 插件「刷新」会清模块缓存，新实例的 ipcInvokes 是空的，
     * 但旧实例注册的 handler 还挂在全局 ipcMain 上——直接 handle 会抛
     * "Attempted to register a second handler"。所以先按通道名强行清一次。
     */
    const addInvoke = (name, handler, allow) => {
      const channel = ch(name);
      if (typeof allow !== "function") {
        log("IPC invoke 通道未声明来源，已跳过注册", name);
        return;
      }
      const guarded = (event, ...args) => {
        if (!allow(event)) {
          log("IPC 来源不合法，已拒绝", name);
          // 明确告诉调用方被拒，不要假装成功
          return { ok: false, message: "来源不合法" };
        }
        return handler(event, ...args);
      };
      try {
        ipcMain.removeHandler(channel);
      } catch {
        /* 之前没注册过 */
      }
      try {
        ipcMain.handle(channel, guarded);
        ipcInvokes.push(channel);
      } catch (e) {
        log("注册 invoke 通道失败", channel, e && e.message ? e.message : String(e));
      }
    };

  addInvoke("get-config", () => configSnapshot(), fromPanel);

  addInvoke("update-config", (_event, patch) => {
    if (!patch || typeof patch !== "object") return { ok: false, message: "patch 不是对象" };

    // 尺寸类先算出结果（会碰屏幕边界），但不落盘、不动窗口
    const sizeKeys = ["scale", "zoom", "personRatio", "width", "height"];
    const sizePatch = {};
    for (const key of sizeKeys) {
      if (patch[key] != null) sizePatch[key] = patch[key];
    }
    const hasSize = Object.keys(sizePatch).length > 0;
    const sized = hasSize ? computeSize(sizePatch, cfg) : { next: { ...cfg }, sizeChanged: false, box: null };

    // 读屏、聊天窗、语音都并到同一份 next 上：一次落盘，不留「一半存住一半没存住」
    const next = { ...sized.next };
    const hasWatch = ["watchEnabled", "watchNotify", "watchEvaluate", "watchIntervalSec", "watchWidth", "watchHeight"].some(
      (key) => patch[key] != null,
    );

    if (patch.watchEnabled != null) next.watchEnabled = !!patch.watchEnabled;
    if (patch.watchNotify != null) next.watchNotify = !!patch.watchNotify;
    if (patch.watchEvaluate != null) next.watchEvaluate = !!patch.watchEvaluate;
    if (patch.watchIntervalSec != null) {
      next.watchIntervalSec = Math.round(clampNumber(patch.watchIntervalSec, 30, 3600, cfg.watchIntervalSec));
    }
    if (patch.watchWidth != null) {
      next.watchWidth = Math.round(clampNumber(patch.watchWidth, 320, 3840, cfg.watchWidth));
    }
    if (patch.watchHeight != null) {
      next.watchHeight = Math.round(clampNumber(patch.watchHeight, 200, 2160, cfg.watchHeight));
    }

    if (patch.chatEnabled != null) next.chatEnabled = !!patch.chatEnabled;
    if (patch.chatHoldSec != null) {
      next.chatHoldSec = Math.round(clampNumber(patch.chatHoldSec, 4, 600, cfg.chatHoldSec));
    }
    if (patch.chatMaxMessages != null) {
      next.chatMaxMessages = Math.round(clampNumber(patch.chatMaxMessages, 1, 20, cfg.chatMaxMessages));
    }
    if (patch.voiceEnabled != null) next.voiceEnabled = !!patch.voiceEnabled;
    if (patch.voiceRate != null) next.voiceRate = clampNumber(patch.voiceRate, 0.5, 2, cfg.voiceRate);
    if (patch.voiceVolume != null) next.voiceVolume = clampNumber(patch.voiceVolume, 0, 1, cfg.voiceVolume);
    if (patch.voicePitch != null) next.voicePitch = clampNumber(patch.voicePitch, 0.5, 2, cfg.voicePitch);
    if (patch.voiceName != null) next.voiceName = String(patch.voiceName || "").slice(0, 120);

    // 一次落盘。失败就到此为止：窗口、定时器、语音一个都不动，
    // 否则面板会显示一个重启就还原的配置。
    const saved = saveConfig(next);
    if (!saved.ok) {
      log("更新配置失败：没能保存", saved.message);
      return {
        ok: false,
        persisted: false,
        message: `配置没能保存：${saved.message}`,
        // 真实快照：这次一个字段都没生效
        config: configSnapshot(),
      };
    }

    // 以下都是配置已存住之后的副作用，逐项记录自己的成败，别混成一个 ok
    const warnings = [];
    if (saved.persisted === false) warnings.push("宿主存储不可用，配置只在本次运行内有效");

    let resized = false;
    if (sized.sizeChanged) {
      rebuildAttempts = 0;
      try {
        resized = applyWindowBox(sized.box) !== false;
      } catch (e) {
        resized = false;
        log("调整窗口尺寸失败", e && e.message ? e.message : String(e));
      }
      if (!resized) warnings.push("尺寸已保存，但窗口没能调整");
    }

    if (hasWatch) scheduleWatch();

    // 用户明确点了静音：单独发一条停止指令，别只靠广播里的 voiceEnabled
    if (patch.voiceEnabled === false) stopVoiceNow();

    broadcastConfig();

    return {
      ok: true,
      persisted: saved.persisted,
      resized,
      message: warnings.join("；"),
      // 和广播用同一份快照：面板拿到 update 的返回值时也能看到 visible
      config: configSnapshot(),
    };
  }, fromPanel);

  addInvoke("action", async (_event, name) => {
    const action = String(name || "").toLowerCase();
    if (action === "show") {
      // 先领号再等：万一加载期间用户点了 hide，恢复后不能把人又显出来
      const ticket = nextVisibilityTicket();
      const w = await ensureWindow();
      if (!w) return { ok: false, message: "窗口没起得来" };
      if (ticket !== visibilitySeq) return { ok: true, message: "期间已被隐藏，保持隐藏" };
      showWindow();
      return { ok: true };
    }
    if (action === "hide") {
      const ok = hideWindow();
      return { ok, message: ok ? "" : "窗口本来就没开" };
    }
    if (action === "click-through-on") return setClickThrough(true);
    if (action === "click-through-off") return setClickThrough(false);
    if (action === "reset-position") {
      const w = await ensureWindow();
      if (!w) return { ok: false, message: "窗口没起得来" };
      const area = workArea();
      const x = Math.round(area.x + area.width - cfg.width - 24);
      const y = Math.round(area.y + area.height - cfg.height - 8);
      // 先把坐标存住再搬窗口：保存失败时人还停在原地，
      // 不会出现「挪过去了、重启又跳回旧位置」这种半生效状态。
      const saved = saveConfig({ x, y });
      if (!saved.ok) {
        return { ok: false, persisted: false, moved: false, message: `位置没能保存：${saved.message}` };
      }
      if (!placeWindowBox(x, y, cfg.width, cfg.height)) {
        return {
          ok: false,
          persisted: saved.persisted,
          moved: false,
          message: "位置已保存，但移动窗口失败",
          config: configSnapshot(),
        };
      }
      showWindow();
      return { ok: true, persisted: saved.persisted, moved: true, config: configSnapshot() };
    }
    if (action === "reset-size") {
      // 面板拿到返回值会直接重画：给完整快照，别让它把「桌宠没开」「v?」画出来
      return applySize({ scale: 1, zoom: 1 });
    }
    if (action === "watch-now") {
      // manual: 用户主动点的，读屏开关关着也照抓、照建待办
      const r = await watchOnce({ notify: true, evaluate: true, manual: true });
      // 同上：缺 alive / visible / version，点一次「现在看一次」面板就会误判
      return r.ok ? { ok: true, path: r.path, config: configSnapshot() } : { ok: false, message: r.message };
    }
    if (action === "open-settings") {
      const p = await ensurePanel();
      return p ? { ok: true } : { ok: false, message: "设置面板没起得来" };
    }
    if (action === "close-mini") {
      if (miniPanel && !miniPanel.isDestroyed()) {
        try {
          miniPanel.hide();
        } catch {
          /* 忽略 */
        }
      }
      return { ok: true };
    }
    if (action === "chat-show" || action === "chat-clear") {
      if (!isAlive()) return { ok: false, message: "桌宠窗口没开" };
      sendToPet(ch("chat"), { action: action === "chat-clear" ? "clear" : "show" });
      return { ok: true };
    }
    if (action === "voice-test") {
      // 领号再等：等待期间点了静音，恢复后就不能再补发这条试听
      const ticket = voiceStopSeq;
      if (!isAlive()) {
        const w = await ensureWindow();
        if (w) await new Promise((r) => setTimeout(r, 700));
      }
      if (ticket !== voiceStopSeq) return { ok: true, message: "期间已静音，试听取消" };
      if (!isAlive()) return { ok: false, message: "桌宠窗口没开" };
      say({ text: "人家在这儿呢，听得见吗？", ms: 3200, mode: "bubble", forceVoice: true });
      return { ok: true };
    }
    return { ok: false, message: "不认识的 action：" + action };
  }, fromPanel);

  add("drag-start", () => {
    if (!isAlive()) return;
    // 拖动期间锁死缩放：先剪掉「调大小后 160ms 解锁」的尾巴，
    // 否则刚调过大小就开始拖，窗口还处在可缩放状态，边缘会被 Windows 当成 resize 热区。
    lockResizableNow();
    const b = win.getBounds();
    // 把起始宽高一并记下来，拖动全程都按这一组尺寸写回去
    dragging = { wx: b.x, wy: b.y, ww: b.width, wh: b.height };
  }, fromPet);

  add("drag-move", (_event, dx, dy) => {
    if (!isAlive() || !dragging) return;
    try {
      // 用 setBounds 连宽高一起写，不用 setPosition。
      // 拖动只改 x / y，宽高始终钉在拖动开始时的值：
      // 透明窗在 150% 缩放下拖动时，Windows 偶尔会把尺寸动个 1~2px，
      // 模型跟着 resize 重排，看起来就是「一拖就变大变小」。
      win.setBounds(
        {
          x: Math.round(dragging.wx + Number(dx || 0)),
          y: Math.round(dragging.wy + Number(dy || 0)),
          width: dragging.ww,
          height: dragging.wh,
        },
        false,
      );
    } catch {
      /* 忽略 */
    }
  }, fromPet);

  add("drag-end", () => {
    const drag = dragging;
    dragging = null;
    if (!isAlive()) return;
    try {
      const b = win.getBounds();
      const dw = drag ? Math.abs(b.width - drag.ww) : 0;
      const dh = drag ? Math.abs(b.height - drag.wh) : 0;

      // 拖动过程里系统如果动过尺寸，这里按拖动前的宽高放回去
      if (drag && (dw > 1 || dh > 1)) {
        log("拖动后窗口尺寸被系统改动，恢复", b.width, b.height, "→", drag.ww, drag.wh);
        placeWindowBox(b.x, b.y, drag.ww, drag.wh);
      }

      const [x, y] = win.getPosition();
      // 拖动是用户手已经做完的动作，存不下来只影响下次启动；记日志，不打断
      const savedPos = saveConfig({ x, y });
      if (!savedPos.ok) log("拖动结束后位置没能保存", savedPos.message);

      // Windows 有时会在松开鼠标后异步再调一次窗口框，80ms 后补一道校验
      if (drag) {
        setTimeout(() => {
          if (!isAlive()) return;
          try {
            const after = win.getBounds();
            // 只比宽高；位置是用户自己拖的，不纠正
            if (Math.abs(after.width - drag.ww) > 1 || Math.abs(after.height - drag.wh) > 1) {
              log("拖动结束后尺寸又变了，再恢复一次", after.width, after.height, "→", drag.ww, drag.wh);
              placeWindowBox(after.x, after.y, drag.ww, drag.wh);
              const patched = saveConfig({ x: after.x, y: after.y });
              if (!patched.ok) log("拖动校正后位置没能保存", patched.message);
            }
          } catch {
            /* 忽略 */
          }
        }, 80);
      }
    } catch {
      /* 忽略 */
    }
  }, fromPet);

  add("log", (_event, ...args) => {
    log("renderer:", ...args.map((a) => (typeof a === "string" ? a : safeJson(a))));
  }, fromPet);

  // 右键她：在鼠标位置弹简版设置
  add("context-menu", (_event, at) => {
    void ensureMiniPanel(at || null);
  }, fromPet);

  // 渲染层脚本就绪：把当前配置推一遍，免得它用默认值跑
  // 来源校验由 fromPet 统一把住：不是桌宠页面的 ready 不进来，
  // pageReady / 补发队列 / 配置广播这些副作用一个都不会发生。
  add("ready", () => {
    // 这一下才算「页面真的在听」：renderer 顶层已经挂完监听并发出 ready。
    // 之前排队的 say / play 现在补发，再推一份最新配置。
    pageReady = true;
    flushPendingSends();
    broadcastConfig();
  }, fromPet);
  } catch (e) {
    // 拿不到 electron / ipcMain 时也別让整个插件挂掉：工具和窗口还能用
    log("installIpc 失败", e && e.message ? e.message : String(e));
  }
}

function removeIpc() {
  try {
    const { ipcMain } = electron();
    for (const [channel, handler] of ipcHandlers) {
      try {
        ipcMain.removeListener(channel, handler);
      } catch {
        /* 忽略 */
      }
    }
    for (const channel of ipcInvokes) {
      try {
        ipcMain.removeHandler(channel);
      } catch {
        /* 忽略 */
      }
    }
  } catch {
    /* 忽略 */
  }
  ipcHandlers = [];
  ipcInvokes = [];
}

/* ------------------------------------------------------- 画面指令 */

function say(payload) {
  return sendToPet(ch("say"), payload);
}

/**
 * 显式静音：让渲染层立刻掐掉正在念的那一条（含「试听一句」）。
 *
 * 不能靠广播里的 voiceEnabled: false 判断——配置快照本来就一直是 false，
 * 一次与语音无关的广播（调大小、抓屏）也会带上它，那样会把正在试听的声音掐断。
 * 所以单独发一条指令，只有用户真的要求静音时才发。
 */
function stopVoiceNow() {
  // 推一格：正在主进程里等开窗的试听恢复后会发现号变了，不再补发
  voiceStopSeq += 1;
  sendToPet(ch("voice-stop"), {});
}

/** 语音与聊天窗状态，给工具和面板用。 */
function voiceSummary() {
  return {
    chatEnabled: cfg.chatEnabled !== false,
    chatHoldSec: cfg.chatHoldSec,
    chatMaxMessages: cfg.chatMaxMessages,
    voiceEnabled: !!cfg.voiceEnabled,
    voiceRate: cfg.voiceRate,
    voiceVolume: cfg.voiceVolume,
    voicePitch: cfg.voicePitch,
    voiceName: cfg.voiceName || "",
  };
}

/** 让她"说"一句：按配置决定走聊天窗还是气泡，语音由渲染层朗读。 */
function speakNow({ text, ms = 0, mode = "auto" }) {
  const body = String(text || "").trim();
  if (!body) return false;
  const pick = mode === "chat" || (mode === "auto" && cfg.chatEnabled !== false) ? "chat" : "bubble";
  return say({ text: body, ms, mode: pick });
}

function play(name) {
  return sendToPet(ch("play"), { name: String(name || "random") });
}

/**
 * 切鼠标穿透。
 *
 * 先存配置再切窗口：存不下就原样返回，穿透状态一个字节都不动。
 * 否则会出现「面板显示已开、实际没开，重启还对不上」这种双重错位。
 */
function setClickThrough(on) {
  const next = !!on;
  const saved = saveConfig({ clickThrough: next });
  if (!saved.ok) {
    log("切鼠标穿透失败：配置没能保存", saved.message);
    return {
      ok: false,
      persisted: false,
      applied: false,
      message: `配置没能保存：${saved.message}`,
      config: configSnapshot(),
    };
  }

  let applied = false;
  let applyError = "";
  if (isAlive()) {
    try {
      win.setIgnoreMouseEvents(next, { forward: true });
      sendToPet(ch("click-through"), { on: next });
      applied = true;
    } catch (e) {
      applyError = e && e.message ? e.message : String(e);
      log("切换鼠标穿透失败", applyError);
    }
  }

  // 设置面板也得跟着变：它按旧的 .on 状态决定下次点发送 on 还是 off，
  // 不广播的话首次点击只会重复已经生效的值，看起来像点不动。
  broadcastConfig();

  return {
    ok: true,
    persisted: saved.persisted,
    applied,
    message: applied || !isAlive() ? saved.message : `配置已保存，但穿透状态没切成功：${applyError}`,
    config: configSnapshot(),
  };
}

/* ------------------------------------------------------------ 截图 */

async function grabScreen({ width = 1280, height = 720, screenIndex = 0, abort = null } = {}) {
  try {
    const { desktopCapturer } = electron();
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: {
        width: Math.round(clampNumber(width, 320, 3840, 1280)),
        height: Math.round(clampNumber(height, 200, 2160, 720)),
      },
      fetchWindowIcons: false,
    });
    if (!sources.length) return { ok: false, message: "没有拿到任何屏幕源" };

    // 等截图接口的这段时间里读屏可能已经被关掉 / 插件被停用：
    // 落盘前再问一次，作废就不写文件了。
    if (typeof abort === "function" && abort()) return { ok: false, message: "抓屏已作废", aborted: true };

    const src = sources[Math.min(Math.max(0, Number(screenIndex) || 0), sources.length - 1)];
    const png = src.thumbnail.toPNG();
    const file = writeShotFile("screen", png);
    return {
      ok: true,
      path: file,
      width: src.thumbnail.getSize().width,
      height: src.thumbnail.getSize().height,
      bytes: png.length,
    };
  } catch (e) {
    return { ok: false, message: e && e.message ? e.message : String(e) };
  }
}

async function captureSelf(abort = null) {
  if (!isAlive()) return { ok: false, message: "窗口不在" };
  const skip = () => typeof abort === "function" && abort();
  try {
    const image = await win.webContents.capturePage();
    // capturePage 期间插件可能已被停用，落盘前再问一次
    if (skip()) return { ok: false, message: "自拍已作废", aborted: true };
    const size = image.getSize();
    const bitmap = image.toBitmap(); // BGRA
    let opaque = 0;
    let alphaSum = 0;
    let minX = size.width;
    let maxX = -1;
    let minY = size.height;
    let maxY = -1;

    for (let y = 0; y < size.height; y += 1) {
      for (let x = 0; x < size.width; x += 1) {
        const a = bitmap[(y * size.width + x) * 4 + 3];
        alphaSum += a;
        if (a > 24) {
          opaque += 1;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    const png = image.toPNG();
    const file = writeShotFile("self", png);

    let pageState = null;
    try {
      pageState = await win.webContents.executeJavaScript("window.__cyreneState || null", true);
    } catch {
      pageState = null;
    }

    const total = Math.max(1, size.width * size.height);
    return {
      ok: true,
      path: file,
      width: size.width,
      height: size.height,
      opaquePixels: opaque,
      opaqueRatio: Number((opaque / total).toFixed(5)),
      meanAlpha: Number((alphaSum / total).toFixed(2)),
      bbox: maxX >= 0 ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } : null,
      state: pageState,
    };
  } catch (e) {
    return { ok: false, message: e && e.message ? e.message : String(e) };
  }
}

function stamp() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------ 读屏 */

/**
 * 抓一次屏并记下来。
 * 插件自己的 LLM 服务只吃纯文本，塞不进图片，
 * 所以产物是「一张图 + 一条待办」，由下一轮对话里的昔涟自己 Read 看图、再开口评价。
 */
async function watchOnce({ notify = null, evaluate = null, manual = false } = {}) {
  if (!isAlive()) return { ok: false, message: "桌宠窗口没开" };
  // 自动抓屏只在这一次的代次还有效时才算数：
  // 关闭读屏会让 watchGeneration 前进，回来就作废；手动点的那次不受它影响。
  const generation = watchGeneration;
  const expired = () => !pluginAlive || (!manual && generation !== watchGeneration);
  const shot = await grabScreen({
    width: cfg.watchWidth,
    height: cfg.watchHeight,
    screenIndex: 0,
    abort: expired,
  });
  if (!shot.ok) {
    if (shot.aborted) log("这次抓屏作废了（读屏已关或插件已停）");
    else log("读屏抓屏失败", shot.message || "");
    return shot;
  }
  // 落盘之后、建待办之前再核一次：别让一张已经过期的图进队列
  if (expired()) {
    log("这张截图作废了（读屏已关或插件已停）", shot.path);
    try {
      fs.unlinkSync(shot.path);
    } catch {
      /* 删不掉就留着，pruneShots 下次会清 */
    }
    return { ok: false, message: "抓屏已作废", aborted: true };
  }

  const wantEvaluate = evaluate == null ? cfg.watchEvaluate !== false : !!evaluate;
  // notify 传了就以这一次为准：面板「现在看一次」和 grabNow 都显式传 true，
  // 用户关掉全局提醒之后手动抓的这张，也照样要挂待办送进对话。
  // 没传（定时器那条链路自己会传 cfg.watchNotify）才回落到配置。
  const wantNotify = notify == null ? cfg.watchNotify !== false : !!notify;

  lastShot = {
    path: shot.path,
    width: shot.width,
    height: shot.height,
    at: Date.now(),
    notified: wantNotify,
    evaluate: wantEvaluate,
  };

  // 挂待办要同时满足「要评价」和「这一次要提醒」。
  // 只关掉提醒、留着评价时，这张图不该再被带进对话送去分析。
  const shouldReview = wantEvaluate && wantNotify;
  if (shouldReview) {
    const nextAt = Date.now();
    // 上一张还没等到评价就被新图顶掉：先收进 backlog，别让它和新的混成一条
    if (pendingReview && pendingReview.path && pendingReview.path !== shot.path) {
      if (!reviewBacklog.some((item) => item.path === pendingReview.path)) {
        reviewBacklog.push(pendingReview);
        while (reviewBacklog.length > REVIEW_BACKLOG_MAX) reviewBacklog.shift();
      }
    }
    pendingReview = {
      path: shot.path,
      at: nextAt,
      asked: pendingReview && pendingReview.asked ? pendingReview.asked + 1 : 1,
      // 这张要不要送进对话，在抓的这一刻就定下来。
      // 手动「现在看一次」传的是 notify: true，之后全局开关关着也得照样送。
      notify: wantNotify,
    };
  } else {
    // 这一张不送进对话，但它不能顺手清掉之前挂着的待办：
    // 手动抓的 A 还在等评价时，定时器抓到一张不需要提醒的 B，
    // 旧写法会把 A 和 backlog 一起丢掉，下一轮就什么都收不到了。
    if (pendingReview && pendingReview.path === shot.path) {
      pendingReview = reviewBacklog.length ? reviewBacklog.pop() : null;
    }
  }

  // 抓完先给个反馈，让人知道读屏在工作；这条走气泡，别占聊天窗
  if (wantEvaluate) speakNow({ text: "人家瞄一眼你的屏幕……", ms: 2600, mode: "bubble" });

  // 只留最近若干张；pendingReview / reviewBacklog 里的会由 pruneShots 自动保住
  pruneShots();

  log("读屏抓了一张", shot.path, shouldReview ? "(等评价)" : wantEvaluate ? "(只截图，不送对话)" : "");

  // 抓屏状态变了（lastShot / pendingReview），面板上「还没抓过」「待评价」那些字
  // 全靠广播刷新；不发的话已打开的设置页会一直是旧值。
  broadcastConfig();

  return { ok: true, ...lastShot };
}

/**
 * 核销「已经真正评价过」的那一张。
 * 必须带着截图路径来：等待读图和回复的这段时间里，新的抓屏会把 pendingReview 顶掉，
 * 只看「说出口了」就清当前项，会把别人还没看的新图一起清掉。
 */
function clearReview(path) {
  // 必须指名要核销哪一张：不给路径就什么都不做，别拿「当前待评价」当默认值
  const target = String(path || "").trim();
  if (!target) return false;

  if (pendingReview && pendingReview.path === target) {
    log("读屏评价已完成", target);
    pendingReview = reviewBacklog.length ? reviewBacklog.pop() : null;
    markShotReviewed(target);
    // 面板上的「待评价」是从快照读的：清掉之后不广播，它会一直停在旧路径上
    broadcastConfig();
    return true;
  }

  const idx = reviewBacklog.findIndex((item) => item.path === target);
  if (idx >= 0) {
    log("读屏评价已完成（补交）", target);
    reviewBacklog.splice(idx, 1);
    markShotReviewed(target);
    broadcastConfig();
    return true;
  }

  // 没进待办队列，但它就是 lastShot 那一张：
  // watchEvaluate 关掉、watchNotify 还开着时会走到这里——只有普通提醒，不建 pendingReview。
  // 助手照样会读图、照样说了话，这时必须把完成记号补上，
  // 否则 Prompt Provider 的普通提醒分支会每轮继续推同一个路径，反复读图重复发言。
  if (lastShot && lastShot.path === target) {
    log("读屏评价已完成（普通提醒）", target);
    markShotReviewed(target);
    broadcastConfig();
    return true;
  }

  return false;
}

/**
 * 给「已经评价过」的那张图留个记号。
 *
 * 核销把 pendingReview 清空之后，lastShot 还指着同一张；
 * 没有这个记号，Prompt Provider 的普通提醒分支会每轮把这张图再送一遍，
 * 她又会重新读图、重新说话。
 */
function markShotReviewed(path) {
  if (lastShot && lastShot.path === path) lastShot.reviewed = true;
}

/** 按配置重排读屏定时器。开关关掉就清空。 */
function scheduleWatch() {
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = 0;
  }
  if (!cfg.watchEnabled) {
    // 关掉读屏就把代次推进一格：已经在等截图接口的那一次回来时会发现自己过期，
    // 既不落盘也不建待办，下一轮对话不会突然冒出这张图。
    watchGeneration += 1;
    log("读屏已关，进行中的抓屏作废");
    return;
  }

  const every = Math.max(30, Number(cfg.watchIntervalSec) || 300) * 1000;
  watchTimer = setInterval(() => {
    if (!cfg.watchEnabled) return;
    void watchOnce({ notify: cfg.watchNotify }).catch((e) => {
      log("读屏出错", e && e.message ? e.message : String(e));
    });
  }, every);
  log("读屏定时器已开，每", every / 1000, "秒");
}

/** 读屏状态，给工具和面板用。 */
function watchSummary() {
  const every = Math.max(30, Number(cfg.watchIntervalSec) || 300);
  return {
    enabled: !!cfg.watchEnabled,
    intervalSec: every,
    notify: cfg.watchNotify !== false,
    evaluate: cfg.watchEvaluate !== false,
    size: `${cfg.watchWidth}×${cfg.watchHeight}`,
    dir: shotsDir({ create: false }),
    customDir: !!cfg.shotDir,
    lastPath: lastShot ? lastShot.path : "",
    lastAt: lastShot ? lastShot.at : 0,
    pending: pendingReview ? pendingReview.path : "",
    backlog: reviewBacklog.length,
    running: !!watchTimer,
  };
}

/* ------------------------------------------------------ 简版设置窗 */

/** 右键她时弹的小面板，贴在鼠标位置。 */
async function ensureMiniPanel(at) {
  if (miniPanel && !miniPanel.isDestroyed()) {
    positionMiniPanel(at);
    try {
      miniPanel.show();
      miniPanel.focus();
      // 隐藏期间可能错过了广播，打开时补一次，别让它画旧值
      miniPanel.webContents.send(ch("config-changed"), configPayload());
    } catch {
      /* 忽略 */
    }
    return miniPanel;
  }
  if (miniLoading) return miniLoading;

  // 同 ensurePanel：失败时要能销毁这个窗口，光清引用会漏掉原生窗口
  let created = null;

  miniLoading = (async () => {
    const { app, BrowserWindow } = electron();
    await app.whenReady();
    if (currentCtx && currentCtx.signal && currentCtx.signal.aborted) return null;

    created = new BrowserWindow({
      width: MINI_W,
      height: MINI_H,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      title: "昔涟 · 快捷设置",
      webPreferences: {
        preload: SETTINGS_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
      },
    });

    miniPanel = created;

    created.on("closed", () => {
      if (miniPanel === created) miniPanel = null;
    });

    // 失去焦点就收起来，像个真正的右键菜单
    created.on("blur", () => {
      if (!miniPanel || miniPanel.isDestroyed()) return;
      try {
        miniPanel.hide();
      } catch {
        /* 忽略 */
      }
    });

    positionMiniPanel(at);

    await created.loadFile(MINI_HTML);
    if (miniPanel && !miniPanel.isDestroyed()) {
      try {
        miniPanel.show();
        miniPanel.focus();
      } catch {
        /* 忽略 */
      }
    }
    log("简版设置已打开");
    return created;
  })()
    .catch((e) => {
      log("简版设置起不来", e && e.message ? e.message : String(e));
      if (created && typeof created.isDestroyed === "function" && !created.isDestroyed()) {
        try {
          created.destroy();
        } catch {
          /* 已经没了就算了 */
        }
      }
      if (miniPanel === created) miniPanel = null;
      return null;
    })
    .finally(() => {
      miniLoading = null;
    });

  return miniLoading;
}

/** 让面板贴住鼠标，并保证不超出屏幕。 */
function positionMiniPanel(at) {
  if (!miniPanel || miniPanel.isDestroyed()) return;
  try {
    // 按鼠标所在那块屏夹取，副屏上右键也能正常弹在鼠标边
    const area = workArea(at);
    const mx = at && Number.isFinite(Number(at.x)) ? Number(at.x) : area.x + area.width / 2;
    const my = at && Number.isFinite(Number(at.y)) ? Number(at.y) : area.y + area.height / 2;

    const x = clampNumber(mx - MINI_W + 36, area.x, area.x + area.width - MINI_W, area.x);
    const y = clampNumber(my - 24, area.y, area.y + area.height - MINI_H, area.y);
    miniPanel.setBounds({ x: Math.round(x), y: Math.round(y), width: MINI_W, height: MINI_H }, false);
  } catch {
    /* 忽略 */
  }
}

/* ------------------------------------------------------------ 工具 */

function buildTools() {
  return [
    {
      id: "cyrene-pet-live_say",
      name: "让桌面上的昔涟说一句话",
      description:
        "在桌面桌宠头顶显示一句话。用户说「让她说……」「跟桌面上的昔涟说一声」「让桌宠提醒我」时使用；读屏评价平时进头顶聊天窗，聊天窗关着时走气泡，也用它说出来。text 是要显示的原话，一到两句、别太长；mode 选 chat（头顶聊天窗口，可累积）或 bubble（单条气泡，会自己消失），不填按当前设置走；ms 是气泡停留毫秒数，可不填；shot 是这次评价对应的截图路径——读屏提示里给了路径时原样传进来，只核销这一张；不传就只当普通一句话说，不会动任何待评价的截图。",
      risk: "safe",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "要显示的话（一到两句）" },
          mode: { type: "string", description: "chat / bubble，不填按设置" },
          ms: { type: "number", description: "气泡停留毫秒，可不填" },
          shot: { type: "string", description: "这次评价对应的截图路径（读屏提示里给的那条）" },
        },
        required: ["text"],
      },
      async execute(args) {
        const text = String((args && args.text) || "").trim();
        if (!text) return "没给要说的内容。";
        if (!isAlive()) {
          const w = await ensureWindow();
          if (!w) return "桌面窗口没起得来，看看插件卡片有没有报错。";
          await new Promise((r) => setTimeout(r, 900));
        } else if (!win.isVisible()) {
          showWindow();
        }
        // 只有显式带了 shot 才算「在读这张图」：
        // 兜底取 pendingReview 会把一条普通提醒误当成评价，说完就把待办核销掉。
        // 读屏提示里已经要求把路径原样传进来，正常流程不会漏。
        const reviewTarget = String((args && args.shot) || "").trim();
        // 评价默认进头顶聊天窗（能累积、能回看）；但聊天窗关着时得退成气泡——
        // 否则说完紧接着的核销广播会把刚显示的那条收掉，用户什么都看不到。
        const isReview = !!reviewTarget;
        const chatOn = cfg.chatEnabled !== false;
        const wanted = String((args && args.mode) || "auto").toLowerCase();
        const mode = isReview
          ? chatOn
            ? "chat"
            : "bubble"
          : wanted === "chat"
            ? "chat"
            : wanted === "bubble"
              ? "bubble"
              : "auto";
        const ok = speakNow({ text: text.slice(0, 600), ms: Number(args && args.ms) || 0, mode });
        // 只核销这句话真正评价的那一张；别把后来新截的图一起清掉
        if (ok) clearReview(reviewTarget);
        if (!ok) return "没送到桌宠窗口。";
        return mode === "bubble" ? "已经在她头顶的气泡里显示了。" : "已经显示在头顶的聊天窗里了。";
      },
    },
    {
      id: "cyrene-pet-live_play",
      name: "让桌面上的昔涟演一个动作",
      description:
        "让桌宠播一个动作。用户说「让她挥挥手」「让她眨眨眼」「让她笑一个」「让她摇一摇」时使用。action 可选 wave（眨眼挥手）/ wink（眨眼）/ smile（笑）/ sway（摇摆）/ random（随机）。",
      risk: "safe",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "动作名：wave / wink / smile / sway / random",
          },
        },
        required: [],
      },
      async execute(args) {
        const action = String((args && args.action) || "random").toLowerCase();
        if (!isAlive()) {
          const w = await ensureWindow();
          if (!w) return "桌面窗口没起得来。";
          await new Promise((r) => setTimeout(r, 900));
        } else if (!win.isVisible()) {
          // 窗口还在但被藏起来了：先请她出来，否则动作演在看不见的地方
          showWindow();
          await new Promise((r) => setTimeout(r, 300));
        }
        const ok = play(action);
        return ok ? "她演了一下。" : "没送到桌宠窗口。";
      },
    },
    {
      id: "cyrene-pet-live_look",
      name: "截一张屏交给昔涟看",
      description:
        "抓一张当前屏幕、存成本地 PNG，并返回文件路径。用户说「让她看看我在干嘛」「看看我屏幕上是什么」「桌宠看看这个」时使用。拿到路径后，必须用 Read 工具读这张图（Read 能看图），再根据画面用 cyrene-pet-live_say 让她说出来；不要凭空猜屏幕内容。",
      risk: "fs-write",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          width: { type: "number", description: "缩略图宽，默认 1280" },
          height: { type: "number", description: "缩略图高，默认 720" },
          screen: { type: "number", description: "第几块屏，从 0 开始，默认 0" },
        },
        required: [],
      },
      async execute(args) {
        // 手动抓屏也要认停用：等 getSources() 的这段时间里插件可能已经被停掉，
        // 不传 abort 的话截图回来照样落盘、清理、回报成功，
        // 等于停用之后还在往磁盘里存屏幕内容。
        const shot = await grabScreen({
          width: Number(args && args.width) || 1280,
          height: Number(args && args.height) || 720,
          screenIndex: Number(args && args.screen) || 0,
          abort: () => !pluginAlive,
        });
        if (!shot.ok) return `这次没截成：${shot.message || "原因不明"}`;
        // 手动抓屏也纳入留存上限，不然按几次就堆一堆
        pruneShots(SHOTS_KEEP, shot.path);
        // 注意：待评价的图由 pruneShots 自己保，不用调用方逐个传
        return [
          "屏幕截图已经存好：",
          shot.path,
          `（${shot.width}×${shot.height}，${Math.round(shot.bytes / 1024)} KB）`,
          "",
          "接下来：用 Read 工具读这个路径看图，再根据看到的画面，用 cyrene-pet-live_say 让她说一句真心的反应，并把这条路径传给 say 的 shot 参数。",
          "如果 Read 提示这个路径在工作区外、没有读取权限，就别猜画面：如实说明，并让用户把截图目录换到工作区内（cyrene-pet-live_watch 的 shotDir）。",
        ].join("\n");
      },
    },
    {
      id: "cyrene-pet-live_selfie",
      name: "给桌面上的昔涟拍一张自拍",
      description:
        "截取桌宠窗口本身，返回 PNG 路径与不透明像素统计，用来确认 Live2D 模型到底有没有画出来。用户问「桌宠显示正常吗」「她是不是黑屏了」「她人在哪」或需要排查渲染时使用。",
      risk: "fs-write",
      effectKind: "write",
      inputSchema: { type: "object", properties: {}, required: [] },
      async execute() {
        if (!isAlive()) return "桌宠窗口现在没开。";
        const shot = await captureSelf(() => !pluginAlive);
        if (!shot.ok) return `自拍失败：${shot.message || "原因不明"}`;
        pruneShots(SHOTS_KEEP, shot.path);
        const lines = [
          `自拍已保存：${shot.path}`,
          `窗口：${shot.width}×${shot.height}`,
          `不透明像素：${shot.opaquePixels}（占比 ${(shot.opaqueRatio * 100).toFixed(2)}%，平均 alpha ${shot.meanAlpha}）`,
        ];
        if (shot.bbox) lines.push(`人物范围：x=${shot.bbox.x} y=${shot.bbox.y} w=${shot.bbox.w} h=${shot.bbox.h}`);
        if (shot.opaqueRatio < 0.005) lines.push("提示：几乎全透明，模型可能没渲染出来。");
        if (shot.state) lines.push(`页面状态：${safeJson(shot.state).slice(0, 600)}`);
        return lines.join("\n");
      },
    },
    {
      id: "cyrene-pet-live_status",
      name: "查看桌面桌宠的运行状态",
      description:
        "查看桌宠窗口有没有开、在什么位置、多大、是否鼠标穿透、页面加载到哪一步。用户问「桌宠开着吗」「她卡住了吗」时使用。",
      risk: "safe",
      effectKind: "read",
      inputSchema: { type: "object", properties: {}, required: [] },
      async execute() {
        const alive = isAlive();
        const lines = [`插件版本：v${PLUGIN_VERSION}`, `窗口：${alive ? (win.isVisible() ? "开着" : "存在但隐藏") : "没开"}`];
        if (alive) {
          try {
            const bounds = win.getBounds();
            lines.push(`实际尺寸：${bounds.width}×${bounds.height}　位置：${bounds.x}, ${bounds.y}`);
          } catch {
            /* 忽略 */
          }
          lines.push(
            `配置尺寸：${Math.round(cfg.width)}×${Math.round(cfg.height)}　整体 ${Math.round((cfg.width / BASE_W) * 100)}%　模型 ${Math.round(cfg.modelZoom * 100)}%`,
          );
          lines.push(`鼠标穿透：${cfg.clickThrough ? "开" : "关"}`);
          lines.push(
            `聊天窗口：${cfg.chatEnabled !== false ? "开" : "关"}（${cfg.chatHoldSec} 秒后收起）` +
              `　语音：${cfg.voiceEnabled ? "开" : "关"}`,
          );
          try {
            const state = await win.webContents.executeJavaScript("window.__cyreneState || null", true);
            lines.push(`页面状态：${state ? safeJson(state).slice(0, 500) : "还没回报"}`);
          } catch {
            lines.push("页面状态：读不到");
          }
        }
        lines.push(`模型目录：${path.join(ROOT, "assets", "models", "cyrene")}`);
        lines.push(`截图目录：${shotsDir({ create: false })}${cfg.shotDir ? "（自定义）" : "（插件私有存储，工作区外）"}`);
        lines.push(`运行日志：${path.join(dataDir(), "pet.log")}（上限约 1 MiB）`);
        return lines.join("\n");
      },
    },
    {
      id: "cyrene-pet-live_size",
      name: "调整桌面桌宠的模型大小",
      description:
        "调整桌面 Live2D 桌宠的大小。用户说「桌宠大一点 / 小一点」「把她调大」「模型太大挡住我了」「桌宠缩到 0.6 倍」时使用。scale 是整体大小倍数（0.35–3，1 = 默认），窗口和模型一起变；zoom 只缩放模型本体（0.3–2.5，1 = 自适应铺满，>1 会略微裁边）；也可以直接给 width / height 指定窗口像素尺寸。不带参数调用时返回当前大小。",
      risk: "write",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          scale: { type: "number", description: "整体大小倍数，0.35–3，1 = 默认" },
          zoom: { type: "number", description: "只缩放模型本体，0.3–2.5，1 = 铺满" },
          width: { type: "number", description: "直接指定窗口宽度（像素）" },
          height: { type: "number", description: "直接指定窗口高度（像素）" },
        },
        required: [],
      },
      async execute(args) {
        const a = args || {};
        const hasAny = ["scale", "zoom", "width", "height"].some((k) => a[k] != null);

        if (!hasAny) {
          const s = sizeSummary();
          return [
            `当前窗口：${s.width}×${s.height}`,
            `整体大小：${Math.round(s.scale * 100)}%（基准 ${BASE_W}×${BASE_H}）`,
            `模型缩放：${Math.round(s.zoom * 100)}%`,
            `屏幕可用区：${s.screen}`,
          ].join("\n");
        }

        if (!isAlive()) {
          const w = await ensureWindow();
          if (w) await new Promise((r) => setTimeout(r, 600));
        }

        const result = applySize({ scale: a.scale, zoom: a.zoom, width: a.width, height: a.height });
        if (!result.ok) return `调大小失败：${result.message}`;

        const s = sizeSummary();
        const lines = [`窗口：${s.width}×${s.height}`, `整体大小：${Math.round(s.scale * 100)}%`];
        if (a.zoom != null) lines.push(`模型缩放：${Math.round(result.config.modelZoom * 100)}%`);
        if (!isAlive()) lines.push("（桌宠窗口现在没开，设置已存，下次打开生效）");
        else if (result.sizeChanged && !result.resized) lines.push("（配置已保存，但窗口没能即时调整）");
        if (!result.persisted) lines.push("（没能写入存储，重启后会恢复）");
        return lines.join("\n");
      },
    },
    {
      id: "cyrene-pet-live_watch",
      name: "控制桌宠的自动读屏",
      description:
        "开关桌面桌宠的自动读屏（定时抓屏并评价）。开着时插件会按间隔截图，并把「要看的图」交给昔涟，由她在对话里 Read 看图、说出评价。不带参数时返回当前读屏状态。用户说「把读屏关掉」「打开读屏」「每十分钟看一眼屏幕」「桌宠别老截屏了」「读屏要出评价」时使用。enabled 总开关；intervalSec 间隔秒数（30–3600）；notify 是否把待评价的图带进下一轮对话；evaluate 是否要求她看图给出评价；grabNow 为 true 时立刻抓一张并进入待评价；shotDir 指定截图目录（留空恢复插件私有存储）。",
      risk: "fs-write",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          enabled: { type: "boolean", description: "打开或关闭自动读屏" },
          intervalSec: { type: "number", description: "间隔秒数，30–3600" },
          notify: { type: "boolean", description: "抓完是否把这张图带进下一轮对话" },
          evaluate: { type: "boolean", description: "抓完是否要求昔涟看图给评价" },
          width: { type: "number", description: "截图宽，默认 1280" },
          height: { type: "number", description: "截图高，默认 720" },
          shotDir: { type: "string", description: "截图存放目录；留空恢复插件私有存储的 shots/" },
          grabNow: { type: "boolean", description: "立刻抓一张，不改其它设置" },
        },
        required: [],
      },
      async execute(args) {
        const a = args || {};

        if (a.grabNow) {
          // 工具主动抓的这一张也按手动算：读屏关着也要照抓照建待办
          const r = await watchOnce({ notify: true, evaluate: true, manual: true });
          if (!r.ok) return `这次没抓成：${r.message || "原因不明"}`;
          return [
            "抓好了：",
            r.path,
            `（${r.width}×${r.height}）`,
            "",
            "现在用 Read 读这张图，然后用 cyrene-pet-live_say 把你看完的评价说出来，shot 参数传上面这个路径。",
          ].join("\n");
        }

        const patch = {};
        if (a.enabled != null) patch.watchEnabled = !!a.enabled;
        if (a.notify != null) patch.watchNotify = !!a.notify;
        if (a.evaluate != null) patch.watchEvaluate = !!a.evaluate;
        if (a.intervalSec != null) patch.watchIntervalSec = Math.round(clampNumber(a.intervalSec, 30, 3600, cfg.watchIntervalSec));
        if (a.width != null) patch.watchWidth = Math.round(clampNumber(a.width, 320, 3840, cfg.watchWidth));
        if (a.height != null) patch.watchHeight = Math.round(clampNumber(a.height, 200, 2160, cfg.watchHeight));
        if (a.shotDir != null) patch.shotDir = String(a.shotDir).trim().slice(0, 400);

        if (Object.keys(patch).length) {
          const saved = saveConfig(patch);
          if (!saved.ok) return `读屏设置没能保存：${saved.message}`;
          scheduleWatch();
          broadcastConfig();
        }

        const w = watchSummary();
        return [
          `自动读屏：${w.enabled ? "开" : "关"}`,
          `间隔：${w.intervalSec} 秒`,
          `抓图尺寸：${w.size}`,
          `截图目录：${w.dir}${w.customDir ? "（自定义）" : "（插件私有存储，工作区外）"}`,
          `对话提醒：${w.notify ? "开" : "关"}`,
          `看图评价：${w.evaluate ? "开" : "关"}`,
          w.lastPath ? `最近一张：${w.lastPath}` : "最近还没抓过",
          w.pending ? `待评价：${w.pending}` : "没有待评价的图",
          w.backlog ? `另有 ${w.backlog} 张更早的截图在等补评价` : "",
        ].join("\n");
      },
    },
    {
      id: "cyrene-pet-live_voice",
      name: "控制桌宠的语音与聊天窗口",
      description:
        "开关桌面桌宠的朗读语音、调语速音量音色，以及控制头顶聊天窗口。不带参数时返回当前状态。用户说「让她说话有声音」「把语音关掉」「说慢一点」「换成男声/女声」「把聊天窗关掉」「只弹气泡」时使用。enabled 语音开关；rate 语速 0.5–2；volume 音量 0–1；pitch 音调 0.5–2；voiceName 指定音色名（留空自动）；chatEnabled 聊天窗开关；test 为 true 时试听一句。",
      risk: "write",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          enabled: { type: "boolean", description: "语音开关" },
          rate: { type: "number", description: "语速 0.5–2，1 为正常" },
          volume: { type: "number", description: "音量 0–1" },
          pitch: { type: "number", description: "音调 0.5–2" },
          voiceName: { type: "string", description: "音色名，留空自动挑中文音色" },
          chatEnabled: { type: "boolean", description: "头顶聊天窗口开关" },
          test: { type: "boolean", description: "试听一句" },
        },
        required: [],
      },
      async execute(args) {
        const a = args || {};
        const patch = {};
        if (a.enabled != null) patch.voiceEnabled = !!a.enabled;
        if (a.chatEnabled != null) patch.chatEnabled = !!a.chatEnabled;
        if (a.rate != null) patch.voiceRate = clampNumber(a.rate, 0.5, 2, cfg.voiceRate);
        if (a.volume != null) patch.voiceVolume = clampNumber(a.volume, 0, 1, cfg.voiceVolume);
        if (a.pitch != null) patch.voicePitch = clampNumber(a.pitch, 0.5, 2, cfg.voicePitch);
        if (a.voiceName != null) patch.voiceName = String(a.voiceName || "").slice(0, 120);

        if (Object.keys(patch).length) {
          const saved = saveConfig(patch);
          if (!saved.ok) return `语音设置没能保存：${saved.message}`;
          // enabled: false 是明确要求静音，连同正在试听的一起停掉
          if (patch.voiceEnabled === false) stopVoiceNow();
          broadcastConfig();
        }

        if (a.test) {
          // 同 IPC 分支：等待期间被静音，就不要补发这条强制试听
          const ticket = voiceStopSeq;
          if (!isAlive()) {
            const w = await ensureWindow();
            if (w) await new Promise((r) => setTimeout(r, 700));
          }
          if (ticket === voiceStopSeq) {
            if (!isAlive()) return "桌宠窗口没开，试听不了。";
            say({ text: "人家在这儿呢，听得见吗？", ms: 3200, mode: "bubble", forceVoice: true });
          }
        }

        const v = voiceSummary();
        return [
          `语音：${v.voiceEnabled ? "开" : "关"}`,
          `语速 ${v.voiceRate}　音量 ${v.voiceVolume}　音调 ${v.voicePitch}`,
          `音色：${v.voiceName || "自动（优先中文）"}`,
          `聊天窗口：${v.chatEnabled ? "开" : "关"}`,
          a.test ? "试听已发出。" : "",
        ]
          .filter(Boolean)
          .join("\n");
      },
    },
    {
      id: "cyrene-pet-live_settings",
      name: "打开桌宠设置面板",
      description:
        "打开一个可视化的桌宠设置窗口，里面有大小滑块、模型缩放、显示/隐藏、鼠标穿透和复位按钮。用户说「打开桌宠设置」「我想自己调桌宠大小」「给我个面板调」时使用。",
      risk: "safe",
      effectKind: "write",
      inputSchema: { type: "object", properties: {}, required: [] },
      async execute() {
        const p = await ensurePanel();
        return p ? "设置面板打开了，拖动滑块就能看到她在桌面上变大小。" : "设置面板没起得来。";
      },
    },
    {
      id: "cyrene-pet-live_window",
      name: "控制桌面桌宠窗口",
      description:
        "显示、隐藏、复位桌宠窗口，或切换鼠标穿透。用户说「把桌宠叫出来」「先把她藏起来」「让她别挡鼠标」「把桌宠放回右下角」时使用。action：show / hide / reset / click-through-on / click-through-off。",
      risk: "write",
      effectKind: "write",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "show / hide / reset / click-through-on / click-through-off",
          },
        },
        required: ["action"],
      },
      async execute(args) {
        const action = String((args && args.action) || "show").toLowerCase();

        if (action === "show") {
          const w = await ensureWindow();
          if (!w) return "窗口没起得来。";
          showWindow();
          return "她出来了。";
        }

        if (action === "hide") return hideWindow() ? "她先躲起来了。" : "窗口本来就没开。";

        if (action === "click-through-on") {
          const r = setClickThrough(true);
          if (!r.ok) return `没能切到鼠标穿透：${r.message}`;
          return r.applied ? "已切到鼠标穿透：点她、拖她都会穿过去。" : "配置已保存，但穿透状态没切成功。";
        }

        if (action === "click-through-off") {
          const r = setClickThrough(false);
          if (!r.ok) return `没能关掉鼠标穿透：${r.message}`;
          return r.applied ? "鼠标穿透已关，可以点她、拖她了。" : "配置已保存，但穿透状态没切成功。";
        }

        if (action === "reset") {
          const w = await ensureWindow();
          if (!w) return "窗口没起得来。";
          // 窗口可能被拖到副屏，按它当前所在的屏放回右下角
          const area = workArea();
          const x = Math.round(area.x + area.width - cfg.width - 24);
          const y = Math.round(area.y + area.height - cfg.height - 8);
          // 先存坐标再挪：存不下来就不挪，免得重启又跳回旧位置
          const saved = saveConfig({ x, y });
          if (!saved.ok) return `复位失败：位置没能保存（${saved.message}）`;
          if (!placeWindowBox(x, y, cfg.width, cfg.height)) return "位置已保存，但移动窗口失败。";
          showWindow();
          return "已经放回右下角。";
        }

        return "不认识的 action：" + action;
      },
    },
  ];
}

/* ------------------------------------------------------------ 生命周期 */

/**
 * 进程级的「上一个实例怎么收摊」钩子。
 *
 * 插件刷新会清掉模块缓存，旧实例的 win / panel / 定时器都还挂在进程里，
 * 新实例却是从 win = null 开始的。只清 IPC 监听不够——旧桌宠窗口还在，
 * 开着读屏的话它的定时器还会继续截图。所以注册前先把上一个实例收掉。
 */
const DISPOSE_KEY = "__cyrenePetLiveDispose";

/**
 * 这一份实例自己写进全局槽位的 disposer。
 *
 * 插件刷新时旧实例的 ctx.onDispose 可能晚于新实例的 register 触发：
 * 那时全局槽位已经属于新实例，旧实例若无条件 delete，就把新实例的收摊钩子抹掉了，
 * 下一次刷新再也收不到那个窗口。所以收摊时先比身份，只有槽位还属于自己才清。
 */
let myDisposer = null;

async function register(ctx) {
  // 同进程里如果还有上一个实例，先让它干净地退出
  try {
    const prev = globalThis[DISPOSE_KEY];
    if (typeof prev === "function") {
      log("发现上一个实例，先清理");
      await prev();
    }
  } catch (e) {
    log("清理上一个实例失败", e && e.message ? e.message : String(e));
  }

  pluginAlive = true;
  currentCtx = ctx;
  cfg = loadConfig(ctx);
  log("启用", safeJson(cfg));

  installIpc(ctx);

  for (const tool of buildTools()) {
    try {
      ctx.registerTool(tool);
    } catch (e) {
      log("注册工具失败", tool.id, e && e.message ? e.message : String(e));
    }
  }

  try {
    ctx.registerPromptProvider({
      id: "pet-window",
      modes: ["chat", "work", "learn", "code"],
      provide() {
        const lines = [];
        if (isAlive() && win.isVisible()) {
          lines.push(`桌面桌宠 cyrene-pet-live：窗口开着，位于屏幕右下角（${cfg.width}×${cfg.height}）。右键她能打开快捷设置。`);
        }
        if (cfg.watchEnabled) {
          lines.push(
            `读屏截图目录：${shotsDir({ create: false })}${
              cfg.shotDir ? "（自定义，对话侧 Read 应按这个路径读）" : "（插件私有存储，可能在工作区外；若 Read 报权限拒绝，请让用户把截图目录换到工作区内，用 cyrene-pet-live_watch 的 shotDir）"
            }`,
          );
        }

        // 读屏：有待评价的图就催一次，必须看图说话；否则只留一条普通提醒
        // 这张要不要送出去看它自己的 notify：手动抓的那张不受全局开关影响
        const now = Date.now();
        const pendingNotify = pendingReview && pendingReview.notify != null ? pendingReview.notify !== false : cfg.watchNotify !== false;
        if (pendingReview && pendingReview.path && pendingNotify) {
          const ageMin = Math.max(0, Math.round((now - pendingReview.at) / 60000));
          if (ageMin <= 30) {
            lines.push(
              [
                `【读屏待评价】桌宠 ${ageMin} 分钟前截了一张屏幕：${pendingReview.path}`,
                `这一轮请务必把这件事做完：先用 Read 读这个路径看图，再用 cyrene-pet-live_say 把你看完的感想说出来（一到两句，具体到画面里的东西，别空泛），并把这张图的路径原样传给 say 的 shot 参数。`,
                `如果 Read 提示这个路径在工作区外、没有读取权限，别猜画面：如实告诉用户，并请用户把截图目录换到工作区内（cyrene-pet-live_watch 的 shotDir 参数）。`,
                `如果有别的事要先回，也可以，但别漏掉这张图。`,
              ].join("\n"),
            );
            if (reviewBacklog.length) {
              const older = reviewBacklog[reviewBacklog.length - 1];
              lines.push(
                `另外还有 ${reviewBacklog.length} 张更早的截图没评价（最新一张：${older.path}）；先处理上面那张，有空再补，补的时候同样把路径传给 shot。`,
              );
            }
          } else {
            // 图太旧了，别拿旧画面当现在
            pendingReview = null;
            reviewBacklog.length = 0;
          }
        } else if (lastShot && lastShot.path && lastShot.at && !lastShot.reviewed && (lastShot.notified === true || (lastShot.notified == null && cfg.watchEnabled && cfg.watchNotify))) {
          // reviewed 的那张已经评价过了：别再每轮把同一条路径和读图建议送一遍
          // 要不要提这张看它自己的 notified，别回头再读全局开关
          const ageMin = Math.round((now - lastShot.at) / 60000);
          if (ageMin <= Math.max(30, Math.round(cfg.watchIntervalSec / 60) * 3)) {
            lines.push(
              `桌宠刚截了一张屏幕（${ageMin} 分钟前）：${lastShot.path}。` +
                `想就画面说一句时，用 Read 读这张图，再用 cyrene-pet-live_say 说出来，shot 参数传这个路径。`,
            );
          }
        }
        return lines.join("\n");
      },
    });
  } catch (e) {
    log("注册提示词失败", e && e.message ? e.message : String(e));
  }

  // 读屏定时器跟着启用一起起来
  scheduleWatch();

  if (cfg.showOnEnable) {
    // 启用就让人出来：短延时后开窗，万一第一次没成，1.5 秒后再补一次
    bootTimer = setTimeout(() => {
      bootTimer = 0;
      if (ctx.signal && ctx.signal.aborted) return;
      void ensureWindow({ show: true }).then((created) => {
        if (created) return;
        setTimeout(() => {
          if (!ctx.signal || !ctx.signal.aborted) void ensureWindow({ show: true });
        }, 1500);
      });
    }, 260);
  }

  try {
    ctx.onDispose(() => {
      void unregister();
    });
  } catch {
    /* 忽略 */
  }

  // 让「下一个实例」能找到这一份的收摊方式（插件刷新时走的就是这条路）
  const self = () => unregister();
  myDisposer = self;
  globalThis[DISPOSE_KEY] = self;
}

async function unregister() {
  // 先给进行中的抓屏打上作废标记，再清定时器
  pluginAlive = false;
  watchGeneration += 1;
  // 只清自己的那份：旧实例的 onDispose 可能晚于新实例 register，
  // 无条件 delete 会把新实例刚挂上的收摊钩子一起抹掉。
  if (myDisposer && globalThis[DISPOSE_KEY] === myDisposer) {
    try {
      delete globalThis[DISPOSE_KEY];
    } catch {
      globalThis[DISPOSE_KEY] = undefined;
    }
  }
  myDisposer = null;
  if (bootTimer) {
    clearTimeout(bootTimer);
    bootTimer = 0;
  }
  if (sizeVerifyTimer) {
    clearTimeout(sizeVerifyTimer);
    sizeVerifyTimer = 0;
  }
  if (resizeLockTimer) {
    clearTimeout(resizeLockTimer);
    resizeLockTimer = 0;
  }
  if (watchTimer) {
    clearInterval(watchTimer);
    watchTimer = 0;
  }
  removeIpc();
  dragging = null;
  if (isAlive()) {
    try {
      win.destroy();
    } catch {
      /* 忽略 */
    }
  }
  if (panel && !panel.isDestroyed()) {
    try {
      panel.destroy();
    } catch {
      /* 忽略 */
    }
  }
  if (miniPanel && !miniPanel.isDestroyed()) {
    try {
      miniPanel.destroy();
    } catch {
      /* 忽略 */
    }
  }
  win = null;
  pageReady = false;
  pendingSends.length = 0;
  pendingConfig = null;
  wantVisible = false;
  panel = null;
  panelLoading = null;
  miniPanel = null;
  miniLoading = null;
  lastShot = null;
  pendingReview = null;
  reviewBacklog.length = 0;
  opening = null;
  log("已停用");
}

/** 插件卡片的「打开」按钮：直接给出设置面板，大小可当场拖。 */
async function open() {
  const p = await ensurePanel();
  if (!p && !isAlive()) {
    const w = await ensureWindow();
    if (w) showWindow();
  }
}

module.exports = { register, unregister, open };
