/**
 * 昔涟 · 直播姬浏览器源 —— 本地服务
 *
 * 只监听 127.0.0.1，不对外开端口。职责有三件：
 *   1. 把 web/ 和 assets/ 当静态站点发出去（直播姬的浏览器源从这里加载）
 *   2. 用 SSE 往页面推「说话 / 动作 / 表情」指令
 *   3. 提供 HTTP 接口，让别的程序（桌面桌宠、OBS 脚本、你自己写的按钮）能推指令
 *
 * 不依赖任何 npm 包。
 */
"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const ROOT = path.resolve(__dirname, "..");
const WEB_DIR = path.join(ROOT, "web");
const ASSET_DIR = path.join(ROOT, "assets");
// 日志写到系统临时目录：插件目录可能只读，不该往那儿写运行期文件
const ACCESS_LOG = path.join(require("node:os").tmpdir(), "cyrene-live-pet-access.log");

/**
 * 允许的回环主机名，精确匹配。
 * 不用前缀 / 后缀判断 —— `127.0.0.1.evil.com`、`evil-127.0.0.1` 这类花招都靠这个挡住。
 */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "0:0:0:0:0:0:0:1"]);

/** 状态变更接口的运行令牌头。不进 URL、不写日志 */
const TOKEN_HEADER = "x-cyrene-pet-token";

/** 参考音频白名单与体积上限 */
const AUDIO_EXTS = new Set([".wav", ".mp3", ".flac", ".ogg"]);
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;

function normalizeHostName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
}

/**
 * 解析 Host 头。只接受 `host` / `host:port` / `[v6]:port`。
 * 解析不出来就返回 null，绝不拿原始字符串去猜。
 */
function parseHostHeader(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end < 0) return null;
    const host = normalizeHostName(text.slice(0, end + 1));
    const rest = text.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    return { host, port: rest ? Number(rest.slice(1)) : null };
  }
  const m = /^([^:]+)(?::(\d{1,5}))?$/.exec(text);
  if (!m) return null;
  return { host: normalizeHostName(m[1]), port: m[2] ? Number(m[2]) : null };
}

/** JSON 写接口的 Content-Type 校验：允许带 charset，其余一律不认 */
function isJsonContentType(req) {
  const raw = String(req.headers["content-type"] || "");
  return raw.split(";")[0].trim().toLowerCase() === "application/json";
}

/** target 是否落在 root 里面（root 自身也算） */
function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 授权目录也要挡一下：盘根 / 根目录等于全盘授权，直接忽略。
 * 只保留真实存在的目录。
 */
function normalizeAudioRoots(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    const raw = String(item || "").trim();
    if (!raw) continue;
    const abs = path.resolve(ROOT, raw);
    if (abs === path.parse(abs).root) continue;
    try {
      if (!fs.statSync(abs).isDirectory()) continue;
    } catch {
      continue;
    }
    out.push(abs);
  }
  return out;
}

/**
 * 参考音频校验。
 *
 * 用 realpath 而不是字面路径：指向外部的符号链接会在这里现出原形。
 * 顺序是「穿越 → 真实路径 → 授权目录 → 扩展名 → 普通文件 → 体积」，
 * 每一关失败都给得出具体原因，不让用户对着「保存失败」猜。
 */
function inspectVoiceAudioPath(rawPath, roots) {
  const raw = String(rawPath == null ? "" : rawPath).trim();
  if (!raw) return { ok: true, value: "" };
  if (raw.includes("\0")) return { ok: false, message: "参考音频路径里有非法字符" };
  if (/(^|[\\/])\.\.([\\/]|$)/.test(raw)) return { ok: false, message: "参考音频路径不能包含 .." };

  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(ROOT, raw);
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch {
    return { ok: false, message: "找不到这个参考音频文件" };
  }

  let allowed = false;
  for (const root of roots) {
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    if (isInside(realRoot, real)) {
      allowed = true;
      break;
    }
  }
  if (!allowed) {
    return { ok: false, message: "参考音频只能放在插件 assets 目录或你指定的授权目录里" };
  }

  const ext = path.extname(real).toLowerCase();
  if (!AUDIO_EXTS.has(ext)) {
    return { ok: false, message: "参考音频只支持 wav / mp3 / flac / ogg" };
  }

  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    return { ok: false, message: "读不到这个参考音频文件" };
  }
  if (!stat.isFile()) return { ok: false, message: "参考音频必须是普通文件" };
  if (stat.size > MAX_AUDIO_BYTES) {
    return { ok: false, message: `参考音频不能超过 ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)} MB` };
  }
  return { ok: true, value: raw };
}

/**
 * 访问日志：排查「直播姬到底有没有来要过页面」时靠它。
 * 用追加流，不用同步写，避免拖慢静态资源。
 */
let accessStream = null;
function logAccess(line) {
  try {
    if (!accessStream) {
      accessStream = fs.createWriteStream(ACCESS_LOG, { flags: "a" });
      accessStream.on("error", () => {
        accessStream = null;
      });
    }
    accessStream.write(`[${new Date().toISOString()}] ${line}\n`);
  } catch {
    /* 日志失败不影响服务 */
  }
}

/**
 * 兜住 handler 里任何没预料到的异常。
 *
 * http.createServer 的回调是 async 的，里面一旦抛错就变成 unhandled rejection，
 * Node 默认按未捕获异常处理，直接终止进程。插件与 Cyrene 同进程，
 * 等于一条畸形请求就能把宿主带走，所以这里必须自己接住。
 */
function guard(handler) {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      // 日志里不留换行，免得畸形 URL 把日志行拆开
      logAccess(`error ${req.method} ${String(req.url || "").replace(/[\r\n]/g, "")} ${msg}`);
      try {
        if (res.headersSent) {
          res.end();
        } else {
          res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("500 internal error");
        }
      } catch {
        /* 连接已经断了，忽略 */
      }
    }
  };
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".moc3": "application/octet-stream",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".opus": "audio/ogg",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
};

/**
 * 把 URL 路径安全地拼到某个根目录下，挡住 ../ 穿越。
 * 非法百分号转义（GET /%）会让 decodeURIComponent 抛 URIError，
 * 这里当成「路径不合法」返回 null，交给调用方回 403，不要让异常冒到 handler 外面。
 */
function safeJoin(baseDir, relPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(relPath || "/");
  } catch {
    return null;
  }
  const target = path.normalize(path.join(baseDir, decoded));
  const base = path.normalize(baseDir + path.sep);
  if (target !== path.normalize(baseDir) && !target.startsWith(base)) return null;
  return target;
}

function readBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        req.destroy();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

/** SSE 广播中心 */
function createHub() {
  const clients = new Set();

  function write(res, payload) {
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  return {
    get size() {
      return clients.size;
    },
    add(res) {
      clients.add(res);
    },
    remove(res) {
      clients.delete(res);
    },
    clientsSnapshot() {
      return Array.from(clients);
    },
    broadcast(payload) {
      for (const res of clients) {
        if (!write(res, payload)) clients.delete(res);
      }
    },
    /** 只发给某些标签页（按 clientId），用于回执 */
    toClient(clientId, payload) {
      for (const res of clients) {
        if (res.__clientId === clientId) write(res, payload);
      }
    },
  };
}

function createServer(options = {}) {
  const config = {
    // 0 表示让系统分配（回归测试用），其余按老规矩兜到 8848
    port: options.port === 0 ? 0 : Number(options.port) || 8848,
    host: "127.0.0.1",
  };
  const hub = createHub();

  /**
   * 每次运行现生成的令牌，只活在这个进程里。
   * 重启后旧令牌自然失效，不落盘、不进日志。
   */
  const runToken = crypto.randomBytes(32).toString("base64url");
  /** 参考音频的授权目录：插件 assets + 调用方显式补充的目录 */
  const audioRoots = [ASSET_DIR, ...normalizeAudioRoots(options.audioRoots)];

  function tokenMatches(given) {
    if (typeof given !== "string" || !given) return false;
    // 先各自摘要再比，长度不同也不会从耗时上漏信息
    const a = crypto.createHash("sha256").update(given).digest();
    const b = crypto.createHash("sha256").update(runToken).digest();
    return crypto.timingSafeEqual(a, b);
  }

  /**
   * 设置界面的读写钩子。
   * 由 start.cjs（独立跑，写文件）或 index.cjs（插件里，写 storage）注入。
   * getSnapshot() -> 完整配置（自己负责脱敏 key）
   * applyConfig(patch) -> { ok, needRestart, message }
   */
  const settingsApi = {
    getSnapshot: typeof options.getSettings === "function" ? options.getSettings : null,
    apply: typeof options.applySettings === "function" ? options.applySettings : null,
    restart: typeof options.restartService === "function" ? options.restartService : null,
  };

  /**
   * 对外暴露的门面。
   * 先建好再往上面挂成员，是为了让 /api/health 能读到
   * start.cjs 稍后注入的 interaction（互动引擎）。
   */
  const api = { interaction: null, ai: null };
  const state = {
    startedAt: Date.now(),
    /** 最近说过的话，方便排查 */
    lastSaidAt: 0,
    lastSaidText: "",
    lastMotionAt: 0,
    lastMotion: "",
    /** 弹幕桥注入的状态摘要 */
    danmaku: null,
  };

  /** 网页端需要的运行时配置（和 config.json 分开，避免泄漏不该给页面的东西） */
  const runtime = {
    personRatio: Number(options.personRatio) || 0.98,
    modelZoom: Number(options.modelZoom) || 1,
    scale: Number(options.scale) || 1,
    bubbleMs: Number(options.bubbleMs) || 6000,
  };

  function json(res, code, data) {
    const body = Buffer.from(JSON.stringify(data), "utf8");
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": body.length,
      "Cache-Control": "no-store",
    });
    res.end(body);
  }

  function serveFile(req, res, filePath) {
    fs.stat(filePath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 not found");
        return;
      }
      const ext = path.extname(filePath).toLowerCase();
      const type = MIME[ext] || "application/octet-stream";
      const headers = {
        "Content-Type": type,
        "Content-Length": stat.size,
        // 模型和 vendor 允许缓存，页面本身不缓存，改完刷新就生效
        "Cache-Control": /\.(moc3|png|js)$/i.test(ext) ? "public, max-age=3600" : "no-store",
        // 直播姬的浏览器源是 file:// 之外的同源加载，加个宽松 CORS 省事
        "Access-Control-Allow-Origin": "*",
      };
      res.writeHead(200, headers);
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      stream.on("error", () => {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
      });
      stream.pipe(res);
    });
  }

  const server = http.createServer(guard(async (req, res) => {
    /* ---------------- 统一安全守卫 ----------------
     * 顺序有讲究：先验 Host，再用固定基址解析 URL。
     * 拿请求自己的 Host 当 URL 基址，等于把解析权交给对方。
     */

    const hostInfo = parseHostHeader(req.headers.host);
    if (!hostInfo) {
      return json(res, 403, { ok: false, message: "Host 头缺失或不合法" });
    }
    if (!LOOPBACK_HOSTS.has(hostInfo.host)) {
      return json(res, 403, { ok: false, message: "只接受本机回环地址访问" });
    }

    const rawUrl = String(req.url || "/");
    // 绝对形式的请求行（GET http://evil/ HTTP/1.1）一律不认
    if (!rawUrl.startsWith("/")) {
      return json(res, 400, { ok: false, message: "请求路径不合法" });
    }
    const url = new URL(rawUrl, "http://127.0.0.1");
    const pathname = url.pathname;

    /* Origin：带了就必须和「本请求的主机名 + 实际监听端口」严格一致 */
    if (req.headers.origin !== undefined) {
      const originText = String(req.headers.origin).trim();
      let parsed = null;
      try {
        parsed = originText && originText !== "null" ? new URL(originText) : null;
      } catch {
        parsed = null;
      }
      const addr = server.address();
      const actualPort = addr && typeof addr === "object" ? addr.port : config.port;
      const originHost = parsed ? normalizeHostName(parsed.hostname) : "";
      const originPort = parsed && parsed.port ? Number(parsed.port) : 80;
      if (
        !parsed ||
        parsed.protocol !== "http:" ||
        !LOOPBACK_HOSTS.has(originHost) ||
        originHost !== hostInfo.host ||
        originPort !== actualPort
      ) {
        return json(res, 403, { ok: false, message: "Origin 与服务来源不一致" });
      }
    }

    /* 状态变更接口：JSON Content-Type + 运行令牌，两个都要 */
    const isWrite = req.method !== "GET" && req.method !== "HEAD";
    if (isWrite) {
      if (!isJsonContentType(req)) {
        return json(res, 415, { ok: false, message: "写接口只接受 application/json" });
      }
      if (!tokenMatches(req.headers[TOKEN_HEADER])) {
        logAccess(`token 校验失败 ${req.method} ${pathname}`);
        return json(res, 403, { ok: false, message: "缺少或错误的运行令牌" });
      }
    }

    const ua = String(req.headers["user-agent"] || "");
    logAccess(
      `${req.method} ${pathname} ua="${ua.slice(0, 60)}" ref="${String(req.headers.referer || "").slice(0, 80)}"`,
    );

    /* ---------------- API ---------------- */

    if (pathname === "/api/health") {
      return json(res, 200, {
        ok: true,
        version: options.version || "1.0.0",
        uptimeSec: Math.round((Date.now() - state.startedAt) / 1000),
        clients: hub.size,
        runtime,
        lastSaidText: state.lastSaidText,
        lastMotion: state.lastMotion,
        danmaku: state.danmaku,
        interaction: api.interaction && typeof api.interaction.stats === "function" ? api.interaction.stats() : null,
        ai: api.ai && typeof api.ai.stats === "function" ? api.ai.stats() : null,
      });
    }

    // 只看互动统计，方便排查「为什么她没反应」
    if (pathname === "/api/stats") {
      return json(res, 200, {
        ok: true,
        danmaku: state.danmaku,
        interaction: api.interaction && typeof api.interaction.stats === "function" ? api.interaction.stats() : null,
      });
    }

    // 页面挂上来收指令
    if (pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(": connected\n\n");
      res.__clientId = String(url.searchParams.get("client") || "");
      hub.add(res);

      // 立刻把运行时配置推过去，页面不用再多打一次请求
      hub.toClient(res.__clientId, { type: "config", ...runtime });

      const ping = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          /* 忽略 */
        }
      }, 15000);

      const cleanup = () => {
        clearInterval(ping);
        hub.remove(res);
      };
      req.on("close", cleanup);
      req.on("error", cleanup);
      return;
    }

    if (pathname === "/api/say" && req.method === "POST") {
      const body = await readBody(req);
      if (!body || typeof body.text !== "string" || !body.text.trim()) {
        return json(res, 400, { ok: false, message: "text 不能为空" });
      }
      const text = body.text.trim().slice(0, 200);
      const payload = {
        type: "say",
        text,
        name: typeof body.name === "string" ? body.name.slice(0, 24) : "",
        ms: Number(body.ms) > 0 ? Math.min(30000, Number(body.ms)) : runtime.bubbleMs,
        at: Date.now(),
      };
      state.lastSaidAt = payload.at;
      state.lastSaidText = payload.name ? `${payload.name}：${text}` : text;
      hub.broadcast(payload);
      return json(res, 200, { ok: true, delivered: hub.size, payload });
    }

    if (pathname === "/api/play" && req.method === "POST") {
      const body = await readBody(req);
      const name = body && typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return json(res, 400, { ok: false, message: "name 不能为空" });
      const payload = { type: "play", name, at: Date.now() };
      state.lastMotionAt = payload.at;
      state.lastMotion = name;
      hub.broadcast(payload);
      return json(res, 200, { ok: true, delivered: hub.size, payload });
    }

    if (pathname === "/api/expression" && req.method === "POST") {
      const body = await readBody(req);
      const name = body && typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return json(res, 400, { ok: false, message: "name 不能为空" });
      hub.broadcast({ type: "expression", name, at: Date.now() });
      return json(res, 200, { ok: true, delivered: hub.size });
    }

    if (pathname === "/api/config" && req.method === "POST") {
      const body = await readBody(req);
      if (!body) return json(res, 400, { ok: false, message: "body 必须是 JSON" });
      for (const key of ["personRatio", "modelZoom", "scale", "bubbleMs"]) {
        if (Number.isFinite(Number(body[key]))) runtime[key] = Number(body[key]);
      }
      hub.broadcast({ type: "config", ...runtime });
      return json(res, 200, { ok: true, runtime });
    }

    if (pathname === "/api/reload" && req.method === "POST") {
      hub.broadcast({ type: "reload", at: Date.now() });
      return json(res, 200, { ok: true, delivered: hub.size });
    }

    if (pathname === "/api/danmaku-status") {
      return json(res, 200, { ok: true, danmaku: state.danmaku });
    }

    /* ---------------- AI / 语音 ---------------- */

    if (pathname === "/api/ai/status") {
      return json(res, 200, {
        ok: true,
        ai: api.ai && typeof api.ai.stats === "function" ? api.ai.stats() : null,
      });
    }

    /**
     * 手动让她说一句：{ text, name?, voice? }
     * voice 默认跟随配置（tts.enabled）。合成成功会额外广播一条 voice 事件。
     */
    if (pathname === "/api/ai/say" && req.method === "POST") {
      const body = await readBody(req);
      const text = body && typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return json(res, 400, { ok: false, message: "text 不能为空" });

      const name = typeof body.name === "string" ? body.name.slice(0, 24) : "";
      const payload = {
        type: "say",
        text: text.slice(0, 200),
        name,
        ms: Number(body.ms) > 0 ? Math.min(30000, Number(body.ms)) : runtime.bubbleMs,
        at: Date.now(),
        ai: true,
      };
      state.lastSaidAt = payload.at;
      state.lastSaidText = name ? `${name}：${payload.text}` : payload.text;
      hub.broadcast(payload);

      let voice = null;
      const wantVoice = body.voice !== false && api.ai && api.ai.ttsEnabled;
      if (wantVoice) {
        try {
          const found = await api.ai.synthesize(payload.text);
          if (found) {
            voice = { url: `/tts/${found.id}.${found.ext}`, bytes: found.bytes };
            hub.broadcast({
              type: "voice",
              id: found.id,
              ext: found.ext,
              url: voice.url,
              text: payload.text,
              at: Date.now(),
            });
          }
        } catch (e) {
          voice = { error: e && e.message ? e.message : String(e) };
        }
      }

      return json(res, 200, { ok: true, delivered: hub.size, payload, voice });
    }

    /* 合成好的音频，按 id 取；内存里只留最近几十条 */
    if (pathname.startsWith("/tts/") && (req.method === "GET" || req.method === "HEAD")) {
      const id = pathname.slice("/tts/".length);
      const found = api.ai && typeof api.ai.getAudio === "function" ? api.ai.getAudio(id) : null;
      if (!found || !found.buffer || !found.buffer.length) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("404 audio not found");
        return;
      }
      res.writeHead(200, {
        "Content-Type": found.mime || "audio/mpeg",
        "Content-Length": found.buffer.length,
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
      });
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      res.end(found.buffer);
      return;
    }

    /* ---------------- 设置界面 ---------------- */

    if (pathname === "/settings" || pathname === "/settings.html") {
      return serveFile(req, res, path.join(WEB_DIR, "settings.html"));
    }

    /**
     * 设置页取本次运行的令牌。
     *
     * 只给同源页面用：Host / Origin 已经在上面的守卫里过了，
     * 这里再拦一道 Sec-Fetch-Site，挡住别的站点从浏览器里发起读取。
     * 令牌不进 URL、不落盘，重启即换新。
     */
    if (pathname === "/api/settings/token" && req.method === "GET") {
      const site = String(req.headers["sec-fetch-site"] || "").toLowerCase();
      if (site && site !== "same-origin" && site !== "none") {
        return json(res, 403, { ok: false, message: "这个接口只给设置页自己用" });
      }
      return json(res, 200, { ok: true, token: runToken });
    }

    if (pathname === "/api/settings" && req.method === "GET") {
      if (!settingsApi.getSnapshot) {
        return json(res, 501, { ok: false, message: "当前环境没有接入设置读写" });
      }
      try {
        const data = await settingsApi.getSnapshot();
        return json(res, 200, { ok: true, ...data });
      } catch (e) {
        return json(res, 500, { ok: false, message: e && e.message ? e.message : String(e) });
      }
    }

    if (pathname === "/api/settings" && req.method === "POST") {
      if (!settingsApi.apply) {
        return json(res, 501, { ok: false, message: "当前环境没有接入设置读写" });
      }
      const body = await readBody(req, 1024 * 1024);
      if (!body || typeof body !== "object") {
        return json(res, 400, { ok: false, message: "body 必须是 JSON 对象" });
      }

      /* 参考音频：先取出已保存的授权目录，再加上这次补丁里带的，然后按真实路径校验 */
      const ttsPatch = body.ai && body.ai.tts ? body.ai.tts : null;
      if (ttsPatch && Object.prototype.hasOwnProperty.call(ttsPatch, "voiceAudioPath")) {
        let roots = audioRoots.slice();
        if (settingsApi.getSnapshot) {
          try {
            const snap = await settingsApi.getSnapshot();
            const savedRoots =
              snap && snap.config && snap.config.ai && snap.config.ai.tts
                ? snap.config.ai.tts.voiceAudioRoots
                : null;
            roots = roots.concat(normalizeAudioRoots(savedRoots));
          } catch {
            /* 读不到已保存配置就只用默认授权目录 */
          }
        }
        roots = roots.concat(normalizeAudioRoots(ttsPatch.voiceAudioRoots));
        const audioCheck = inspectVoiceAudioPath(ttsPatch.voiceAudioPath, roots);
        if (!audioCheck.ok) {
          return json(res, 400, { ok: false, message: audioCheck.message });
        }
      }

      try {
        const out = await settingsApi.apply(body);
        return json(res, 200, { ok: true, ...(out || {}) });
      } catch (e) {
        return json(res, 400, { ok: false, message: e && e.message ? e.message : String(e) });
      }
    }

    if (pathname === "/api/settings/test-voice" && req.method === "POST") {
      const body = await readBody(req);
      const text = body && typeof body.text === "string" ? body.text.trim() : "";
      if (!text) return json(res, 400, { ok: false, message: "text 不能为空" });
      if (!api.ai) return json(res, 503, { ok: false, message: "AI 还没启动" });

      const t0 = Date.now();
      try {
        const found = await api.ai.synthesize(text);
        if (!found) return json(res, 200, { ok: false, message: "没有合成出音频（TTS 可能没开）" });
        return json(res, 200, {
          ok: true,
          url: `/tts/${found.id}.${found.ext}`,
          bytes: found.bytes,
          ms: Date.now() - t0,
        });
      } catch (e) {
        return json(res, 200, {
          ok: false,
          ms: Date.now() - t0,
          message: e && e.message ? e.message : String(e),
        });
      }
    }

    /* ---------------- 静态文件 ---------------- */

    let target = null;
    if (pathname === "/" || pathname === "/index.html") {
      target = path.join(WEB_DIR, "index.html");
    } else if (pathname.startsWith("/assets/")) {
      target = safeJoin(ASSET_DIR, pathname.slice("/assets/".length));
    } else {
      target = safeJoin(WEB_DIR, pathname.replace(/^\/+/, ""));
    }

    if (!target) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("403 forbidden");
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("405 method not allowed");
      return;
    }

    serveFile(req, res, target);
  }));

  return Object.assign(api, {
    server,
    hub,
    runtime,
    state,
    config,
    /** 把当前 runtime 推给所有页面（改大小、改人物占比之后调） */
    broadcastConfig() {
      hub.broadcast({ type: "config", ...runtime });
      return hub.size;
    },
    listen() {
      return new Promise((resolve, reject) => {
        // 自己挂 listening，而不是用 server.listen(port, host, cb) 的回调：
        // 那个回调是挂在 server 上的 once("listening")，端口被占时不会触发也不会摘掉，
        // listenWithFallback 连试十几个端口就会在这个 server 上堆一摞死回调
        // （Node 会报 MaxListenersExceededWarning）。失败时自己摘干净。
        const onListening = () => {
          server.removeListener("error", onError);
          const addr = server.address();
          // port 传 0 时由系统分配，这里把真实端口写回去，调用方拼 base 才拼得对
          if (addr && typeof addr === "object") config.port = addr.port;
          resolve(config);
        };
        const onError = (err) => {
          server.removeListener("listening", onListening);
          reject(err);
        };

        server.once("error", onError);
        server.once("listening", onListening);
        try {
          server.listen(config.port, config.host);
        } catch (e) {
          // 同步抛出（参数不合法之类）：把刚挂的两个监听摘掉再往外抛
          server.removeListener("error", onError);
          server.removeListener("listening", onListening);
          reject(e);
        }
      });
    },
    close() {
      for (const res of hub.clientsSnapshot()) {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
      }
      return new Promise((resolve) => {
        // server 从没 listen 成功时，Node 会给回调一个 ERR_SERVER_NOT_RUNNING。
        // 那种情况下本来就没有监听资源可回收，按「已关闭」处理是对的：
        // 半成品服务（listen 失败 / 启动取消）走的正是这条路径。
        server.close(() => resolve());
        // SSE 之外还可能有 keep-alive 的普通连接挂着，不主动断开会让 close 迟迟不回
        try {
          if (typeof server.closeAllConnections === "function") server.closeAllConnections();
        } catch {
          /* 忽略 */
        }
      });
    },
  });
}

module.exports = { createServer, MIME };
