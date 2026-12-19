"use strict";

/**
 * 批 A 的回归测试：HTTP 安全守卫 + 参考音频校验 + 配置完整性。
 *
 * 只用 Node 内置模块（node:test / node:assert / node:http），
 * 不引任何 npm 依赖 —— 插件的自包含约束在这里也成立。
 *
 * 跑法：node --test tools/test-security.cjs
 */

const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createServer } = require("../server/app.cjs");
const { startDanmakuBridge } = require("../server/danmaku.cjs");
const { deepMerge, buildNextConfig, assertConfigShape } = require("../server/config-guard.cjs");
// start.cjs 只在直接运行时才起服务，被 require 时只暴露纯函数
const { buildStandaloneConfig: startStandalone } = require("../start.cjs");

const PLUGIN_ROOT = path.resolve(__dirname, "..");
const MAX_AUDIO_BYTES = 32 * 1024 * 1024;
const TOKEN_HEADER = "x-cyrene-pet-token";

/* ---------------------------------------------------------- 工具 */

/** 发一个请求。headers 原样给，可以借此伪造 Host / Origin */
function request({ port, method = "GET", path: urlPath = "/", headers = {}, body, omitHost = false }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: urlPath,
        headers,
        setHost: !omitHost,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = JSON.parse(text);
          } catch {
            data = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json: data });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function startApp(options = {}) {
  const app = createServer({ port: 0, ...options });
  await app.listen();
  const port = app.config.port;
  return { app, port };
}

async function getToken(port) {
  const r = await request({ port, path: "/api/settings/token" });
  assert.equal(r.status, 200, "取令牌应该成功");
  assert.equal(r.json.ok, true);
  assert.ok(r.json.token, "令牌不能为空");
  return r.json.token;
}

/** 带令牌的写请求 */
function writeRequest({ port, token, path: urlPath, body, contentType = "application/json", headers = {} }) {
  const h = { ...headers };
  if (contentType !== null) h["Content-Type"] = contentType;
  if (token !== undefined) h[TOKEN_HEADER] = token;
  return request({
    port,
    method: "POST",
    path: urlPath,
    headers: h,
    body: body === undefined ? "{}" : body,
  });
}

/** 一个最小的设置读写宿替身：合并 → 校验 → 才写 */
function makeConfigHub() {
  let stored = {
    port: 8848,
    danmaku: { enabled: false, roomId: 0, blockKeywords: [] },
    ai: { llm: {}, tts: {}, reply: {} },
  };
  let writes = 0;
  const clone = (v) => JSON.parse(JSON.stringify(v));
  return {
    get writes() {
      return writes;
    },
    snapshot() {
      return clone(stored);
    },
    getSettings() {
      return { config: clone(stored) };
    },
    applySettings(patch) {
      // 和 index.cjs 的 persistConfig 同一套：先校验，抛错就不写
      const next = buildNextConfig(stored, patch);
      stored = next;
      writes += 1;
      return { message: "ok" };
    },
  };
}

/* ---------------------------------------------------------- 共享端口 */

let hostApp = null;
let hostPort = 0;

before(async () => {
  const started = await startApp({ getSettings: () => ({ config: {} }), applySettings: () => ({}) });
  hostApp = started.app;
  hostPort = started.port;
});

after(async () => {
  if (hostApp) await hostApp.close();
});

/* ---------------------------------------------------------- Host 校验 */

describe("Host 校验", () => {
  test("127.0.0.1:端口 通过", async () => {
    const r = await request({ port: hostPort, path: "/api/health" });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  test("localhost:端口 通过", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Host: `localhost:${hostPort}` },
    });
    assert.equal(r.status, 200);
  });

  test("拒绝 127.0.0.1.evil.com（前缀花招）", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Host: `127.0.0.1.evil.com:${hostPort}` },
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.ok, false);
  });

  test("拒绝 evil-127.0.0.1（后缀花招）", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Host: `evil-127.0.0.1:${hostPort}` },
    });
    assert.equal(r.status, 403);
  });

  test("拒绝外部主机名", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Host: `evil.com:${hostPort}` },
    });
    assert.equal(r.status, 403);
  });

  test("缺少 Host 头直接拒绝", async () => {
    const r = await request({ port: hostPort, path: "/api/health", omitHost: true });
    // HTTP/1.1 没 Host 时 Node 的解析器会先回 400；万一它放行到我们的守卫，守卫回 403。
    // 两种情况都算拒绝，关键是不能 200。
    assert.ok([400, 403].includes(r.status), `期望 400 或 403，实际 ${r.status}`);
  });
});

/* ---------------------------------------------------------- Origin 校验 */

describe("Origin 校验", () => {
  test("不带 Origin 的请求通过（非浏览器同源请求）", async () => {
    const r = await request({ port: hostPort, path: "/api/health" });
    assert.equal(r.status, 200);
  });

  test("同源 Origin 通过", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Origin: `http://127.0.0.1:${hostPort}` },
    });
    assert.equal(r.status, 200);
  });

  test("异源 Origin 拒绝", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Origin: "http://evil.com" },
    });
    assert.equal(r.status, 403);
  });

  test("Origin: null 拒绝", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Origin: "null" },
    });
    assert.equal(r.status, 403);
  });

  test("端口不一致拒绝", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Origin: "http://127.0.0.1:1" },
    });
    assert.equal(r.status, 403);
  });

  test("主机名不一致拒绝（127.0.0.1 与 localhost 不是同源）", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/health",
      headers: { Host: `127.0.0.1:${hostPort}`, Origin: `http://localhost:${hostPort}` },
    });
    assert.equal(r.status, 403);
  });
});

/* ---------------------------------------------------------- 运行令牌 */

describe("运行令牌", () => {
  test("缺少令牌的写请求被拒", async () => {
    const r = await writeRequest({ port: hostPort, path: "/api/say", body: { text: "hi" } });
    assert.equal(r.status, 403);
    assert.equal(r.json.ok, false);
  });

  test("错误令牌被拒", async () => {
    const r = await writeRequest({
      port: hostPort,
      path: "/api/say",
      body: { text: "hi" },
      token: "not-the-right-token",
    });
    assert.equal(r.status, 403);
  });

  test("正确的令牌通过", async () => {
    const token = await getToken(hostPort);
    const r = await writeRequest({ port: hostPort, path: "/api/say", body: { text: "你好" }, token });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  /* Origin 与令牌的组合：先验 Origin 再验令牌，令牌对也不能放宽来源 */
  test("跨站 Origin + 正确令牌 → 403", async () => {
    const token = await getToken(hostPort);
    const r = await writeRequest({
      port: hostPort,
      path: "/api/say",
      body: { text: "跨站" },
      token,
      headers: { Origin: "http://evil.com" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /Origin/);
  });

  test("同源 Origin + 正确令牌 → 200", async () => {
    const token = await getToken(hostPort);
    const r = await writeRequest({
      port: hostPort,
      path: "/api/say",
      body: { text: "同源" },
      token,
      headers: { Origin: `http://127.0.0.1:${hostPort}` },
    });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  test("只读接口不需要令牌", async () => {
    const r = await request({ port: hostPort, path: "/api/health" });
    assert.equal(r.status, 200);
  });

  test("令牌接口拒绝跨站发起", async () => {
    const r = await request({
      port: hostPort,
      path: "/api/settings/token",
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(r.status, 403);
  });

  test("重启后旧令牌失效，新令牌可用", async () => {
    const first = await startApp({ getSettings: () => ({ config: {} }), applySettings: () => ({}) });
    const oldToken = await getToken(first.port);
    const before = await writeRequest({
      port: first.port,
      path: "/api/say",
      body: { text: "旧" },
      token: oldToken,
    });
    assert.equal(before.status, 200);
    await first.app.close();

    const second = await startApp({ getSettings: () => ({ config: {} }), applySettings: () => ({}) });
    try {
      const stale = await writeRequest({
        port: second.port,
        path: "/api/say",
        body: { text: "旧" },
        token: oldToken,
      });
      assert.equal(stale.status, 403, "重启后旧令牌必须失效");

      const fresh = await getToken(second.port);
      assert.notEqual(fresh, oldToken, "两次运行不应产生同一个令牌");
      const ok = await writeRequest({
        port: second.port,
        path: "/api/say",
        body: { text: "新" },
        token: fresh,
      });
      assert.equal(ok.status, 200);
    } finally {
      await second.app.close();
    }
  });
});

/* ---------------------------------------------------------- Content-Type */

describe("Content-Type 校验", () => {
  test("text/plain 被拒", async () => {
    const token = await getToken(hostPort);
    const r = await writeRequest({
      port: hostPort,
      path: "/api/say",
      body: { text: "hi" },
      token,
      contentType: "text/plain",
    });
    assert.equal(r.status, 415);
  });

  test("缺少 Content-Type 被拒", async () => {
    const token = await getToken(hostPort);
    const r = await writeRequest({
      port: hostPort,
      path: "/api/say",
      body: { text: "hi" },
      token,
      contentType: null,
    });
    assert.equal(r.status, 415);
  });

  test("application/json; charset=utf-8 通过", async () => {
    const token = await getToken(hostPort);
    const r = await writeRequest({
      port: hostPort,
      path: "/api/say",
      body: { text: "hi" },
      token,
      contentType: "application/json; charset=utf-8",
    });
    assert.equal(r.status, 200);
  });
});

/* ---------------------------------------------------------- 参考音频 */

describe("参考音频校验", () => {
  let audioDir = null;
  let outsideFile = null;
  let symlinkCreated = false;
  let junctionCreated = false;
  let audioApp = null;
  let audioPort = 0;
  let hub = null;

  before(async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "cyrene-audio-"));
    audioDir = path.join(base, "audio");
    fs.mkdirSync(audioDir);
    fs.writeFileSync(path.join(audioDir, "ok.wav"), Buffer.alloc(256, 1));
    fs.writeFileSync(path.join(audioDir, "bad.exe"), Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(audioDir, "big.wav"), Buffer.alloc(MAX_AUDIO_BYTES + 1, 0));
    outsideFile = path.join(base, "outside.wav");
    fs.writeFileSync(outsideFile, Buffer.alloc(256, 2));

    // 授权目录外面的一个目录，用来测「经链接逃逸」
    const outsideDir = path.join(base, "outside-dir");
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "outside2.wav"), Buffer.alloc(256, 3));

    try {
      fs.symlinkSync(outsideFile, path.join(audioDir, "link.wav"), "file");
      symlinkCreated = true;
    } catch {
      // Windows 没开开发者模式 / 没有符号链接权限时建不了，这一项就跳过
      symlinkCreated = false;
    }

    try {
      // 目录联接（junction）：Windows 上通常不需要额外权限
      fs.symlinkSync(outsideDir, path.join(audioDir, "junction-out"), "junction");
      junctionCreated = true;
    } catch {
      junctionCreated = false;
    }

    hub = makeConfigHub();
    const started = await startApp({
      audioRoots: [audioDir],
      getSettings: hub.getSettings,
      applySettings: hub.applySettings,
    });
    audioApp = started.app;
    audioPort = started.port;
  });

  after(async () => {
    if (audioApp) await audioApp.close();
    try {
      fs.rmSync(path.dirname(audioDir), { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  });

  async function saveVoice(p) {
    const token = await getToken(audioPort);
    return writeRequest({
      port: audioPort,
      path: "/api/settings",
      body: { ai: { tts: { voiceAudioPath: p } } },
      token,
    });
  }

  test("授权目录内的 wav 通过", async () => {
    const r = await saveVoice(path.join(audioDir, "ok.wav"));
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
  });

  test("目录外的绝对路径被拒", async () => {
    const r = await saveVoice(outsideFile);
    assert.equal(r.status, 400);
    assert.match(r.json.message, /授权目录|assets/);
  });

  test("含 .. 的路径被拒", async () => {
    const r = await saveVoice("../../etc/passwd");
    assert.equal(r.status, 400);
    assert.match(r.json.message, /\.\./);
  });

  test("扩展名不在白名单被拒", async () => {
    const r = await saveVoice(path.join(audioDir, "bad.exe"));
    assert.equal(r.status, 400);
    assert.match(r.json.message, /wav/);
  });

  test("超过体积上限被拒", async () => {
    const r = await saveVoice(path.join(audioDir, "big.wav"));
    assert.equal(r.status, 400);
    assert.match(r.json.message, /MB/);
  });

  test("指向目录外的符号链接被拒", async (t) => {
    if (!symlinkCreated) {
      t.skip("当前系统没有符号链接权限（EPERM），改用下面的目录联接用例覆盖同一条代码路径");
      return;
    }
    const r = await saveVoice(path.join(audioDir, "link.wav"));
    assert.equal(r.status, 400);
  });

  test("授权目录内指向外部的目录联接（junction）被拒", async (t) => {
    if (!junctionCreated) {
      t.skip("当前系统不允许创建目录联接");
      return;
    }
    // junction-out -> ../outside-dir，文件本身在授权目录外，
    // 只有解析真实路径才能识破，用来验证 realpath 那一关
    const r = await saveVoice(path.join(audioDir, "junction-out", "outside2.wav"));
    assert.equal(r.status, 400);
    assert.match(r.json.message, /授权目录|assets/);
  });

  test("不存在的文件被拒", async () => {
    const r = await saveVoice(path.join(audioDir, "missing.wav"));
    assert.equal(r.status, 400);
  });

  test("插件自带参考音频在默认授权目录内可通过", async () => {
    const shipped = path.join(PLUGIN_ROOT, "assets", "voice-ref", "ref-5s.wav");
    if (!fs.existsSync(shipped)) {
      t.skip("仓库里没有自带参考音频");
      return;
    }
    const hub2 = makeConfigHub();
    const started = await startApp({ getSettings: hub2.getSettings, applySettings: hub2.applySettings });
    try {
      const token = await getToken(started.port);
      const r = await writeRequest({
        port: started.port,
        path: "/api/settings",
        body: { ai: { tts: { voiceAudioPath: "assets/voice-ref/ref-5s.wav" } } },
        token,
      });
      assert.equal(r.status, 200);
    } finally {
      await started.app.close();
    }
  });
});

/* ---------------------------------------------------------- 配置完整性 */

describe("配置完整性", () => {
  const baseConfig = {
    port: 8848,
    danmaku: { enabled: false, roomId: 0 },
    ai: { llm: {}, tts: {}, reply: {} },
  };

  test("danmaku: null 在合并阶段被拒", () => {
    assert.throws(() => buildNextConfig(baseConfig, { danmaku: null }), /danmaku/);
  });

  test("danmaku: [] 被拒", () => {
    assert.throws(() => buildNextConfig(baseConfig, { danmaku: [] }), /danmaku/);
  });

  test("danmaku: 字符串 被拒", () => {
    assert.throws(() => buildNextConfig(baseConfig, { danmaku: "x" }), /danmaku/);
  });

  test("ai.tts: null 被拒", () => {
    assert.throws(() => buildNextConfig(baseConfig, { ai: { tts: null } }), /ai\.tts/);
  });

  test("合法对象正常合并", () => {
    const next = buildNextConfig(baseConfig, { danmaku: { roomId: 42 } });
    assert.equal(next.danmaku.roomId, 42);
    assert.equal(next.danmaku.enabled, false, "没提交的字段要保留");
  });

  test("合并不会改动原来的配置对象", () => {
    const before = JSON.parse(JSON.stringify(baseConfig));
    try {
      buildNextConfig(baseConfig, { danmaku: null });
    } catch {
      /* 预期抛错 */
    }
    assert.deepEqual(baseConfig, before, "校验失败不能污染原对象");
  });

  test("HTTP 层：danmaku:null 返回 400，且不写盘、不改配置", async () => {
    const hub = makeConfigHub();
    const started = await startApp({ getSettings: hub.getSettings, applySettings: hub.applySettings });
    try {
      const before = hub.snapshot();
      const token = await getToken(started.port);

      const nullRes = await writeRequest({
        port: started.port,
        path: "/api/settings",
        body: { danmaku: null },
        token,
      });
      assert.equal(nullRes.status, 400);
      assert.equal(hub.writes, 0, "非法补丁不该触发写盘");
      assert.deepEqual(hub.snapshot(), before, "原配置必须保持不变");

      const arrayRes = await writeRequest({
        port: started.port,
        path: "/api/settings",
        body: { danmaku: [] },
        token,
      });
      assert.equal(arrayRes.status, 400);
      assert.equal(hub.writes, 0);
      assert.deepEqual(hub.snapshot(), before);

      const okRes = await writeRequest({
        port: started.port,
        path: "/api/settings",
        body: { danmaku: { roomId: 1234 } },
        token,
      });
      assert.equal(okRes.status, 200);
      assert.equal(hub.writes, 1);
      assert.equal(hub.snapshot().danmaku.roomId, 1234);
    } finally {
      await started.app.close();
    }
  });
});

/* ---------------------------------------------------------- 合并语义 */

describe("deepMerge 语义", () => {
  test("对象逐层合并，数组整段替换", () => {
    const merged = deepMerge(
      { ai: { llm: { model: "a", key: "k" } }, list: [1, 2] },
      { ai: { llm: { model: "b" } }, list: [] },
    );
    assert.equal(merged.ai.llm.model, "b");
    assert.equal(merged.ai.llm.key, "k", "没提交的字段不能被冲掉");
    assert.deepEqual(merged.list, [], "数组应当整段替换");
  });
});

/* ---------------------------------------------------------- 独立模式配置构建 */

describe("独立模式配置构建（start.cjs）", () => {
  // start.cjs 里 applySettings 就是「cfg + clean → 这个函数 → writeFileSync」，
  // 所以这里测的就是写盘前最后一步的输入与输出。
  const current = {
    port: 8848,
    personRatio: 0.98,
    modelZoom: 1,
    bubbleMs: 6000,
    danmaku: {
      enabled: true,
      roomId: 111,
      keywords: [{ match: ["你好"], motion: "wink" }],
      blockKeywords: ["广告"],
    },
    ai: {
      enabled: true,
      llm: { apiKey: "sk-keep-me", model: "mimo" },
      tts: { enabled: true, voice: "v1" },
      reply: { maxChars: 40 },
    },
  };
  const snapshot = () => JSON.parse(JSON.stringify(current));

  test("danmaku: null 被拒", () => {
    const before = snapshot();
    assert.throws(() => startStandalone(current, { danmaku: null }), /danmaku/);
    assert.deepEqual(current, before, "校验失败不能改动当前配置");
  });

  test("danmaku: [] 被拒", () => {
    assert.throws(() => startStandalone(current, { danmaku: [] }), /danmaku/);
  });

  test("ai: null 被拒", () => {
    const before = snapshot();
    assert.throws(() => startStandalone(current, { ai: null }), /ai/);
    assert.deepEqual(current, before);
  });

  test("ai.tts: null 被拒", () => {
    assert.throws(() => startStandalone(current, { ai: { tts: null } }), /ai\.tts/);
  });

  test("非对象补丁被拒", () => {
    assert.throws(() => startStandalone(current, null), /对象/);
    assert.throws(() => startStandalone(current, []), /对象/);
    assert.throws(() => startStandalone(current, "x"), /对象/);
  });

  test("合法局部更新保留未修改的 AI 与弹幕配置", () => {
    const next = startStandalone(current, { danmaku: { roomId: 4321 } });
    assert.equal(next.danmaku.roomId, 4321);
    assert.equal(next.danmaku.enabled, true, "没提交的弹幕开关要保留");
    assert.deepEqual(next.danmaku.blockKeywords, ["广告"], "屏蔽词不能丢");
    assert.equal(next.ai.llm.apiKey, "sk-keep-me", "API key 不能被冲掉");
    assert.equal(next.ai.tts.voice, "v1");
    assert.equal(next.ai.reply.maxChars, 40);
  });

  test("返回的对象本身通过形状校验（写盘对象即校验对象）", () => {
    const next = startStandalone(current, { bubbleMs: 9000 });
    assert.doesNotThrow(() => assertConfigShape(next));
    assert.equal(next.bubbleMs, 9000);
  });

  test("写盘语句在构建之后（结构性约束）", () => {
    // applySettings 在 main() 闭包里，没法直接调用；这里退一步锁住源码顺序：
    // buildStandaloneConfig 必须先于 writeFileSync(CONFIG_PATH 出现。
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, "start.cjs"), "utf8");
    const buildAt = src.indexOf("const next = buildStandaloneConfig(cfg, clean)");
    const writeAt = src.indexOf('fs.writeFileSync(CONFIG_PATH, JSON.stringify(next');
    assert.ok(buildAt > 0, "applySettings 必须调用 buildStandaloneConfig");
    assert.ok(writeAt > buildAt, "写盘必须发生在构建与校验之后");
  });
});

/* ---------------------------------------------------------- 插件模式真实持久化链路 */

describe("插件模式真实持久化链路", () => {
  // 这里不用测试自带 hub：直接把插件的 register() 跑起来，
  // 让 applySettingsFromPanel → persistConfig → buildNextConfig → storage.set
  // 这条生产链路真的走一遍。
  const PLUGIN = require("../index.cjs");

  function makeCtx(store) {
    const writes = [];
    const tools = [];
    return {
      writes,
      tools,
      storage: {
        get(key) {
          return store[key];
        },
        set(key, value) {
          writes.push({ key, value: JSON.parse(JSON.stringify(value)) });
          store[key] = JSON.parse(JSON.stringify(value));
        },
      },
      registerTool(tool) {
        tools.push(tool);
      },
      registerPromptProvider() {},
      onDispose() {},
      log() {},
      signal: { aborted: false },
    };
  }

  async function withRegistered(fn) {
    const store = {
      config: {
        port: 18871,
        autoStart: false,
        danmaku: {
          enabled: true,
          roomId: 555,
          keywords: [{ match: ["你好"], motion: "wink" }],
        },
        ai: {
          enabled: true,
          llm: { apiKey: "sk-plugin-keep", model: "mimo" },
          tts: { enabled: true },
          reply: { maxChars: 40 },
        },
      },
    };
    const ctx = makeCtx(store);
    await PLUGIN.register(ctx);
    try {
      await fn({ ctx, store });
    } finally {
      await PLUGIN.unregister();
    }
  }

  test("danmaku: null 在真实写入口被拒，storage.set 没有被调用", async () => {
    await withRegistered(async ({ ctx, store }) => {
      const before = JSON.parse(JSON.stringify(store.config));
      const writesBefore = ctx.writes.length;

      await assert.rejects(() => PLUGIN.__test.applySettingsFromPanel({ danmaku: null }), /danmaku/);

      assert.equal(ctx.writes.length, writesBefore, "非法的补丁不能触发一次 storage.set");
      assert.deepEqual(store.config, before, "存储里的配置必须原样不动");
      assert.equal(PLUGIN.__test.getConfig().danmaku.roomId, 555, "内存里的配置也不能被改掉");
    });
  });

  test("ai: null 同样在写入口被拒", async () => {
    await withRegistered(async ({ ctx, store }) => {
      const before = JSON.parse(JSON.stringify(store.config));
      await assert.rejects(() => PLUGIN.__test.applySettingsFromPanel({ ai: null }), /ai/);
      assert.deepEqual(store.config, before);
    });
  });

  test("合法局部更新真的写进 storage，且不丢其它配置", async () => {
    await withRegistered(async ({ ctx, store }) => {
      const writesBefore = ctx.writes.length;

      const out = await PLUGIN.__test.applySettingsFromPanel({ danmaku: { roomId: 7788 } });

      assert.equal(ctx.writes.length, writesBefore + 1, "合法更新应当正好写一次");
      const last = ctx.writes[ctx.writes.length - 1];
      assert.equal(last.key, "config");
      assert.equal(last.value.danmaku.roomId, 7788);
      assert.equal(last.value.danmaku.enabled, true, "没提交的弹幕开关要保留");
      assert.equal(last.value.ai.llm.apiKey, "sk-plugin-keep", "API key 不能被冲掉");
      assert.equal(store.config.ai.llm.apiKey, "sk-plugin-keep");
      assert.ok(out && typeof out.message === "string");
    });
  });
});

/* ---------------------------------------------------------- 安装子进程环境 */

describe("安装子进程的环境变量", () => {
  // 走真实的 register() → buildTools() → installer.execute() 这条路径，
  // 只把最终那次 execFile 换成记录器，用来看真实传出去的是什么。
  const PLUGIN = require("../index.cjs");

  async function runInstaller(args) {
    const tools = [];
    const ctx = {
      storage: { get: () => undefined, set: () => {} },
      registerTool(tool) {
        tools.push(tool);
      },
      registerPromptProvider() {},
      onDispose() {},
      log() {},
      signal: { aborted: false },
    };
    await PLUGIN.register(ctx);

    const tool = tools.find((t) => t.id === "bili-live-pet_install");
    assert.ok(tool, "应当注册了 installer 工具");

    let captured = null;
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      captured = { file, argv, options };
      // 模拟脚本成功退出
      cb(null, "installed", "");
    });

    try {
      const out = await tool.execute(args || {});
      return { captured, out };
    } finally {
      PLUGIN.__test.setExecFile(null);
      await PLUGIN.unregister();
    }
  }

  test("子进程拿到 ELECTRON_RUN_AS_NODE=1", async () => {
    const { captured } = await runInstaller({ url: "http://127.0.0.1:8848/", name: "测试源" });
    assert.ok(captured, "execFile 应当被调用");
    assert.equal(captured.options.env.ELECTRON_RUN_AS_NODE, "1");
  });

  test("其他环境变量被保留（PATH 等）", async () => {
    const { captured } = await runInstaller({});
    const env = captured.options.env;

    assert.equal(env.ELECTRON_RUN_AS_NODE, "1");

    // 拿几个一定存在的变量确认是 process.env 的浅拷贝而不是新建的空对象。
    // Windows 上键名大小写不固定（可能是 Path 而不是 PATH），按不敏感匹配。
    const pick = (obj, name) => {
      const hit = Object.keys(obj).find((k) => k.toLowerCase() === name.toLowerCase());
      return hit === undefined ? undefined : obj[hit];
    };
    let compared = 0;
    for (const key of ["PATH", "SystemRoot", "TEMP"]) {
      const want = pick(process.env, key);
      if (want === undefined) continue;
      assert.equal(pick(env, key), want, `${key} 应当原样透传`);
      compared += 1;
    }
    assert.ok(compared >= 1, "至少应当能比对一个基础环境变量");
    assert.ok(Object.keys(env).length > 3, "env 不应只剩一个键");
    // 浅拷贝：键数量与 process.env 相当（可能多出 ELECTRON_RUN_AS_NODE 这一个）
    const delta = Object.keys(env).length - Object.keys(process.env).length;
    assert.ok(delta === 0 || delta === 1, `env 键数量应接近 process.env，实际差 ${delta}`);
  });

  test("不修改全局 process.env", async () => {
    const before = process.env.ELECTRON_RUN_AS_NODE;
    await runInstaller({});
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, before, "process.env 不能被改动");
  });

  test("execFile 的目标、参数、cwd、timeout、windowsHide 保持不变", async () => {
    const { captured } = await runInstaller({
      url: "http://127.0.0.1:9999/",
      name: "自定义名字",
      sceneFile: "D:\\场景\\collection.json",
    });

    const installScript = path.join(PLUGIN_ROOT, "tools", "add_to_livehime.cjs");
    assert.equal(captured.file, process.execPath, "仍然用 process.execPath 启动");
    assert.deepEqual(captured.argv, [
      installScript,
      "--url",
      "http://127.0.0.1:9999/",
      "--name",
      "自定义名字",
      "--scene-file",
      "D:\\场景\\collection.json",
    ]);
    assert.equal(captured.options.cwd, PLUGIN_ROOT);
    assert.equal(captured.options.timeout, 30000);
    assert.equal(captured.options.windowsHide, true);
  });

  test("不传 sceneFile 时不追加该参数", async () => {
    const { captured } = await runInstaller({ url: "http://127.0.0.1:8848/", name: "昔涟挂件" });
    assert.ok(!captured.argv.includes("--scene-file"));
  });

  test("安装失败时仍按原样回报错误", async () => {
    const tools = [];
    const ctx = {
      storage: { get: () => undefined, set: () => {} },
      registerTool(tool) {
        tools.push(tool);
      },
      registerPromptProvider() {},
      onDispose() {},
      log() {},
      signal: { aborted: false },
    };
    await PLUGIN.register(ctx);
    const tool = tools.find((t) => t.id === "bili-live-pet_install");

    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      const err = new Error("boom");
      err.code = 1;
      cb(err, "", "写配置失败");
    });
    try {
      const out = await tool.execute({});
      assert.match(out, /装进直播姬失败/);
      assert.match(out, /写配置失败/);
    } finally {
      PLUGIN.__test.setExecFile(null);
      await PLUGIN.unregister();
    }
  });

  test("场景集合不唯一（退出码 3）时提示要指定 sceneFile", async () => {
    const tools = [];
    const ctx = {
      storage: { get: () => undefined, set: () => {} },
      registerTool(tool) {
        tools.push(tool);
      },
      registerPromptProvider() {},
      onDispose() {},
      log() {},
      signal: { aborted: false },
    };
    await PLUGIN.register(ctx);
    const tool = tools.find((t) => t.id === "bili-live-pet_install");

    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      const err = new Error("ambiguous");
      err.code = 3;
      cb(err, "", "候选 A\n候选 B");
    });
    try {
      const out = await tool.execute({});
      assert.match(out, /先定一下写进哪个账号的场景/);
      assert.match(out, /候选 A/);
    } finally {
      PLUGIN.__test.setExecFile(null);
      await PLUGIN.unregister();
    }
  });
});

/* ---------------------------------------------------------- 弹幕负载解析 */

describe("弹幕负载解析（danmaku.cjs）", () => {
  // 走 startDanmakuBridge 的真实闭包：__testSink 只跳过联网，
  // 拆包与分发的还是同一条实现。
  function makeSink() {
    const seen = {
      danmaku: [],
      gift: [],
      superChat: [],
      enter: [],
      follow: [],
      guard: [],
      like: [],
      logs: [],
    };
    const sink = startDanmakuBridge({
      roomId: 0,
      __testSink: true,
      log: (...args) => seen.logs.push(args.join(" ")),
      onDanmaku: (e) => seen.danmaku.push(e),
      onGift: (e) => seen.gift.push(e),
      onSuperChat: (e) => seen.superChat.push(e),
      onEnter: (e) => seen.enter.push(e),
      onFollow: (e) => seen.follow.push(e),
      onGuard: (e) => seen.guard.push(e),
      onLike: (e) => seen.like.push(e),
    });
    return { sink, seen };
  }

  const danmakuMsg = (text, user) => ({ cmd: "DANMU_MSG", info: [[], text, [123, user]] });

  /** 拼一个 B 站弹幕协议包：16 字节头 + 负载 */
  function makePacket(op, body, ver = 0) {
    const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    const head = Buffer.alloc(16);
    head.writeInt32BE(16 + payload.length, 0);
    head.writeInt16BE(16, 4);
    head.writeInt16BE(ver, 6);
    head.writeInt32BE(op, 8);
    head.writeInt32BE(1, 12);
    return Buffer.concat([head, payload]);
  }

  test("普通弹幕正常触发回调", () => {
    const { sink, seen } = makeSink();
    sink.handlePayloadText(JSON.stringify(danmakuMsg("你好", "小明")));
    assert.equal(seen.danmaku.length, 1);
    assert.equal(seen.danmaku[0].text, "你好");
    assert.equal(seen.danmaku[0].user, "小明");
  });

  test('正文包含 "}{" 的合法弹幕不被拆坏', () => {
    const { sink, seen } = makeSink();
    sink.handlePayloadText(JSON.stringify(danmakuMsg("前}{后", "小明")));
    assert.equal(seen.danmaku.length, 1, "应当只有一条，不能被切成两段");
    assert.equal(seen.danmaku[0].text, "前}{后");
  });

  test('昵称包含 "}{" 的合法事件正常处理', () => {
    const { sink, seen } = makeSink();
    sink.handlePayloadText(JSON.stringify(danmakuMsg("嗯", "阿}{花")));
    assert.equal(seen.danmaku.length, 1);
    assert.equal(seen.danmaku[0].user, "阿}{花");
  });

  test("字符串里的转义引号与反斜杠正常解析", () => {
    const { sink, seen } = makeSink();
    const payload = JSON.stringify(danmakuMsg('他说"你好"\\路径\\', "小明"));
    sink.handlePayloadText(payload);
    assert.equal(seen.danmaku.length, 1);
    assert.equal(seen.danmaku[0].text, '他说"你好"\\路径\\');
  });

  test("真正首尾相连的多个文档分别处理", () => {
    const { sink, seen } = makeSink();
    const joined = JSON.stringify(danmakuMsg("第一条", "A")) + JSON.stringify(danmakuMsg("第二条", "B"));
    sink.handlePayloadText(joined);
    assert.equal(seen.danmaku.length, 2);
    assert.deepEqual(
      seen.danmaku.map((e) => e.text),
      ["第一条", "第二条"],
    );
  });

  test("拆包不会在字符串内部误断", () => {
    const { sink } = makeSink();
    assert.equal(sink.splitJsonDocuments('[{"a":"}{"}]').length, 1);
    assert.equal(sink.splitJsonDocuments('{"a":"x"} {"b":"y"}').length, 2);
    assert.equal(sink.splitJsonDocuments('{"a":{"b":"}"}}').length, 1, "嵌套与字符串里的 } 都不能提前收尾");
  });

  test("二进制帧从 ArrayBuffer 接收后能拆到 splitPackets", async () => {
    const { sink } = makeSink();
    const payload = JSON.stringify(danmakuMsg("二进制你好", "小明"));
    const frame = makePacket(5, payload);
    const ab = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    const packets = await sink.readPackets(ab);
    assert.equal(packets.length, 1, "一个包应当拆出一条");
    assert.equal(packets[0].op, 5);
    assert.equal(packets[0].ver, 0);
    assert.equal(packets[0].body.toString("utf8"), payload);
  });

  test("二进制帧以 Blob 交付时同样能拆到 splitPackets（Node 24 默认 binaryType）", async () => {
    const { sink } = makeSink();
    const payload = JSON.stringify(danmakuMsg("Blob 帧", "小明"));
    const frame = makePacket(5, payload);
    const packets = await sink.readPackets(new Blob([frame]));
    assert.equal(packets.length, 1);
    assert.equal(packets[0].op, 5);
    assert.equal(packets[0].body.toString("utf8"), payload);
  });

  test("一帧里并排多个二进制包时 splitPackets 全部拆出", async () => {
    const { sink } = makeSink();
    const first = JSON.stringify(danmakuMsg("第一条", "A"));
    const second = JSON.stringify(danmakuMsg("第二条", "B"));
    const frame = Buffer.concat([makePacket(5, first), makePacket(5, second)]);
    const packets = await sink.readPackets(new Blob([frame]));
    assert.equal(packets.length, 2, "两个首尾相连的包都要拆出来");
    assert.deepEqual(
      packets.map((p) => p.body.toString("utf8")),
      [first, second],
    );
  });

  test("无法转换的帧数据直接报错，不吞掉异常假装解析成功", async () => {
    const { sink } = makeSink();
    await assert.rejects(() => sink.readPackets({ nope: true }), /不支持的弹幕帧数据类型/);
    const brokenBlob = {
      arrayBuffer: async () => {
        throw new Error("blob 读取失败");
      },
    };
    await assert.rejects(() => sink.readPackets(brokenBlob), /blob 读取失败/);
  });

  test("非法 JSON 不会抛错，也不会触发回调", () => {
    const { sink, seen } = makeSink();
    for (const bad of ["{不是json", "}{", "null", "123", "", "   ", '{"a":1}garbage']) {
      assert.doesNotThrow(() => sink.handlePayloadText(bad), `不应因 ${JSON.stringify(bad)} 抛错`);
    }
    assert.equal(seen.danmaku.length, 0);
    assert.equal(seen.gift.length, 0);
  });
});

/* ---------------------------------------------------------- 醒目留言删除通知 */

describe("醒目留言：删除通知不当作创建处理", () => {
  function makeSuperChatSink() {
    const seen = { superChat: [], motions: [], aiQueue: [], logs: [] };
    const sink = startDanmakuBridge({
      roomId: 0,
      __testSink: true,
      log: (...args) => seen.logs.push(args.join(" ")),
      // 真实链路里 onSuperChat 会一路走到互动引擎：发气泡 / 播动作 / 排 AI。
      // 这里把三条下游都挂上计数，删除通知一律不该碰到它们。
      onSuperChat: (e) => {
        seen.superChat.push(e);
        seen.motions.push(e);
        seen.aiQueue.push(e);
      },
    });
    return { sink, seen };
  }

  const createEvent = {
    cmd: "SUPER_CHAT_MESSAGE",
    data: {
      uid: 42,
      price: 30,
      message: "加油呀",
      user_info: { uname: "小明", uid: 42 },
    },
  };

  const deleteEvent = {
    cmd: "SUPER_CHAT_MESSAGE_DELETE",
    data: { ids: [12345] },
  };

  test("创建事件仍然触发原有处理逻辑", () => {
    const { sink, seen } = makeSuperChatSink();
    sink.handlePayloadText(JSON.stringify(createEvent));

    assert.equal(seen.superChat.length, 1);
    assert.equal(seen.superChat[0].text, "加油呀");
    assert.equal(seen.superChat[0].user, "小明");
    assert.equal(seen.superChat[0].uid, 42);
    assert.equal(seen.superChat[0].price, 30);
  });

  test("日文版创建事件同样照常处理", () => {
    const { sink, seen } = makeSuperChatSink();
    sink.handlePayloadText(JSON.stringify({ ...createEvent, cmd: "SUPER_CHAT_MESSAGE_JPN" }));
    assert.equal(seen.superChat.length, 1);
  });

  test("删除通知不会调用 handleSuperChat 对应的回调", () => {
    const { sink, seen } = makeSuperChatSink();
    sink.handlePayloadText(JSON.stringify(deleteEvent));
    assert.equal(seen.superChat.length, 0, "删除通知不能生成一条空正文的留言");
  });

  test("删除通知不会生成互动动作", () => {
    const { sink, seen } = makeSuperChatSink();
    sink.handlePayloadText(JSON.stringify(deleteEvent));
    assert.equal(seen.motions.length, 0);
  });

  test("删除通知不会进入 AI 回复队列", () => {
    const { sink, seen } = makeSuperChatSink();
    sink.handlePayloadText(JSON.stringify(deleteEvent));
    assert.equal(seen.aiQueue.length, 0);
  });

  test("创建与删除混在一批时只处理创建那条", () => {
    const { sink, seen } = makeSuperChatSink();
    sink.handlePayloadText(JSON.stringify(createEvent) + JSON.stringify(deleteEvent));
    assert.equal(seen.superChat.length, 1);
    assert.equal(seen.superChat[0].text, "加油呀");
  });
});

/* ---------------------------------------------------------- 弹幕开关的持久化原子性 */

describe("弹幕开关的持久化原子性（index.cjs）", () => {
  const PLUGIN = require("../index.cjs");

  function makeCtx() {
    const state = {
      store: {
        config: {
          port: 18872,
          autoStart: false,
          danmaku: { enabled: false, roomId: 0, blockKeywords: [] },
          ai: { enabled: false, llm: {}, tts: {}, reply: {} },
        },
      },
      failWith: null,
      writes: [],
    };
    const ctx = {
      tools: [],
      storage: {
        get: () => state.store,
        set: (key, value) => {
          if (state.failWith) throw state.failWith;
          const copy = JSON.parse(JSON.stringify(value));
          state.store[key] = copy;
          state.writes.push(copy);
        },
      },
      registerTool(tool) {
        ctx.tools.push(tool);
      },
      registerPromptProvider() {},
      onDispose() {},
      log() {},
      signal: { aborted: false },
    };
    return { ctx, state };
  }

  async function withPlugin(fn) {
    const { ctx, state } = makeCtx();
    await PLUGIN.register(ctx);
    const tool = ctx.tools.find((t) => t.id === "bili-live-pet_danmaku");
    try {
      assert.ok(tool, "应当注册了 danmaku 工具");
      await fn({ tool, state, ctx });
    } finally {
      await PLUGIN.unregister();
    }
  }

  test("on 成功：存储与内存都变成 true", async () => {
    await withPlugin(async ({ tool, state }) => {
      await tool.execute({ action: "on" });
      assert.equal(PLUGIN.__test.getConfig().danmaku.enabled, true);
      assert.equal(state.store.config.danmaku.enabled, true);
      assert.equal(state.writes.length, 1, "应当正好写一次");
    });
  });

  test("off 成功：存储与内存都变成 false", async () => {
    await withPlugin(async ({ tool, state }) => {
      await tool.execute({ action: "on" });
      await tool.execute({ action: "off" });
      assert.equal(PLUGIN.__test.getConfig().danmaku.enabled, false);
      assert.equal(state.store.config.danmaku.enabled, false);
    });
  });

  test("storage.set 抛 ENOSPC：内存与存储都不变", async () => {
    await withPlugin(async ({ tool, state }) => {
      state.failWith = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      await assert.rejects(() => tool.execute({ action: "on" }), /ENOSPC|no space|写入磁盘/);

      assert.equal(PLUGIN.__test.getConfig().danmaku.enabled, false, "内存不能被提前改掉");
      assert.equal(state.store.config.danmaku.enabled, false, "存储保持原样");
      assert.equal(state.writes.length, 0, "失败的写入不该留下记录");
    });
  });

  test("storage.set 抛权限错误：内存与存储都不变", async () => {
    await withPlugin(async ({ tool, state }) => {
      state.failWith = Object.assign(new Error("permission denied"), { code: "EACCES" });
      await assert.rejects(() => tool.execute({ action: "on" }), /permission|写入磁盘/i);

      assert.equal(PLUGIN.__test.getConfig().danmaku.enabled, false);
      assert.equal(state.store.config.danmaku.enabled, false);
    });
  });

  test("失败之后再次保存，不带入脏状态", async () => {
    await withPlugin(async ({ tool, state }) => {
      state.failWith = Object.assign(new Error("permission denied"), { code: "EACCES" });
      await assert.rejects(() => tool.execute({ action: "on" }));

      // 失败那次不该在内存里留下 enabled=true
      state.failWith = null;
      await tool.execute({ action: "off" });
      assert.equal(PLUGIN.__test.getConfig().danmaku.enabled, false);
      assert.equal(state.store.config.danmaku.enabled, false);

      await tool.execute({ action: "on" });
      assert.equal(PLUGIN.__test.getConfig().danmaku.enabled, true);
      assert.equal(state.store.config.danmaku.enabled, true);
    });
  });

  test("其余字段在开关时保持不变", async () => {
    await withPlugin(async ({ tool, state }) => {
      await tool.execute({ action: "on", roomId: 1234, blockKeywords: ["广告"] });
      const saved = state.store.config.danmaku;
      assert.equal(saved.enabled, true);
      assert.equal(saved.roomId, 1234);
      assert.deepEqual(saved.blockKeywords, ["广告"]);
    });
  });

  test("持久化失败时走不到重建分支（结构性约束）", () => {
    // live 为空时测试没法真的造出一个弹幕桥，这里退一步锁住源码顺序：
    // 在 danmaku 工具的 if (touched) 块里，persistConfig 必须排在 wireInteraction 之前。
    const src = fs.readFileSync(path.join(PLUGIN_ROOT, "index.cjs"), "utf8");
    const persistAt = src.indexOf("persistConfig(patch);");
    const rebuildAt = src.indexOf("inter = wireInteraction(live.app);");
    assert.ok(persistAt > 0 && rebuildAt > 0, "应当能定位到写入与重建两处代码");
    assert.ok(persistAt < rebuildAt, "先落盘成功再重建，失败时抛错就中断在这之前");
  });
});
