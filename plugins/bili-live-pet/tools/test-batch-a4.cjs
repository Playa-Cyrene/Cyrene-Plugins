"use strict";

/**
 * 批 A.4 的回归测试。
 *
 * 1. restart 的异步续体：在 await stopLive() 期间插件被 unregister / abort 之后，
 *    续体不许再把服务、HTTP 监听或弹幕运行时拉起来。
 * 2. 互动引擎的 GC：每个 Map 按自己实际生效的冷却 / 去重窗口保留记录，
 *    配置动态变化时也不会提前删掉还该生效的记录。
 *
 * 只用 Node 内置模块。跑法：node --test tools/test-batch-a4.cjs
 */

const { test, describe, afterEach } = require("node:test");
const assert = require("node:assert/strict");

const { createInteraction } = require("../server/interact.cjs");
const PLUGIN = require("../index.cjs");

/* ---------------------------------------------------------- 通用工具 */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/* ---------------------------------------------------------- A4-1 */

/** 一台可以卡住 close() 的假服务；listen 立即成功，不占端口 */
function makeFakeServerFactory() {
  const log = {
    apps: [],
    closeCount: 0,
    /** 让 close() 停在这里，测试借此制造「restart 正卡在 await stopLive」 */
    closeGate: null,
    /** close() 刚被调用时通知测试 */
    onCloseStart: null,
  };

  const factory = (options) => {
    const app = {
      config: { port: options.port },
      state: {},
      hub: { size: 0, broadcast() {} },
      async listen() {},
      async close() {
        log.closeCount += 1;
        if (log.onCloseStart) log.onCloseStart();
        if (log.closeGate) await log.closeGate.promise;
      },
    };
    log.apps.push(app);
    return app;
  };

  return { log, factory };
}

/** 假的弹幕桥，只记录有没有被重新拉起、有没有停掉 */
function makeFakeBridgeFactory() {
  const log = { started: 0, stopped: 0 };
  const factory = () => {
    log.started += 1;
    return {
      stop() {
        log.stopped += 1;
      },
    };
  };
  return { log, factory };
}

function makePluginCtx(options = {}) {
  const port = options.port || 18890;
  const state = {
    store: {
      config: {
        port,
        autoStart: false,
        danmaku: options.danmaku || { enabled: false, roomId: 0, blockKeywords: [] },
        ai: { enabled: false, llm: {}, tts: {}, reply: {} },
      },
    },
  };

  const disposeFns = [];
  const ctx = {
    tools: [],
    storage: {
      get: (key) => state.store[key],
      set: () => {},
    },
    registerTool(tool) {
      ctx.tools.push(tool);
    },
    registerPromptProvider() {},
    onDispose(fn) {
      disposeFns.push(fn);
    },
    disposeFns,
    log() {},
    signal: { aborted: false },
  };

  return { ctx, state };
}

function startTool(ctx) {
  const tool = ctx.tools.find((t) => t.id === "bili-live-pet_start");
  assert.ok(tool, "应当注册了 bili-live-pet_start");
  return tool;
}

async function cleanupPlugin() {
  PLUGIN.__test.setServerFactory(null);
  PLUGIN.__test.setDanmakuFactory(null);
  await PLUGIN.unregister();
}

describe("批 A.4 · restart 的异步续体（index.cjs）", () => {
  // 断言失败也要把服务停掉，避免污染后面的用例
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("正常 restart：先停后起，服务重新可用", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 18891 });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    const first = await tool.execute({ action: "start" });
    assert.match(first, /直播挂件已启动/);
    assert.equal(log.apps.length, 1);
    assert.ok(PLUGIN.__test.getRuntime().live, "start 之后服务应当在运行");

    const restarted = await tool.execute({ action: "restart" });
    assert.match(restarted, /直播挂件已启动/);
    assert.equal(log.apps.length, 2, "restart 应当重新创建一份服务");
    assert.equal(log.closeCount, 1, "旧服务应当被关掉");
    assert.ok(PLUGIN.__test.getRuntime().live, "restart 之后服务应当在运行");

    await cleanupPlugin();
  });

  test("restart 等待 stopLive 时 unregister：不得再启动，也不得报成功", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 18892 });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    await tool.execute({ action: "start" });

    const entered = deferred();
    const gate = deferred();
    log.onCloseStart = () => entered.resolve();
    log.closeGate = gate;

    const restartPromise = tool.execute({ action: "restart" });
    await entered.promise; // 此刻停在 await had.app.close()

    await PLUGIN.unregister(); // 宿主停用插件，会话失效

    gate.resolve();
    const text = await restartPromise;

    assert.doesNotMatch(text, /直播挂件已启动/, "停用后的 restart 不能报启动成功");
    assert.match(text, /取消|没有留在运行状态/);
    assert.equal(log.apps.length, 1, "停用之后不得再创建服务");

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.live, null, "停用之后不得留下正在运行的服务");
    assert.equal(runtime.starting, null, "不得遗留未完成的启动任务");

    await cleanupPlugin();
  });

  test("restart 等待期间 abort：不得再启动", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 18893 });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    await tool.execute({ action: "start" });

    const entered = deferred();
    const gate = deferred();
    log.onCloseStart = () => entered.resolve();
    log.closeGate = gate;

    const restartPromise = tool.execute({ action: "restart" });
    await entered.promise;

    ctx.signal.aborted = true; // 宿主在 await 期间取消

    gate.resolve();
    const text = await restartPromise;

    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.match(text, /取消|没有留在运行状态/);
    assert.equal(log.apps.length, 1, "abort 之后不得再创建服务");
    assert.equal(PLUGIN.__test.getRuntime().live, null);

    await cleanupPlugin();
  });

  test("旧会话失效后，新会话正常启动不受影响", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const firstSession = makePluginCtx({ port: 18894 });
    await PLUGIN.register(firstSession.ctx);
    const firstTool = startTool(firstSession.ctx);

    await firstTool.execute({ action: "start" });

    const entered = deferred();
    const gate = deferred();
    log.onCloseStart = () => entered.resolve();
    log.closeGate = gate;

    const restartPromise = firstTool.execute({ action: "restart" });
    await entered.promise;

    await PLUGIN.unregister(); // 旧会话失效

    const secondSession = makePluginCtx({ port: 18895 });
    await PLUGIN.register(secondSession.ctx); // 新会话启用（autoStart 关）

    gate.resolve();
    const oldText = await restartPromise;
    assert.doesNotMatch(oldText, /直播挂件已启动/, "旧会话的续体不许接管新会话");
    assert.equal(log.apps.length, 1, "旧续体不得创建服务");

    const secondTool = startTool(secondSession.ctx);
    const newText = await secondTool.execute({ action: "start" });
    assert.match(newText, /直播挂件已启动/, "新会话应当能正常启动");
    assert.equal(log.apps.length, 2);
    assert.ok(PLUGIN.__test.getRuntime().live);

    await cleanupPlugin();
  });

  test("停用后的 restart 不得遗留新的弹幕运行时", async () => {
    const { log, factory } = makeFakeServerFactory();
    const bridges = makeFakeBridgeFactory();
    PLUGIN.__test.setServerFactory(factory);
    PLUGIN.__test.setDanmakuFactory(bridges.factory);

    const { ctx } = makePluginCtx({
      port: 18896,
      danmaku: { enabled: true, roomId: 1234, blockKeywords: [] },
    });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    await tool.execute({ action: "start" });
    assert.equal(bridges.log.started, 1, "首次启动应当接上弹幕桥");

    const entered = deferred();
    const gate = deferred();
    log.onCloseStart = () => entered.resolve();
    log.closeGate = gate;

    const restartPromise = tool.execute({ action: "restart" });
    await entered.promise;

    await PLUGIN.unregister();
    gate.resolve();
    const text = await restartPromise;

    assert.match(text, /取消|没有留在运行状态/);
    assert.equal(bridges.log.started, 1, "停用后不得再拉起新的弹幕桥");
    assert.equal(bridges.log.stopped, 1, "已有弹幕桥应当在 stop 时被停掉");
    assert.equal(PLUGIN.__test.getRuntime().bridge, null);

    await cleanupPlugin();
  });

  test("停用后旧工具闭包再调用 restart：不启动、不报成功", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 18897 });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    await tool.execute({ action: "start" });
    await PLUGIN.unregister();

    const text = await tool.execute({ action: "restart" });
    assert.match(text, /没有启用|取消/);
    assert.equal(log.apps.length, 1, "旧闭包不得再启动服务");

    await cleanupPlugin();
  });
});

/* ---------------------------------------------------------- A4-2 */

/** 可控时钟；gcIntervalMs=0，测试手动触发 GC */
function makeEngine(danmaku = {}) {
  let current = 10_000_000_000;
  const clock = {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };

  const engine = createInteraction({
    danmaku,
    emit() {},
    now: clock.now,
    gcIntervalMs: 0,
  });

  return { engine, clock };
}

describe("批 A.4 · 互动引擎 GC 窗口（interact.cjs）", () => {
  test("默认窗口下正常过期", () => {
    const { engine, clock } = makeEngine();

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "第一条" });
    assert.deepEqual(engine.__test.mapSizes(), { userSayAt: 1, textAt: 1, giftAt: 0 });

    // 默认 userCooldownSec=20，dedupeWindowSec=8
    clock.advance(21_000);
    engine.__test.collectGarbage();

    assert.deepEqual(engine.__test.mapSizes(), { userSayAt: 0, textAt: 0, giftAt: 0 });
  });

  test("userCooldownSec=1800 时，十分钟之后记录仍然有效", () => {
    const { engine, clock } = makeEngine({ userCooldownSec: 1800, dedupeWindowSec: 1, minGapMs: 0 });

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "第一条" });
    clock.advance(600_000);
    engine.__test.collectGarbage();

    assert.equal(engine.__test.mapSizes().userSayAt, 1, "1800 秒窗口内不得删除观众冷却记录");

    const again = engine.handleDanmaku({ uid: "u1", user: "观众A", text: "换一句话" });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "cooldown", "十分钟后仍应命中观众冷却");
  });

  test("dedupeWindowSec=1800 时，十分钟之后记录仍然有效", () => {
    const { engine, clock } = makeEngine({ userCooldownSec: 1, dedupeWindowSec: 1800, minGapMs: 0 });

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "复读内容" });
    clock.advance(600_000);
    engine.__test.collectGarbage();

    assert.equal(engine.__test.mapSizes().textAt, 1, "1800 秒去重窗口内不得删除文本记录");

    // 换个人说同一句，仍然算复读
    const again = engine.handleDanmaku({ uid: "u2", user: "观众B", text: "复读内容" });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "dedupe", "十分钟后仍应命中去重");
  });

  test("两项都设 3600 时按配置窗口保留，超过窗口才清理", () => {
    const { engine, clock } = makeEngine({ userCooldownSec: 3600, dedupeWindowSec: 3600, minGapMs: 0 });

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "同一句" });

    clock.advance(600_000);
    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().userSayAt, 1);
    assert.equal(engine.__test.mapSizes().textAt, 1);

    clock.advance(3_000_001); // 累计超过 3600 秒
    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().userSayAt, 0);
    assert.equal(engine.__test.mapSizes().textAt, 0);
  });

  test("不同 Map 的窗口互不错误影响", () => {
    const { engine, clock } = makeEngine({ userCooldownSec: 1800, dedupeWindowSec: 60, minGapMs: 0 });

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "同一句" });

    clock.advance(600_000);
    engine.__test.collectGarbage();

    assert.equal(engine.__test.mapSizes().userSayAt, 1, "观众冷却窗口长，记录应当保留");
    assert.equal(engine.__test.mapSizes().textAt, 0, "去重窗口短，文本记录应当清掉");
  });

  test("礼物冷却用 gift.userCooldownSec，不与弹幕冷却共用窗口", () => {
    const { engine, clock } = makeEngine({
      userCooldownSec: 1,
      dedupeWindowSec: 1,
      gift: { userCooldownSec: 1800, thanks: false },
    });

    engine.handleGift({ uid: "g1", user: "观众A", giftName: "礼物", price: 1, num: 1 });

    clock.advance(600_000);
    engine.__test.collectGarbage();

    assert.equal(engine.__test.mapSizes().giftAt, 1, "礼物窗口 1800 秒，记录不得提前删除");
    const again = engine.handleGift({ uid: "g1", user: "观众A", giftName: "礼物", price: 1, num: 1 });
    assert.equal(again.ok, false);
    assert.equal(again.reason, "cooldown");
  });

  test("配置动态延长时，已有记录不会提前失效", () => {
    const { engine, clock } = makeEngine({ userCooldownSec: 30, dedupeWindowSec: 30, minGapMs: 0 });

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "同一句" });

    clock.advance(60_000); // 已经超过最初 30 秒
    engine.config.userCooldownSec = 1800;
    engine.config.dedupeWindowSec = 1800;

    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().userSayAt, 1, "窗口延长后记录不得被提前删除");
    assert.equal(engine.__test.mapSizes().textAt, 1, "窗口延长后记录不得被提前删除");

    const again = engine.handleDanmaku({ uid: "u1", user: "观众A", text: "换一句" });
    assert.equal(again.reason, "cooldown");
  });

  test("配置缩短时，不产生无限期保留", () => {
    const { engine, clock } = makeEngine({ userCooldownSec: 3600, dedupeWindowSec: 3600, minGapMs: 0 });

    engine.handleDanmaku({ uid: "u1", user: "观众A", text: "同一句" });

    clock.advance(120_000);
    engine.config.userCooldownSec = 10;
    engine.config.dedupeWindowSec = 10;

    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().userSayAt, 0, "窗口缩短后旧记录应当被清掉");
    assert.equal(engine.__test.mapSizes().textAt, 0, "窗口缩短后旧记录应当被清掉");
  });

  test("GC 定时器在 stop 时被正确清理", () => {
    const engine = createInteraction({ danmaku: {}, emit() {} });

    assert.equal(engine.__test.hasTimer(), true, "默认应当启动 GC 定时器");
    engine.stop();
    assert.equal(engine.__test.hasTimer(), false, "stop 之后定时器必须清掉");

    // 幂等：重复 stop 不应当抛错，也不应当重新建定时器
    engine.stop();
    assert.equal(engine.__test.hasTimer(), false);
  });
});
