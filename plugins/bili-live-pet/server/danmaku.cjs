/**
 * 昔涟 · B 站直播弹幕桥（可选）
 *
 * 走的是网页端公开的弹幕长连接，匿名身份（uid=0），只要直播间号就能连。
 * 不登录、不碰 Cookie、不写任何东西到 B 站账号。
 *
 * 协议要点：
 *   包头 16 字节 —— 4 总长 / 2 头长 / 2 协议版本 / 4 操作码 / 4 序号
 *   协议版本 0、1 是明文 JSON；2 是 zlib；3 是 brotli
 *   操作码 5 = 消息，7 = 认证，2 = 心跳，8 = 认证回执，3 = 人气值
 *
 * 失败只会让这个模块自己停掉，挂件本身照常显示。
 */
"use strict";

const zlib = require("node:zlib");

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
const REFERER = "https://live.bilibili.com/";

const OP_HEARTBEAT = 2;
const OP_HEARTBEAT_REPLY = 3;
const OP_MESSAGE = 5;
const OP_AUTH = 7;
const OP_AUTH_REPLY = 8;

function encodePacket(op, body, ver = 1) {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ""), "utf8");
  const buf = Buffer.alloc(16 + payload.length);
  buf.writeInt32BE(16 + payload.length, 0);
  buf.writeInt16BE(16, 4);
  buf.writeInt16BE(ver, 6);
  buf.writeInt32BE(op, 8);
  buf.writeInt32BE(1, 12);
  payload.copy(buf, 16);
  return buf;
}

/** 拆一帧里可能并排的多条包 */
function splitPackets(buf) {
  const out = [];
  let offset = 0;
  while (offset + 16 <= buf.length) {
    const total = buf.readInt32BE(offset);
    if (total < 16 || offset + total > buf.length) break;
    const headerLen = buf.readInt16BE(offset + 4);
    const ver = buf.readInt16BE(offset + 6);
    const op = buf.readInt32BE(offset + 8);
    const body = buf.subarray(offset + headerLen, offset + total);
    out.push({ op, ver, body });
    offset += total;
  }
  return out;
}

async function fetchJson(url, signal) {
  const res = await fetch(url, {
    headers: {
      "User-Agent": UA,
      Referer: REFERER,
      Accept: "application/json",
    },
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * 开一条弹幕连接。
 *
 * @param {object} opts
 * @param {number} opts.roomId      直播间号（短号或真实号都行）
 * @param {(e:object)=>void} opts.onDanmaku
 * @param {(e:object)=>void} opts.onGift
 * @param {(e:object)=>void} opts.onSuperChat
 * @param {(e:object)=>void} opts.onStatus  状态回报，交给上层显示
 */
function startDanmakuBridge(opts = {}) {
  const roomInput = Number(opts.roomId) || 0;
  const log = typeof opts.log === "function" ? opts.log : () => {};
  let stopped = false;
  let ws = null;
  let hbTimer = null;
  let retryTimer = null;
  let retry = 0;
  let realRoomId = 0;
  /** 停用/换房时把还没回来的 HTTP 请求一起掐掉 */
  const inflight = new AbortController();

  function status(state, detail) {
    if (typeof opts.onStatus === "function") {
      try {
        opts.onStatus({ state, roomId: roomInput, realRoomId, detail: detail || "" });
      } catch {
        /* 忽略 */
      }
    }
  }

  /**
   * 只给回归测试用：不连网络，把真实的拆包与分发函数交出去。
   * 测试因此走的是同一条实现，不是在测试里另抄一份解析逻辑。
   */
  if (opts.__testSink) {
    return { stop() {}, get roomId() { return 0; }, handlePayloadText, splitJsonDocuments, readPackets };
  }

  if (!roomInput) {
    status("idle", "没配房间号，弹幕桥不启动");
    return { stop() {}, get roomId() { return 0; } };
  }

  async function resolveRoom() {
    const init = await fetchJson(
      `https://api.live.bilibili.com/room/v1/Room/room_init?id=${roomInput}`,
      inflight.signal,
    );
    if (init.code !== 0 || !init.data || !init.data.room_id) {
      throw new Error(`房间号解析失败：${init.message || init.code}`);
    }
    return Number(init.data.room_id);
  }

  function parseBody(packet) {
    // 明文
    if (packet.ver === 0 || packet.ver === 1) {
      return [packet.body.toString("utf8")];
    }
    // zlib
    if (packet.ver === 2) {
      const raw = zlib.inflateSync(packet.body).toString("utf8");
      return [raw];
    }
    // brotli
    if (packet.ver === 3) {
      const raw = zlib.brotliDecompressSync(packet.body).toString("utf8");
      return [raw];
    }
    return [];
  }

  /**
   * 解出来的明文可能又是一串首尾相连的 JSON 文档，这里把它们可靠地拆开。
   *
   * 逐字符扫描，跟踪「是否在字符串里」「上一字符是不是转义」「括号深度」，
   * 只有字符串外、深度回到 0 的位置才算一个文档结束。
   * 这样正文或昵称里出现 } { 也不会被误切。
   */
  function splitJsonDocuments(text) {
    const out = [];
    let start = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];

      if (start < 0) {
        // 文档之间的空白与换行跳过
        if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") continue;
        start = i;
        depth = 0;
        inString = false;
        escaped = false;
      }

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "{" || ch === "[") {
        depth += 1;
        continue;
      }
      if (ch === "}" || ch === "]") {
        depth -= 1;
        if (depth <= 0) {
          out.push(text.slice(start, i + 1));
          start = -1;
          depth = 0;
        }
      }
    }

    // 尾部残缺的一段也交出去，让 JSON.parse 去判定它是否合法
    if (start >= 0) {
      const rest = text.slice(start).trim();
      if (rest) out.push(rest);
    }
    return out;
  }

  /**
   * 把 WebSocket 交付的消息数据统一转成 Buffer。
   *
   * Node 24 的 WebSocket 把二进制帧按 binaryType 交付，默认是 Blob；连接初始化
   * 时已经把 binaryType 设成 "arraybuffer"，这里再把 Blob 显式接住（以及
   * ArrayBuffer / TypedArray / DataView / Buffer），以免某条路径掉成 Blob 后
   * 整帧被丢掉。不认识的类型直接抛错，交给上层记日志，不吞掉转换异常假装解析成功。
   */
  async function toFrameBuffer(data) {
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof ArrayBuffer) return Buffer.from(data);
    if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (typeof data === "string") return Buffer.from(data, "utf8");
    if (data && typeof data.arrayBuffer === "function") return Buffer.from(await data.arrayBuffer());
    throw new TypeError(`不支持的弹幕帧数据类型：${Object.prototype.toString.call(data)}`);
  }

  /** 从 WebSocket 收到的原始数据到 splitPackets；转换失败会 reject */
  async function readPackets(data) {
    return splitPackets(await toFrameBuffer(data));
  }

  /** 解出来的明文可能又是一串包，递归拆 */
  function handlePayloadText(text) {
    const trimmed = text.trim();
    if (!trimmed) return;

    // 先当单个完整文档解析。正文里带 }{ 时，整体解析能成功，
    // 就完全不需要切分，也就不会把一条合法消息拆坏。
    try {
      dispatch(JSON.parse(trimmed));
      return;
    } catch {
      /* 整体不是单个合法文档，再按连续文档处理 */
    }

    for (const piece of splitJsonDocuments(trimmed)) {
      let msg;
      try {
        msg = JSON.parse(piece);
      } catch {
        continue;
      }
      dispatch(msg);
    }
  }

  function dispatch(msg) {
    // JSON.parse("null") 之类会给出非对象，取字段会抛错，直接忽略
    if (!msg || typeof msg !== "object") return;
    const cmd = String(msg.cmd || "");

    if (cmd.startsWith("DANMU_MSG")) {
      const info = msg.info || [];
      const text = info[1];
      const user = info[2] && info[2][1];
      const uid = info[2] && info[2][0];
      if (typeof text === "string" && text.trim()) {
        try {
          opts.onDanmaku &&
            opts.onDanmaku({
              text: text.trim(),
              user: String(user || "观众"),
              uid: Number(uid) || 0,
              at: Date.now(),
            });
        } catch (e) {
          log("处理弹幕出错", e && e.message ? e.message : String(e));
        }
      }
      return;
    }

    if (cmd === "SEND_GIFT") {
      const d = msg.data || {};
      try {
        const num = Number(d.num) || 1;
        // 先看币种再看金额。银瓜子礼物是免费的，它的 total_coin 记的是
        // 银瓜子数量（可能上万），当成付费金额会让免费礼物被判成大额，
        // 触发特殊道谢、绕过同一观众的礼物冷却，开了 AI 还会继续排队回话。
        // 只有金瓜子才算钱，缺 total_coin 时退回「单价 × 数量」。
        const coinType = String(d.coin_type || "").toLowerCase();
        const price =
          coinType === "gold"
            ? Number(d.total_coin) || Number(d.price) * num || 0
            : 0;

        opts.onGift &&
          opts.onGift({
            user: String(d.uname || "观众"),
            // handleGift() 的冷却键优先用 uid；只留昵称时，
            // 两个同名观众会被当成同一个人，后一位就谢不到了。
            uid: Number(d.uid) || 0,
            giftName: String(d.giftName || "礼物"),
            num,
            price,
            at: Date.now(),
          });
      } catch (e) {
        log("处理礼物出错", e && e.message ? e.message : String(e));
      }
      return;
    }

    /*
     * 醒目留言：只处理创建通知。
     * B 站还会推 SUPER_CHAT_MESSAGE_DELETE（房管/主播删掉 SC），
     * 它没有 message 字段，按创建处理会冒出一条空正文的道谢并进 AI 队列。
     * SUPER_CHAT_MESSAGE_JPN 是创建通知的日文版，照常处理。
     */
    if (cmd.startsWith("SUPER_CHAT_MESSAGE") && cmd !== "SUPER_CHAT_MESSAGE_DELETE") {
      const d = msg.data || {};
      try {
        opts.onSuperChat &&
          opts.onSuperChat({
            user: String((d.user_info && d.user_info.uname) || "观众"),
            uid: Number((d.user_info && d.user_info.uid) || d.uid) || 0,
            text: String(d.message || "").trim(),
            price: Number(d.price) || 0,
            at: Date.now(),
          });
      } catch (e) {
        log("处理醒目留言出错", e && e.message ? e.message : String(e));
      }
      return;
    }

    /* 进场 / 关注：msg_type 1 = 进场，2 = 关注 */
    if (cmd.startsWith("INTERACT_WORD")) {
      const d = msg.data || (Array.isArray(msg.info) ? msg.info[0] && msg.info[0][0] : null) || {};
      const type = Number(d.msg_type || 0);
      const user = String(d.uname || d.username || (Array.isArray(msg.info) && msg.info[1]) || "观众");
      try {
        if (type === 2) {
          opts.onFollow && opts.onFollow({ user, at: Date.now() });
        } else if (type === 1) {
          opts.onEnter && opts.onEnter({ user, uid: Number(d.uid) || 0, at: Date.now() });
        }
      } catch (e) {
        log("处理进场出错", e && e.message ? e.message : String(e));
      }
      return;
    }

    /* 上舰：guard_level 1 总督 / 2 提督 / 3 舰长 */
    if (cmd.startsWith("GUARD_BUY")) {
      const d = msg.data || {};
      try {
        opts.onGuard &&
          opts.onGuard({
            user: String(d.username || d.uname || "观众"),
            guardLevel: Number(d.guard_level) || 3,
            num: Number(d.num) || 1,
            at: Date.now(),
          });
      } catch (e) {
        log("处理上舰出错", e && e.message ? e.message : String(e));
      }
      return;
    }

    /* 点赞 */
    if (cmd.startsWith("LIKE_INFO_V3_CLICK")) {
      const d = msg.data || {};
      try {
        opts.onLike && opts.onLike({ user: String(d.uname || "观众"), at: Date.now() });
      } catch (e) {
        log("处理点赞出错", e && e.message ? e.message : String(e));
      }
      return;
    }
  }

  async function connect() {
    if (stopped) return;

    status("connecting", retry > 0 ? `第 ${retry} 次重连` : "");

    if (!realRoomId) {
      realRoomId = await resolveRoom();
      // 解析房间号可能要好几百毫秒，这期间可能已经被停用/换房了
      if (stopped) return;
    }

    const info = await fetchJson(
      `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?id=${realRoomId}&type=0`,
      inflight.signal,
    );
    // 请求回来之后、建连接之前再确认一次：否则 stop() 时 ws 还是空的，
    // 关不掉任何东西，但续体会照样把 WebSocket 建起来。
    if (stopped) return;
    if (info.code !== 0 || !info.data) {
      throw new Error(`拿弹幕服务器失败：${info.message || info.code}`);
    }
    const token = info.data.token;
    const hosts = Array.isArray(info.data.host_list) ? info.data.host_list : [];
    if (!hosts.length) throw new Error("没有可用的弹幕服务器");

    const host = hosts[0];
    const wsUrl = `wss://${host.host}:${host.wss_port}/sub`;
    log("连接弹幕服务器", wsUrl, "房间", realRoomId);

    if (stopped) return;

    const socket = new WebSocket(wsUrl);
    ws = socket;
    socket.binaryType = "arraybuffer";

    await new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        socket.removeEventListener("close", onClose);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const timer = setTimeout(() => {
        if (settled) return;
        // 只 reject 不关 socket 的话，迟到的 open 仍会发认证、起心跳；
        // 此时 connect() 已重试并覆盖全局 ws，stop() 也关不到这条旧连接。
        try {
          socket.close();
        } catch {
          /* 忽略 */
        }
        fail(new Error("弹幕服务器连接超时"));
      }, 12000);

      function onOpen() {
        if (settled) return;
        const auth = {
          uid: 0,
          roomid: realRoomId,
          protover: 3,
          platform: "web",
          type: 2,
          key: token,
        };
        try {
          socket.send(encodePacket(OP_AUTH, JSON.stringify(auth)));
        } catch (e) {
          fail(e);
          return;
        }

        // 心跳：30 秒一次
        if (hbTimer) clearInterval(hbTimer);
        hbTimer = setInterval(() => {
          try {
            if (socket.readyState === 1) socket.send(encodePacket(OP_HEARTBEAT, "[object Object]"));
          } catch {
            /* 忽略 */
          }
        }, 30000);

        succeed();
      }

      function onError() {
        fail(new Error("弹幕服务器连接失败"));
      }

      function onClose() {
        fail(new Error("弹幕服务器提前关闭"));
      }

      socket.addEventListener("open", onOpen);
      socket.addEventListener("error", onError);
      socket.addEventListener("close", onClose);
    });

    // 认证握手期间被停用：这条连接不该再留下来收事件
    if (stopped) {
      try {
        socket.close();
      } catch {
        /* 忽略 */
      }
      return;
    }

    status("online", `房间 ${realRoomId}`);

    let authOk = false;
    /** 同一连接的消息按到达顺序处理：Blob 转换是异步的，不能并行乱序 */
    let messageQueue = Promise.resolve();

    socket.addEventListener("message", (ev) => {
      messageQueue = messageQueue
        .then(async () => {
          const packets = await readPackets(ev.data);

          for (const packet of packets) {
            if (packet.op === OP_AUTH_REPLY) {
              authOk = true;
              retry = 0;
              status("online", "弹幕已接入");
              continue;
            }
            if (packet.op === OP_HEARTBEAT_REPLY) continue;
            if (packet.op !== OP_MESSAGE) continue;

            let texts = [];
            try {
              texts = parseBody(packet);
            } catch (e) {
              log("解包失败", e && e.message ? e.message : String(e));
              continue;
            }
            for (const text of texts) handlePayloadText(text);
          }
        })
        .catch((e) => {
          // 转换失败要留痕，不能当成空帧悄悄过去
          log("处理弹幕消息出错", e && e.message ? e.message : String(e));
        });
    });

    socket.addEventListener("close", () => {
      if (hbTimer) {
        clearInterval(hbTimer);
        hbTimer = null;
      }
      if (stopped) return;
      status("offline", authOk ? "连接断开，准备重连" : "认证前就断了");
      scheduleRetry();
    });
  }

  function scheduleRetry() {
    if (stopped) return;
    retry += 1;
    if (retry > 8) {
      status("failed", "重连次数用完了，弹幕桥停了");
      return;
    }
    const wait = Math.min(60000, 3000 * retry);
    status("retrying", `${Math.round(wait / 1000)} 秒后再试`);
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      // 定时器醒来时可能已经被 stop 掉了
      if (stopped) return;
      connect().catch((e) => {
        if (stopped) return;
        log("弹幕桥连接失败", e && e.message ? e.message : String(e));
        scheduleRetry();
      });
    }, wait);
  }

  connect().catch((e) => {
    // stop() 会 abort 在途请求，这条报错不该在停用后再播一次「连接失败」
    if (stopped) return;
    log("弹幕桥连接失败", e && e.message ? e.message : String(e));
    status("failed", e && e.message ? e.message : String(e));
    scheduleRetry();
  });

  return {
    get roomId() {
      return realRoomId || roomInput;
    },
    stop() {
      stopped = true;
      // 先掐在途 HTTP：房间号解析 / getDanmuInfo 卡住时，光把 ws 关掉是不够的
      try {
        inflight.abort();
      } catch {
        /* 忽略 */
      }
      if (hbTimer) clearInterval(hbTimer);
      if (retryTimer) clearTimeout(retryTimer);
      try {
        if (ws) ws.close();
      } catch {
        /* 忽略 */
      }
      ws = null;
    },
  };
}

module.exports = { startDanmakuBridge };
