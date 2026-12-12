/**
 * 昔涟 · 直播互动 AI 引擎
 *
 * 两件事，各自独立、都能单独关掉：
 *   1. 台词生成 —— 把「发生了什么」交给大模型，换回一句能直接念出来的话
 *   2. 语音合成 —— 把这句话交给 TTS，换回一段音频给页面播放
 *
 * 接口按 OpenAI 兼容格式写，baseUrl / path / 模型名都可以改：
 *   POST {llm.baseUrl}/chat/completions   → { choices:[{ message:{ content } }] }
 *   POST {tts.baseUrl}{tts.path}          → 二进制音频，或 JSON 里带 url / base64
 *
 * 任何一步失败都不影响画面：降级成原来的模板文案，只是没有声音。
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

/** 插件根目录：配置里的相对路径都相对这里解析，换机器不用改配置 */
const PLUGIN_ROOT = path.resolve(__dirname, "..");

/**
 * 解析配置里的文件路径。
 * 绝对路径照用；相对路径相对插件根，避免跟着 cwd 跑偏。
 */
function resolveAssetPath(file) {
  const raw = String(file || "").trim();
  if (!raw) return "";
  return path.isAbsolute(raw) ? raw : path.join(PLUGIN_ROOT, raw);
}

/* ---------------------------------------------------------- 默认配置 */

const DEFAULT_PERSONA = [
  "你正在做直播，是直播间里的主播。",
  "观众在弹幕里和你聊天，你要像真人主播一样，随口接一句。",
  "说话要口语、短、有反应，别像客服念稿，也别长篇大论。",
  "不要写动作描写，不要加括号、星号或旁白，不要解释自己在做什么。",
  "只输出你要说出口的那一句话，不要引号，不要换行。",
].join("\n");

const DEFAULTS = {
  enabled: false,

  llm: {
    baseUrl: "https://api.xiaomimimo.com/v1",
    apiKey: "",
    model: "mimo-v2.6-flash",
    temperature: 0.9,
    /**
     * 直播场景字数越少越快。实测 MiMo：120 tokens ≈ 1.4s，60 ≈ 1.7s。
     * 卡在 80 既能说出完整一句，又不会拖太久。
     */
    maxTokens: 80,
    timeoutMs: 12000,
    persona: DEFAULT_PERSONA,
    /** 额外塞进请求体的字段，比如 { thinking: { type: "disabled" } } */
    extraBody: null,
  },

  tts: {
    enabled: false,
    /**
     * openai = POST {path}，{ model, input, voice, response_format }
     * mimo   = POST {baseUrl}/chat/completions，api-key 头 + messages + audio.voice（音色克隆）
     */
    protocol: "openai",
    baseUrl: "",
    apiKey: "",
    path: "/audio/speech",
    model: "tts-1",
    voice: "alloy",
    /** mp3 / wav / opus / aac / flac */
    format: "mp3",
    speed: 1,
    /**
     * 实测服务端偶尔一次要 60 秒才回（排队/冷启动）。
     * 直播里等这么久不如不要，超时就放弃这条的语音，气泡照常。
     */
    timeoutMs: 20000,
    /** 额外塞进请求体的字段 */
    extraBody: null,

    /** mimo 克隆用：参考音频路径；给了就当音色克隆，不给走普通合成 */
    voiceAudioPath: "",
    /**
     * 参考音频最长留几秒。实测：5s ≈ 1.5s，8s ≈ 3.0s，12s 会掉到 10s。
     * 上传体积直接决定合成延迟，所以默认压到 5 秒。
     */
    voiceRefMaxSec: 5,
    /** mimo 的音色/语气描述，塞进 messages 的第一条 user */
    stylePrompt: "",

    /** 把生成音频里的长静音压短，直播节奏才不拖 */
    trimSilence: true,
    /** 压完之后保留多长静音（毫秒） */
    silenceKeepMs: 220,
    /** 多长的静音才值得压（毫秒） */
    silenceMinMs: 320,
    /** 输出时长超过「这句话应有长度」多少倍就重试（模型偶尔会把音色描述也念进去） */
    maxDurationRatio: 2.2,
    /** 超长重试几次 */
    retryOnTooLong: 1,
  },

  reply: {
    /** 哪几类事件交给 AI 回应 */
    kinds: { danmaku: true, gift: true, guard: true, superChat: true, enter: false },
    /** 生成台词的字数上限 */
    maxChars: 40,
    /** 两次生成之间至少隔多久（毫秒），防止弹幕刷屏时把额度烧穿 */
    minGapMs: 1200,
    /** 队列最多排几条，超了直接丢新的 */
    queueMax: 4,
    /** 带多少条最近弹幕作为上下文 */
    contextLines: 6,
    /**
     * 哪几类事件带上下文。
     * 礼物/上舰只该道谢，带上下文会把上一条弹幕的事一起答进去（实测会串味）。
     */
    contextKinds: { danmaku: true, gift: false, guard: false, superChat: false, enter: false },
    /** 撞上 429 时退避重试几次；直播里多等两秒换一句有声音，值 */
    retryOn429: 1,
    retryWaitMs: 2000,
  },
};

/* ---------------------------------------------------------- 小工具 */

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(v, min, max, fallback) {
  const n = num(v, fallback);
  return Math.min(max, Math.max(min, n));
}

/** baseUrl 末尾去掉斜杠，path 保证以斜杠开头 */
function joinUrl(base, path) {
  const b = String(base || "").replace(/\/+$/, "");
  const p = String(path || "").replace(/^\/+/, "");
  return p ? `${b}/${p}` : b;
}

/* ---------------------------------------------------------- WAV 裁剪 */

/**
 * 读 WAV 头。不是 WAV 返回 null。
 *
 * 不能假设 fmt 就在固定偏移：合法 RIFF 允许在 fmt 前面塞 JUNK、LIST、fact 等
 * 附加块（很多录音软件和剪辑工具都会这么写）。按 22/24/34 硬读会把这些块的
 * 内容当成声道数、采样率，bytesPerSec 跟着算错，sliceWav() 就会把音频裁成
 * 零点零几秒。所以 fmt 和 data 一样，都得顺着块表找到再读。
 */
function readWav(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;

  let off = 12;
  let fmt = null;
  let data = null;

  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    const avail = buf.length - body;

    if (id === "fmt " && !fmt && size >= 16 && avail >= 16) {
      fmt = {
        ch: buf.readUInt16LE(body + 2),
        sr: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data" && !data) {
      // 流式写出的 WAV 会把长度留成 0 或 0xFFFFFFFF，按实际余量算
      const declared = size === 0 || size === 0xffffffff ? avail : size;
      data = { dataOff: body, dataLen: Math.min(declared, Math.max(0, avail)) };
      if (fmt) break;
    }

    // 块长度按奇偶补齐；长度字段坏掉时别让 off 原地打转或冲出界
    const next = body + size + (size % 2);
    if (next <= off) break;
    off = next;
  }

  if (!fmt || !data) return null;

  const { ch, sr, bits } = fmt;
  if (!ch || !sr || !bits) return null;

  const bytesPerSec = sr * ch * (bits / 8);
  if (!(bytesPerSec > 0)) return null;

  return {
    ch,
    sr,
    bits,
    dataOff: data.dataOff,
    dataLen: data.dataLen,
    bytesPerSec,
    seconds: data.dataLen / bytesPerSec,
  };
}

/** 截前 n 秒并重写大小字段；原本就够短则原样返回 */
function sliceWav(buf, info, maxSec) {
  if (!info || !(maxSec > 0) || info.seconds <= maxSec) return buf;
  const want = Math.floor(info.bytesPerSec * maxSec);
  const body = buf.subarray(info.dataOff, info.dataOff + want);
  const header = Buffer.from(buf.subarray(0, info.dataOff));
  header.writeUInt32LE(Math.max(0, header.length - 8 + body.length), 4);
  // data 块前面可能有 LIST/JUNK 等附加块，长度字段不在固定偏移 40，
  // 而是紧挨着 data 内容：dataOff - 4。
  header.writeUInt32LE(body.length, info.dataOff - 4);
  return Buffer.concat([header, body]);
}

function mimeOfExt(file) {
  const ext = String(file || "").toLowerCase();
  if (ext.endsWith(".wav")) return "audio/wav";
  if (ext.endsWith(".m4a") || ext.endsWith(".mp4")) return "audio/mp4";
  if (ext.endsWith(".ogg")) return "audio/ogg";
  if (ext.endsWith(".flac")) return "audio/flac";
  return "audio/mpeg";
}

/** 中文口播的大致语速：每秒 4-5 个字 */
function estimateSpeechSeconds(text) {
  const chars = Array.from(String(text || "")).length;
  return Math.max(1.2, chars / 4.5 + 0.6);
}

/**
 * 把长静音压短。
 *
 * MiMo 生成同样一句话，时长能从 3.5 秒飘到 19 秒 ——
 * 内容是同一句，中间插了越来越长的空白（实测最长一段 4 秒）。
 * 直播里这种空档听起来像卡住，压掉就好。
 *
 * @param {Buffer} buf 原始 WAV
 * @param {object} [opts]
 * @param {number} [opts.threshold] 静音判定（相对峰值的比例）
 * @param {number} [opts.keepMs]    保留多长静音
 * @param {number} [opts.minMs]     多长的静音才值得压
 * @returns {{buffer:Buffer, before:number, after:number, savedMs:number}|null}
 */
function compactSilence(buf, opts = {}) {
  const info = readWav(buf);
  if (!info || info.bits !== 16) return null;

  const frameMs = 20;
  const perFrame = Math.floor((info.sr * frameMs) / 1000);
  if (perFrame < 1) return null;

  const bytesPerSample = info.bits / 8;
  const totalFrames = Math.floor(info.dataLen / (perFrame * bytesPerSample * info.ch));
  if (totalFrames < 5) return null;

  // 每帧 RMS
  const rms = new Array(totalFrames);
  let peak = 0;
  for (let f = 0; f < totalFrames; f += 1) {
    let sum = 0;
    for (let i = 0; i < perFrame; i += 1) {
      const off = info.dataOff + ((f * perFrame + i) * bytesPerSample * info.ch);
      const v = buf.readInt16LE(off) / 32768;
      sum += v * v;
    }
    const r = Math.sqrt(sum / perFrame);
    rms[f] = r;
    if (r > peak) peak = r;
  }
  if (peak <= 0) return null;

  const ratio = Math.max(0.005, Math.min(0.5, Number(opts.threshold) || 0.04));
  const threshold = peak * ratio;
  const keepMs = Math.max(0, Number(opts.keepMs) || 0) || 220;
  const minMs = Math.max(keepMs, Number(opts.minMs) || 0) || 320;

  const keepFrames = Math.round(keepMs / frameMs);
  const minFrames = Math.round(minMs / frameMs);

  // 标记要保留的帧
  const keep = new Array(totalFrames).fill(true);
  let f = 0;
  let removedFrames = 0;

  while (f < totalFrames) {
    if (rms[f] > threshold) {
      f += 1;
      continue;
    }
    // 一段静音
    const start = f;
    while (f < totalFrames && rms[f] <= threshold) f += 1;
    const len = f - start;

    if (len > minFrames) {
      // 只保留开头那一小段，其余丢掉
      for (let k = start + keepFrames; k < f; k += 1) keep[k] = false;
      removedFrames += len - keepFrames;
    }
  }

  if (removedFrames <= 0) {
    return { buffer: buf, before: info.seconds, after: info.seconds, savedMs: 0 };
  }

  // 按帧重建 PCM
  const frameBytes = perFrame * bytesPerSample * info.ch;
  const chunks = [];
  for (let k = 0; k < totalFrames; k += 1) {
    if (!keep[k]) continue;
    const at = info.dataOff + k * frameBytes;
    chunks.push(buf.subarray(at, at + frameBytes));
  }
  // 尾巴上不足一帧的部分原样接上
  const tailStart = info.dataOff + totalFrames * frameBytes;
  if (tailStart < info.dataOff + info.dataLen) {
    chunks.push(buf.subarray(tailStart, info.dataOff + info.dataLen));
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.from(buf.subarray(0, info.dataOff));
  header.writeUInt32LE(Math.max(0, header.length - 8 + body.length), 4);
  header.writeUInt32LE(body.length, info.dataOff - 4);

  const out = Buffer.concat([header, body]);
  const outInfo = readWav(out);
  return {
    buffer: out,
    before: info.seconds,
    after: outInfo ? outInfo.seconds : info.seconds,
    savedMs: Math.round((info.seconds - (outInfo ? outInfo.seconds : info.seconds)) * 1000),
  };
}

/**
 * 模型的回话经常带引号、换行、括号里的动作。
 * 这里只做保守清理：保留内容，去掉明显不该念出来的壳。
 */
function cleanLine(text, maxChars) {
  let s = String(text == null ? "" : text).trim();
  if (!s) return "";

  // 取第一段非空行，模型偶尔会自己换行
  const firstLine = s
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter(Boolean)[0];
  if (firstLine) s = firstLine;

  // 去掉整句包裹的引号
  s = s.replace(/^[「『"'“”‘’]+/, "").replace(/[」』"'“”‘’]+$/, "");

  // 去掉开头的括号动作描写：（笑）（挥手）[笑] *笑*
  s = s.replace(/^[（(\[【][^）)\]】]{0,20}[）)\]】]\s*/, "");
  s = s.replace(/^\*[^*]{0,20}\*\s*/, "");

  // 模型偶尔会把名字写成「名字：台词」
  s = s.replace(/^[^：:\s]{1,12}[：:]\s*/, "");

  s = s.trim();

  const n = Math.max(8, Number(maxChars) || 40);
  if (s.length > n) {
    // 截断时尽量停在标点后面，念起来不突兀
    const cut = s.slice(0, n);
    const lastPunct = Math.max(
      cut.lastIndexOf("，"),
      cut.lastIndexOf("。"),
      cut.lastIndexOf("！"),
      cut.lastIndexOf("？"),
      cut.lastIndexOf("~"),
      cut.lastIndexOf("…"),
    );
    s = lastPunct >= Math.floor(n * 0.5) ? cut.slice(0, lastPunct + 1) : cut;
  }

  return s.trim();
}

/** 把事件整理成给模型看的一行 */
function describeEvent(kind, e) {
  const user = String((e && e.user) || "观众");
  if (kind === "danmaku") {
    return `【弹幕】${user}：${String((e && e.text) || "").slice(0, 80)}`;
  }
  if (kind === "gift") {
    const n = Math.max(1, Number((e && e.num) || 1));
    const price = Number((e && e.price) || 0);
    return `【礼物】${user} 送了 ${(e && e.giftName) || "礼物"}${n > 1 ? ` ×${n}` : ""}${
      price > 0 ? `（价值 ${price}）` : ""
    }`;
  }
  if (kind === "guard") {
    const level = { 1: "总督", 2: "提督", 3: "舰长" }[Number((e && e.guardLevel) || 3)] || "舰长";
    return `【上舰】${user} 上了${level}`;
  }
  if (kind === "superChat") {
    const price = Number((e && e.price) || 0);
    return `【醒目留言】${user}${price > 0 ? `（¥${price}）` : ""}：${String((e && e.text) || "").slice(0, 100)}`;
  }
  if (kind === "enter") {
    return `【进场】${user} 进入了直播间`;
  }
  return `【事件】${user}`;
}

/* ---------------------------------------------------------- 引擎 */

/**
 * @param {object} options
 * @param {object} options.config    config.json 里的 ai 段
 * @param {(line:string)=>void} [options.log]
 */
function createAiEngine(options = {}) {
  const raw = options.config && typeof options.config === "object" ? options.config : {};
  const log = typeof options.log === "function" ? options.log : () => {};

  const cfg = {
    enabled: raw.enabled === true,
    llm: { ...DEFAULTS.llm, ...(raw.llm || {}) },
    tts: { ...DEFAULTS.tts, ...(raw.tts || {}) },
    reply: {
      ...DEFAULTS.reply,
      ...(raw.reply || {}),
      kinds: { ...DEFAULTS.reply.kinds, ...((raw.reply && raw.reply.kinds) || {}) },
      contextKinds: { ...DEFAULTS.reply.contextKinds, ...((raw.reply && raw.reply.contextKinds) || {}) },
    },
  };

  // 环境变量优先级最高，方便不把 key 写进文件
  cfg.llm.apiKey = String(process.env.BILI_PET_LLM_KEY || cfg.llm.apiKey || "").trim();
  cfg.tts.apiKey = String(process.env.BILI_PET_TTS_KEY || cfg.tts.apiKey || cfg.llm.apiKey || "").trim();
  cfg.tts.baseUrl = String(cfg.tts.baseUrl || cfg.llm.baseUrl || "").trim();

  // MiMo 协议默认就走 chat/completions，path 没填时补上
  if (String(cfg.tts.protocol || "").toLowerCase() === "mimo" && !cfg.tts.path) {
    cfg.tts.path = "/chat/completions";
  }

  const state = {
    queue: [],
    running: false,
    lastReplyAt: 0,
    context: [],
    stats: {
      generated: 0,
      generateFailed: 0,
      skipped: 0,
      dropped: 0,
      spoken: 0,
      speakFailed: 0,
      rateLimited: 0,
      silenceTrimmed: 0,
      tooLongRetried: 0,
      lastError: "",
      lastText: "",
      lastAt: 0,
    },
  };

  /** 合成好的音频：id -> { buffer, mime, ext, at } */
  const audio = new Map();
  const AUDIO_MAX = 24;

  /** 待处理的事件；一次只跑一条，防止并发打爆 TTS 被限流 */
  const jobs = [];
  let pumping = false;
  const queueMax = Math.max(1, Math.min(50, Number(cfg.reply.queueMax) || 4));

  /** 每次 stop() 自增；旧任务发现代数变了就整条作废 */
  let generation = 0;
  /** 正在跑的 HTTP 请求，stop() 时统一 abort */
  const inflight = new Set();

  const llmReady = Boolean(cfg.llm.baseUrl && cfg.llm.model && cfg.llm.apiKey);
  const ttsReady = Boolean(cfg.tts.enabled && cfg.tts.baseUrl && cfg.tts.model && cfg.tts.apiKey);

  if (cfg.enabled && !llmReady) {
    log("AI 已打开，但 llm.apiKey / baseUrl / model 没填全，先按原样念弹幕");
  }

  /* ---------------- 上下文 ---------------- */

  function note(kind, e) {
    const line = describeEvent(kind, e);
    state.context.push({ at: Date.now(), line });
    const keep = Math.max(2, Math.min(20, Number(cfg.reply.contextLines) || 6));
    if (state.context.length > keep * 2) state.context.splice(0, state.context.length - keep);
  }

  function recentContext(limit) {
    const n = Math.max(0, Math.min(20, Number(limit) || 0));
    if (!n) return [];
    return state.context.slice(-n).map((x) => x.line);
  }

  /* ---------------- HTTP ---------------- */

  /**
   * 发一次 POST，并把 deadline 留给调用者。
   *
   * fetch 只要收到响应头就 resolve 了，真正的 body 是之后才读的：
   * 服务端先回头、再慢慢吐（或者干脆卡住）时，如果这里就把计时器清掉，
   * res.json() / res.arrayBuffer() 会无限期等下去，串行的回复队列也跟着堵死。
   *
   * 所以返回 { res, finish }：signal 的计时器一直挂到调用者读完 body，
   * 调用者必须在 finally 里 finish()。
   */
  async function postJson(url, body, headers, timeoutMs) {
    const controller = new AbortController();
    inflight.add(controller);
    const limitMs = Math.max(1000, Number(timeoutMs) || 12000);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, limitMs);

    let res;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(headers || {}) },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      inflight.delete(controller);
      clearTimeout(timer);
      throw e;
    }

    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      inflight.delete(controller);
    };

    return {
      res,
      limitMs,
      timedOut() {
        return timedOut;
      },
      /** 读完 body 后收尾；只清计时器，不动连接 */
      finish,
      /** 不再读这条响应时主动断掉，别把半开的连接留到超时之后 */
      abort() {
        try {
          if (res.body && typeof res.body.cancel === "function") {
            res.body.cancel().catch(() => {});
          }
        } catch {
          /* 忽略 */
        }
        try {
          controller.abort();
        } catch {
          /* 忽略 */
        }
        finish();
      },
    };
  }

  /** 在 deadline 内读完 body；超时给一句看得懂的话，别只抛 AbortError */
  async function readBody(handle, label, reader) {
    try {
      return await reader(handle.res);
    } catch (e) {
      if (handle.timedOut()) {
        const err = new Error(`${label} 超时：${Math.round(handle.limitMs / 1000)} 秒内没读完响应体`);
        err.code = "ETIMEDOUT";
        throw err;
      }
      throw e;
    }
  }

  function authHeaders(key) {
    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, Math.max(0, ms)));
  }

  /**
   * 带退避重试的 POST。
   *
   * 实测两种情况：
   *   · 同样的请求连发会撞 429，隔两秒再试就过了
   *   · 参考音频很大（38MB base64）时服务端偶发 ECONNRESET，重发就好
   * 直播里宁可多等这一下，也比一句话没声音强。
   */
  async function postJsonRetry(url, body, headers, timeoutMs, label) {
    // 0 是合法配置（完全不重试），不能用 `|| 1` 把它吞掉
    const rawRetries = Number(cfg.reply.retryOn429);
    const retries = Number.isFinite(rawRetries) ? Math.max(0, Math.min(3, Math.round(rawRetries))) : 1;
    const waitMs = Math.max(200, Number(cfg.reply.retryWaitMs) || 2000);

    let lastErr = null;
    let attempt = 0;

    while (attempt <= retries) {
      let handle = null;
      try {
        handle = await postJson(url, body, headers, timeoutMs);
      } catch (err) {
        lastErr = err;
        // 网络层错误（ECONNRESET / socket hang up / 超时）也值得再试一次
        state.stats.networkRetried += 1;
        if (attempt >= retries) {
          throw new Error(`${label} 网络失败：${err && err.message ? err.message : String(err)}`);
        }
        attempt += 1;
        log(`${label} 网络失败，${waitMs}ms 后重试（第 ${attempt} 次）`, err && err.message ? err.message : "");
        await sleep(waitMs);
        continue;
      }

      const res = handle.res;

      if (res.status === 429) {
        state.stats.rateLimited += 1;
        if (attempt >= retries) return handle;
        handle.abort();
        attempt += 1;
        log(`${label} 被限流，${waitMs}ms 后重试（第 ${attempt} 次）`);
        await sleep(waitMs);
        continue;
      }

      // 5xx 也重试一次，服务端偶发抽风
      if (res.status >= 500 && attempt < retries) {
        state.stats.serverErrorRetried += 1;
        handle.abort();
        attempt += 1;
        log(`${label} 服务端 ${res.status}，${waitMs}ms 后重试（第 ${attempt} 次）`);
        await sleep(waitMs);
        continue;
      }

      // 交给调用者读 body；它读完要自己 finish()
      return handle;
    }

    throw lastErr || new Error(`${label} 重试后仍然失败`);
  }

  /* ---------------- 台词生成 ---------------- */

  function buildMessages(kind, e) {
    const persona = String(cfg.llm.persona || DEFAULT_PERSONA);
    const maxChars = Math.max(8, Number(cfg.reply.maxChars) || 40);

    const system = [
      persona,
      "",
      `这次最多说 ${maxChars} 个字。`,
      "观众说的是内容，你要接住他的意思，别只是复读。",
      "如果对方只是刷表情或没有实际内容，就轻轻带过一句。",
    ].join("\n");

    // 只有配置允许的事件类型才带上下文，免得礼物道谢把上一条弹幕也答进去
    const withContext = cfg.reply.contextKinds[kind] === true;
    const self = describeEvent(kind, e);
    const ctxLines = withContext ? recentContext(cfg.reply.contextLines).filter((x) => x !== self) : [];

    const user = [
      ctxLines.length ? `刚才直播间里发生过的（仅供参考，不要复述，也不要回应里面的人）：\n${ctxLines.join("\n")}` : "",
      "",
      `现在需要你回应的这一条：${self}`,
      "",
      "只回应这一条，只输出你要说的那一句话。",
    ]
      .filter(Boolean)
      .join("\n");

    return [
      { role: "system", content: system },
      { role: "user", content: user },
    ];
  }

  async function generateLine(kind, e) {
    if (!llmReady) return "";

    const url = joinUrl(cfg.llm.baseUrl, "/chat/completions");
    const body = {
      model: String(cfg.llm.model),
      messages: buildMessages(kind, e),
      temperature: clamp(cfg.llm.temperature, 0, 2, 0.9),
      max_tokens: Math.round(clamp(cfg.llm.maxTokens, 16, 800, 120)),
      stream: false,
      ...(cfg.llm.extraBody && typeof cfg.llm.extraBody === "object" ? cfg.llm.extraBody : {}),
    };

    const handle = await postJsonRetry(url, body, authHeaders(cfg.llm.apiKey), cfg.llm.timeoutMs, "LLM");
    try {
      const res = handle.res;
      if (!res.ok) {
        const text = await readBody(handle, "LLM", (r) => r.text()).catch(() => "");
        throw new Error(`HTTP ${res.status} ${String(text).slice(0, 160)}`);
      }
      const data = await readBody(handle, "LLM", (r) => r.json());
      const content =
        (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "";
      return cleanLine(content, cfg.reply.maxChars);
    } finally {
      handle.finish();
    }
  }

  /* ---------------- 语音合成 ---------------- */

  function rememberAudio(buffer, mime, ext) {
    const id = crypto.randomBytes(8).toString("hex");
    audio.set(id, { buffer, mime, ext, at: Date.now() });
    while (audio.size > AUDIO_MAX) {
      const oldest = audio.keys().next().value;
      audio.delete(oldest);
    }
    return { id, ext };
  }

  /** 从 JSON 响应里挖出音频；挖不到返回 null */
  async function audioFromJson(data, timeoutMs) {
    if (!data || typeof data !== "object") return null;

    const first = Array.isArray(data.data) ? data.data[0] : null;
    const directUrl = (first && (first.url || first.audio_url)) || data.url || data.audio_url;
    if (directUrl) {
      // 二次下载也要有 deadline：有些服务只给一个对象存储链接，
      // 那边卡住时同样会把后面的语音队列全堵死。
      const limitMs = Math.max(1000, Number(timeoutMs) || 12000);
      const controller = new AbortController();
      inflight.add(controller);
      const timer = setTimeout(() => controller.abort(), limitMs);
      try {
        const res = await fetch(directUrl, { signal: controller.signal });
        if (!res.ok) throw new Error(`音频下载失败 HTTP ${res.status}`);
        const type = String(res.headers.get("content-type") || "audio/mpeg");
        const buf = Buffer.from(await res.arrayBuffer());
        return { buffer: buf, mime: type, ext: extFromMime(type) };
      } catch (e) {
        if (e && e.name === "AbortError") {
          throw new Error(`音频下载超时：${Math.round(limitMs / 1000)} 秒内没下完`);
        }
        throw e;
      } finally {
        clearTimeout(timer);
        inflight.delete(controller);
      }
    }

    const b64 =
      (first && (first.b64_json || first.audio_base64 || first.audio)) ||
      data.b64_json ||
      data.audio_base64 ||
      data.audio;
    if (typeof b64 === "string" && b64.length >= 16) {
      const clean = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
      const buf = Buffer.from(clean, "base64");
      const type = String(data.mime_type || data.content_type || "audio/mpeg");
      return { buffer: buf, mime: type, ext: extFromMime(type) };
    }

    return null;
  }

  function extFromMime(mime) {
    const m = String(mime || "").toLowerCase();
    if (m.includes("wav")) return "wav";
    if (m.includes("ogg") || m.includes("opus")) return "opus";
    if (m.includes("aac")) return "aac";
    if (m.includes("flac")) return "flac";
    if (m.includes("mpeg") || m.includes("mp3")) return "mp3";
    return "mp3";
  }

  /* ---------------- MiMo 音色克隆 ---------------- */

  /** 参考音频的 data URL，读一次缓存住；WAV 按配置决定要不要截短 */
  let voiceRefCache = null;
  let voiceRefInfo = { bytes: 0, seconds: 0, trimmed: false, file: "" };

  function loadVoiceRef() {
    if (voiceRefCache !== null) return voiceRefCache;

    const rawFile = String(cfg.tts.voiceAudioPath || "").trim();
    if (!rawFile) {
      voiceRefCache = "";
      return "";
    }

    // 相对路径相对插件根，绝对路径照用
    const file = resolveAssetPath(rawFile);

    try {
      let buf = fs.readFileSync(file);
      const info = readWav(buf);
      const maxSec = Number(cfg.tts.voiceRefMaxSec) || 0;

      if (info && maxSec > 0 && info.seconds > maxSec) {
        const before = buf.length;
        buf = sliceWav(buf, info, maxSec);
        log(
          `参考音频 ${info.seconds.toFixed(1)}s → ${maxSec}s`,
          `${(before / 1024 / 1024).toFixed(1)}MB → ${(buf.length / 1024).toFixed(0)}KB`,
        );
        voiceRefInfo = { bytes: buf.length, seconds: maxSec, trimmed: true, file };
      } else {
        if (!info) {
          log("参考音频不是 WAV，按原样发送", `${(buf.length / 1024 / 1024).toFixed(2)}MB`);
        } else {
          log("参考音频按原样发送", `${info.seconds.toFixed(1)}s`, `${(buf.length / 1024 / 1024).toFixed(2)}MB`);
        }
        voiceRefInfo = {
          bytes: buf.length,
          seconds: info ? info.seconds : 0,
          trimmed: false,
          file,
        };
      }

      voiceRefCache = `data:${mimeOfExt(file)};base64,${buf.toString("base64")}`;
      log("参考音频已就绪", `${(voiceRefCache.length / 1024 / 1024).toFixed(2)}MB(base64)`);
    } catch (e) {
      voiceRefCache = "";
      log("参考音频读取失败", file, e && e.message ? e.message : String(e));
    }
    return voiceRefCache;
  }

  /**
   * MiMo 原生 TTS：复用 chat/completions，认证头是 api-key。
   * 要念的文本放 messages 里（role=assistant），音色描述放前一条 user。
   */
  async function synthesizeMimo(text) {
    const voice = loadVoiceRef();
    const messages = [];
    const style = String(cfg.tts.stylePrompt || "").trim();
    if (style) messages.push({ role: "user", content: style });
    messages.push({ role: "assistant", content: text });

    const body = {
      model: String(cfg.tts.model),
      messages,
      audio: { format: String(cfg.tts.format || "wav") },
    };
    if (voice) body.audio.voice = voice;
    if (cfg.tts.extraBody && typeof cfg.tts.extraBody === "object") Object.assign(body, cfg.tts.extraBody);

    const url = joinUrl(cfg.tts.baseUrl, cfg.tts.path || "/chat/completions");
    const headers = { "api-key": cfg.tts.apiKey };
    const fmt = String(cfg.tts.format || "wav");

    const expected = estimateSpeechSeconds(text);
    const ratio = Number(cfg.tts.maxDurationRatio);
    // 0 或负数 = 关掉时长校验（用长参考音频时容易偏长，索性不拦）
    const checkDuration = Number.isFinite(ratio) && ratio > 0;
    const limit = expected * (checkDuration ? Math.max(1.2, ratio) : Infinity);
    const maxTries = checkDuration
      ? Math.max(0, Math.min(2, Number(cfg.tts.retryOnTooLong) || 0))
      : 0;

    let best = null;

    for (let attempt = 0; attempt <= maxTries; attempt += 1) {
      const handle = await postJsonRetry(url, body, headers, cfg.tts.timeoutMs, "MiMo TTS");
      let data;
      try {
        const res = handle.res;
        if (!res.ok) {
          const detail = await readBody(handle, "MiMo TTS", (r) => r.text()).catch(() => "");
          throw new Error(`MiMo TTS HTTP ${res.status} ${String(detail).slice(0, 160)}`);
        }
        data = await readBody(handle, "MiMo TTS", (r) => r.json()).catch(() => null);
      } finally {
        handle.finish();
      }

      const b64 =
        (data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.audio
          ? data.choices[0].message.audio.data
          : "") || "";
      if (typeof b64 !== "string" || !b64.trim()) {
        throw new Error("MiMo TTS 返回里没有 choices[0].message.audio.data");
      }

      const raw = Buffer.from(b64, "base64");
      if (!raw.length) throw new Error("MiMo TTS 返回空音频");

      // 先压静音，再判断长度
      let out = raw;
      if (cfg.tts.trimSilence !== false && fmt === "wav") {
        const cut = compactSilence(raw, {
          keepMs: cfg.tts.silenceKeepMs,
          minMs: cfg.tts.silenceMinMs,
        });
        if (cut && cut.savedMs > 0) {
          out = cut.buffer;
          state.stats.silenceTrimmed += 1;
          log(`压掉静音 ${cut.savedMs}ms`, `${cut.before.toFixed(1)}s → ${cut.after.toFixed(1)}s`);
        }
      }

      const info = readWav(out);
      const sec = info ? info.seconds : 0;

      // 时长明显超出这句话该有的长度，说明模型这次跑偏了（会把音色描述也念进去）
      if (sec > limit && attempt < maxTries) {
        state.stats.tooLongRetried += 1;
        log(`音频 ${sec.toFixed(1)}s 超出预期（${expected.toFixed(1)}s×${(limit / expected).toFixed(1)}），重试`);
        continue;
      }

      if (sec > limit) {
        log(`音频 ${sec.toFixed(1)}s 仍然偏长，先用了（预期 ${expected.toFixed(1)}s）`);
      }

      best = out;
      break;
    }

    if (!best) throw new Error("MiMo TTS 重试后仍没有可用音频");

    const { id } = rememberAudio(best, `audio/${fmt}`, fmt);
    return { id, ext: fmt, bytes: best.length };
  }

  /**
   * 合成互斥：一次只发一个请求。
   *
   * 直播主链路本来就是串行的，但 /api/ai/say 这类手动接口可能被连点。
   * 并发打过去实测直接 429，串一下最省事。
   */
  let synthChain = Promise.resolve();

  /**
   * 合成链的代数。
   *
   * 排队中的请求在轮到它之前，可能已经被 stop()（关 TTS / 停用插件）作废。
   * 只 abort 在途请求不够：链上前一条的 rejection 续体会照常启动下一条，
   * 台词和凭据继续发往旧端点，返回的音频在新引擎里还成了 404。
   * 所以入队时记下代数，轮到它时对不上就直接放弃。
   */
  let synthGeneration = 0;

  function synthesize(text) {
    const ticket = synthGeneration;
    const slot = () => (ticket === synthGeneration ? doSynthesize(text) : null);
    const run = synthChain.then(slot, slot);
    synthChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function doSynthesize(text) {
    if (!ttsReady) return null;
    const clean = String(text || "").trim();
    if (!clean) return null;

    if (String(cfg.tts.protocol || "openai").toLowerCase() === "mimo") {
      return synthesizeMimo(clean);
    }

    const url = joinUrl(cfg.tts.baseUrl, cfg.tts.path);
    const body = {
      model: String(cfg.tts.model),
      input: clean,
      voice: String(cfg.tts.voice || "alloy"),
      response_format: String(cfg.tts.format || "mp3"),
      speed: clamp(cfg.tts.speed, 0.25, 4, 1),
      ...(cfg.tts.extraBody && typeof cfg.tts.extraBody === "object" ? cfg.tts.extraBody : {}),
    };

    const handle = await postJson(url, body, authHeaders(cfg.tts.apiKey), cfg.tts.timeoutMs);
    try {
      const res = handle.res;
      if (!res.ok) {
        const detail = await readBody(handle, "TTS", (r) => r.text()).catch(() => "");
        throw new Error(`HTTP ${res.status} ${String(detail).slice(0, 160)}`);
      }

      const type = String(res.headers.get("content-type") || "");
      if (type.includes("json")) {
        const data = await readBody(handle, "TTS", (r) => r.json()).catch(() => null);
        const found = await audioFromJson(data, cfg.tts.timeoutMs);
        if (!found) throw new Error("TTS 返回了 JSON，但里面没有 url 或 base64 音频");
        const { id, ext } = rememberAudio(found.buffer, found.mime, found.ext);
        return { id, ext, bytes: found.buffer.length };
      }

      const buf = Buffer.from(await readBody(handle, "TTS", (r) => r.arrayBuffer()));
      if (!buf.length) throw new Error("TTS 返回了空音频");
      const ext = extFromMime(type || `audio/${cfg.tts.format || "mpeg"}`);
      const { id } = rememberAudio(buf, type || "audio/mpeg", ext);
      return { id, ext, bytes: buf.length };
    } finally {
      handle.finish();
    }
  }

  /* ---------------- 一条龙 ---------------- */

  function shouldHandle(kind) {
    if (!cfg.enabled || !llmReady) return false;
    return cfg.reply.kinds[kind] === true;
  }

  /**
   * 生成并交付一次回应。
   * @param {string} kind  danmaku / gift / guard / superChat / enter
   * @param {object} e     事件本体
   * @param {(payload:object)=>void} emit  往页面推（会经过气泡闸门）
   * @param {object} [fallback]  生成失败时用的模板气泡 { text, name, ms }
   * @param {(payload:object)=>void} [rawEmit] 绕过闸门直推；回退气泡用
   */
  function handle(kind, e, emit, fallback, rawEmit) {
    if (!shouldHandle(kind)) return Promise.resolve(null);

    // 事件先记进上下文，顺序和直播间里看到的一致
    note(kind, e);

    const fallbackEmit = typeof rawEmit === "function" ? rawEmit : emit;

    return new Promise((resolve) => {
      // 队列满了要丢一条：先丢普通弹幕，礼物/上舰/SC 尽量留着
      if (jobs.length >= queueMax) {
        const at = pickDroppable();

        // 全是礼物/上舰/SC 时，不能再拿付费事件给普通弹幕让位。
        // 这条新弹幕自己就是低优先级，丢掉它，模板气泡照常出一次。
        if (at < 0 && kind === "danmaku") {
          state.stats.dropped += 1;
          log("队列里全是付费事件，丢掉新来的普通弹幕");
          if (fallback && fallbackEmit) fallbackEmit(fallback);
          resolve(null);
          return;
        }

        const [dropped] = jobs.splice(at >= 0 ? at : 0, 1);
        if (dropped) {
          state.stats.dropped += 1;
          log("排队太多，丢掉最早那条", dropped.kind);
          if (dropped.resolve) dropped.resolve(null);
          if (dropped.fallback && dropped.fallbackEmit) dropped.fallbackEmit(dropped.fallback);
        }
      }

      jobs.push({ kind, e, emit, fallback, fallbackEmit, resolve });
      void pump();
    });
  }

  /** 丢谁：优先最早的普通弹幕；没有低优先级任务时返回 -1 */
  function pickDroppable() {
    for (let i = 0; i < jobs.length; i += 1) {
      if (jobs[i].kind === "danmaku") return i;
    }
    return -1;
  }

  /**
   * 一次只处理一条。
   *
   * 直播里事件是并发来的，全放出去会同时打十几个 TTS 请求 ——
   * 实测直接被服务端 429 限流。串起来之后，多余的进队列等着。
   */
  async function pump() {
    if (pumping) return;
    pumping = true;
    const myGeneration = generation;

    try {
      while (jobs.length && myGeneration === generation) {
        const job = jobs.shift();
        let out = null;
        try {
          out = await runJob(job.kind, job.e, job.emit, job.fallback, job.fallbackEmit, myGeneration);
        } catch (err) {
          log("处理出错", err && err.message ? err.message : String(err));
        }
        if (job.resolve) job.resolve(out);
      }
    } finally {
      // stop() 之后可能已经起了新的 pump，别把它的运行标志提前清掉
      if (myGeneration === generation) pumping = false;
    }
  }

  /** 等 minGap；stop() 之后立刻返回 false，不再把整段等待走完 */
  async function waitGap(ms, active) {
    const step = 100;
    let left = ms;
    while (left > 0) {
      if (!active()) return false;
      const chunk = Math.min(step, left);
      await sleep(chunk);
      left -= chunk;
    }
    return active();
  }

  async function runJob(kind, e, emit, fallback, fallbackEmit, myGeneration) {
    const active = () => myGeneration === generation;

    const gap = Math.max(0, Number(cfg.reply.minGapMs) || 0);
    const wait = Math.max(0, state.lastReplyAt + gap - Date.now());
    if (wait > 0 && !(await waitGap(wait, active))) return null;
    if (!active()) return null;
    state.lastReplyAt = Date.now();

    let line = "";
    try {
      line = await generateLine(kind, e);
      if (!active()) return null;
      if (!line) throw new Error("模型返回了空台词");
      state.stats.generated += 1;
      state.stats.lastText = line;
      state.stats.lastAt = Date.now();
    } catch (err) {
      if (!active()) return null;
      state.stats.generateFailed += 1;
      state.stats.lastError = err && err.message ? err.message : String(err);
      log("台词生成失败", state.stats.lastError);
      // 走裸广播：这个 fallback 还带着 AI kind，过闸门会再被扣住
      if (fallback && fallbackEmit) fallbackEmit(fallback);
      return null;
    }

    if (!active()) return null;

    // 昵称显不显示由互动引擎按 danmaku.showName 处理过 —— 被按住的那条
    // 模板气泡里已经是处理后的结果（关掉时是空串）。AI 接管时沿用这份，
    // 免得用户关了「显示昵称」又被写回观众名。
    const fallbackName = fallback && typeof fallback === "object" ? fallback.name : undefined;
    const displayName = typeof fallbackName === "string" ? fallbackName : String((e && e.user) || "");

    const payload = {
      type: "say",
      text: line,
      name: displayName,
      ms: Math.max(1600, Math.min(20000, 900 + line.length * 130)),
      at: Date.now(),
      ai: true,
    };
    if (emit) emit(payload);

    let voice = null;
    try {
      const found = await synthesize(line);
      if (!active()) return null;
      if (found) {
        voice = found;
        state.stats.spoken += 1;
        if (emit) {
          emit({
            type: "voice",
            id: found.id,
            ext: found.ext,
            url: `/tts/${found.id}.${found.ext}`,
            text: line,
            at: Date.now(),
          });
        }
      }
    } catch (err) {
      if (!active()) return null;
      state.stats.speakFailed += 1;
      state.stats.lastError = err && err.message ? err.message : String(err);
      log("语音合成失败", state.stats.lastError);
    }

    return { text: line, voice };
  }

  function getAudio(id) {
    const key = String(id || "").replace(/\.[a-z0-9]+$/i, "");
    return audio.get(key) || null;
  }

  /**
   * 包一层 emit，解决「模板气泡和 AI 台词重复」。
   *
   * 互动引擎在事件通过的瞬间会先发一条模板 say。如果要交给 AI 接话，
   * 这条模板就得先按住；生成失败时再放出来兜底。
   *
   * 用法：
   *   const gate = ai.wrapEmit((p) => hub.broadcast(p));
   *   createInteraction({ emit: gate.emit });
   *   ai.handle(kind, event, gate.emit, gate.takePending());
   */
  function wrapEmit(emit) {
    const push = typeof emit === "function" ? emit : () => {};
    let pending = null;

    return {
      emit(payload) {
        if (payload && payload.type === "say" && shouldHandle(payload.kind)) {
          pending = payload;
          return;
        }
        push(payload);
      },
      /** 绕过闸门直推：失败回退、队列丢弃时用，避免又被扣回 pending */
      rawEmit(payload) {
        if (payload) push(payload);
      },
      /** 取出被按住的模板气泡（可能为 null） */
      takePending() {
        const p = pending;
        pending = null;
        return p;
      },
      /** 是否有东西正被按着 */
      get holding() {
        return pending !== null;
      },
    };
  }

  return {
    get enabled() {
      return cfg.enabled && llmReady;
    },
    get ttsEnabled() {
      return ttsReady;
    },
    config: cfg,
    willHandle: shouldHandle,
    wrapEmit,
    /**
     * 预热：启动时先把参考音频读好、base64 转好。
     * 首次合成要读 27MB 文件再编码，会多出 1-2 秒；提前做掉，第一条弹幕就不卡。
     */
    warmup() {
      if (!ttsReady) return false;
      if (String(cfg.tts.protocol || "").toLowerCase() !== "mimo") return false;
      loadVoiceRef();
      return true;
    },
    note,
    generateLine,
    synthesize,
    handle,
    getAudio,
    recentContext,
    stats() {
      return {
        enabled: cfg.enabled && llmReady,
        llmReady,
        ttsReady,
        llmModel: cfg.llm.model,
        ttsModel: cfg.tts.enabled ? cfg.tts.model : "",
        ttsProtocol: cfg.tts.protocol,
        voiceRef: Boolean(cfg.tts.voiceAudioPath),
        voiceRefBytes: voiceRefInfo.bytes,
        voiceRefSeconds: voiceRefInfo.seconds,
        voiceRefTrimmed: voiceRefInfo.trimmed,
        voiceRefFile: voiceRefInfo.file,
        cachedAudio: audio.size,
        contextLines: state.context.length,
        ...state.stats,
      };
    },
    stop() {
      // 代数一变，已经被 pump 取走的任务就知道自己作废了；
      // 再把在途请求掐掉，别让旧响应回来继续广播或合成语音。
      generation += 1;
      // 合成链上还没轮到的请求一起作废，别让它们继续往旧端点发
      synthGeneration += 1;
      synthChain = Promise.resolve();
      for (const controller of inflight) {
        try {
          controller.abort();
        } catch {
          /* 忽略 */
        }
      }
      inflight.clear();

      // 把排队的都放掉，别让调用方永远挂在那儿
      while (jobs.length) {
        const job = jobs.shift();
        if (job && job.resolve) job.resolve(null);
      }
      pumping = false;
      audio.clear();
    },
  };
}

module.exports = {
  createAiEngine,
  DEFAULTS,
  DEFAULT_PERSONA,
  cleanLine,
  describeEvent,
  joinUrl,
  readWav,
  sliceWav,
  compactSilence,
  estimateSpeechSeconds,
  mimeOfExt,
};
