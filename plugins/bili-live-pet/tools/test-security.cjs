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
const { deepMerge, buildNextConfig } = require("../server/config-guard.cjs");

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
