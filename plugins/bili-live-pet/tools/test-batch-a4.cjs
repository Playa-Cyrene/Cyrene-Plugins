"use strict";

/**
 * 批 A.4 / A4.1 的回归测试。
 *
 * 1. restart 的异步续体：在 await stopLive() 期间插件被 unregister / abort 之后，
 *    续体不许再把服务、HTTP 监听或弹幕运行时拉起来。
 * 2. 跨会话服务所有权：live / starting 都带会话身份，旧会话的服务不会被新会话
 *    当成自己的，迟到 dispose 也关不掉新服务。
 * 3. open() 的会话归属：地址只从本次启动的服务派生，不回读模块级 live / cfg。
 * 4. 互动引擎的 GC：每个 Map 按自己实际生效的冷却 / 去重窗口保留记录。
 *
 * 只用 Node 内置模块。跑法：node --test tools/test-batch-a4.cjs
 */

const { test, describe, afterEach, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { createInteraction } = require("../server/interact.cjs");
const { createServer: createRealServer } = require("../server/app.cjs");
const net = require("node:net");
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

/** 让出一轮事件循环，等别人的续体推进 */
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitUntil(predicate, label = "条件") {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`等待${label}超时`);
}

/* ---------------------------------------------------------- A4-1 */

/**
 * 一台可以卡住 listen / close 的假服务。
 *
 * listen 立即成功、不占端口；把 Deferred push 进 listenGates 就能把某一次启动
 * 停在 await 里，closeGate 同理用来卡住停服务。
 *
 * close 的三态分得很清，绝不把「调用过」当成「关掉了」：
 *   closeCalled   close() 被调用
 *   closeSettled  close() 正常 resolve
 *   closeRejected close() 抛错
 */
const activeFakes = [];

function makeFakeServerFactory() {
  const log = {
    apps: [],
    closeCount: 0,
    listenCount: 0,
    /** close() 停在这里（全局共用；单个 app 也可以用 app.gate） */
    closeGate: null,
    /** close() 刚被调用时通知测试 */
    onCloseStart: null,
    /** 按顺序消费：第 N 次 listen 等第 N 个 gate */
    listenGates: [],
    /** listen() 刚被调用时通知测试 */
    onListenStart: null,
    /** 把还挂着的 gate 全放行，避免 cleanup 自己卡死 */
    releaseAll() {
      for (const gate of log.listenGates) gate.resolve();
      log.listenGates.length = 0;
      if (log.closeGate) log.closeGate.resolve();
      for (const app of log.apps) {
        if (app.gate) app.gate.resolve();
      }
    },
  };

  const factory = (options) => {
    const app = {
      config: { port: options.port },
      state: {},
      hub: { size: 0, broadcast() {} },
      closeCalled: 0,
      closeSettled: 0,
      closeRejected: 0,
      closeError: null,
      /** 只卡这一个 app 的 close */
      gate: null,
      /** 设了就让 close() 抛这个错 */
      failWith: null,
      async listen() {
        log.listenCount += 1;
        if (log.onListenStart) log.onListenStart(app, log.listenCount);
        const gate = log.listenGates.shift();
        if (gate) await gate.promise;
      },
      async close() {
        app.closeCalled += 1;
        log.closeCount += 1;
        if (log.onCloseStart) log.onCloseStart(app);
        const gate = app.gate || log.closeGate;
        if (gate) await gate.promise;
        if (app.failWith) {
          app.closeRejected += 1;
          app.closeError = app.failWith;
          throw app.failWith;
        }
        app.closeSettled += 1;
      },
    };
    log.apps.push(app);
    return app;
  };

  activeFakes.push(log);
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
        ai: options.ai || { enabled: false, llm: {}, tts: {}, reply: {} },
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

/** 测试用等待上限：真的等几毫秒就够，不必陪生产值一起等 */
const TEST_UNREG_WAIT_MS = 50;
const TEST_CLOSE_WAIT_MS = 50;

PLUGIN.__test.setWaitMs({ unregister: TEST_UNREG_WAIT_MS, closeSettle: TEST_CLOSE_WAIT_MS });

async function cleanupPlugin() {
  // 先把测试留下的 gate 放行，否则 cleanup 会陪它一起卡住
  for (const log of activeFakes.splice(0)) log.releaseAll();
  await tick();

  // 两次：第一次可能还在等退场任务收尾，第二次兜底把残留清干净
  await PLUGIN.unregister();
  await PLUGIN.unregister();

  // 失败记录会留在 unclosed 里，跨用例必须清掉
  PLUGIN.__test.reset();
  PLUGIN.__test.setServerFactory(null);
  PLUGIN.__test.setDanmakuFactory(null);
  PLUGIN.__test.setWaitMs({ unregister: TEST_UNREG_WAIT_MS, closeSettle: TEST_CLOSE_WAIT_MS });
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

/* ---------------------------------------------------------- A4.1 所有权 */

describe("批 A4.1 · 跨会话服务所有权（index.cjs）", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("同一会话多次 start：复用自己那份 live", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 19301 });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    const first = await tool.execute({ action: "start" });
    const second = await tool.execute({ action: "start" });

    assert.match(first, /直播挂件已启动/);
    assert.match(second, /直播挂件已启动/);
    assert.equal(log.apps.length, 1, "同一会话不该多建服务");
    assert.equal(log.closeCount, 0, "也不该关掉自己那份");
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19301);

    await cleanupPlugin();
  });

  test("旧会话已有 live，直接 register 新会话：新会话不得复用旧服务", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const first = makePluginCtx({ port: 19302 });
    await PLUGIN.register(first.ctx);
    await startTool(first.ctx).execute({ action: "start" });
    assert.equal(log.apps.length, 1);

    // 关键：不调 unregister，直接换会话
    const second = makePluginCtx({ port: 19303 });
    await PLUGIN.register(second.ctx);

    const text = await startTool(second.ctx).execute({ action: "start" });
    assert.match(text, /直播挂件已启动/);
    assert.equal(log.apps.length, 2, "新会话应当有自己的服务");

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.live.port, 19303, "live 必须指向新会话的服务");
    assert.equal(log.apps[0].closeSettled, 1, "旧服务必须被停掉");
    assert.equal(log.apps[1].closeSettled, 0, "新服务不能被关");

    await cleanupPlugin();
  });

  test("新会话启动后，旧会话迟到的 unregister 不得关掉新 live", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const first = makePluginCtx({ port: 19304 });
    await PLUGIN.register(first.ctx);
    const oldSession = PLUGIN.__test.getSession();
    await startTool(first.ctx).execute({ action: "start" });

    const second = makePluginCtx({ port: 19305 });
    await PLUGIN.register(second.ctx);
    await startTool(second.ctx).execute({ action: "start" });

    const newLive = PLUGIN.__test.getRuntime().live;
    assert.equal(newLive.port, 19305);

    await PLUGIN.unregister(oldSession); // 旧会话迟到的 dispose

    assert.equal(PLUGIN.__test.getRuntime().live, newLive, "新 live 不能被旧 dispose 摘掉");
    assert.equal(newLive.app.closeSettled, 0, "新服务也不能被关");
    assert.equal(log.apps.length, 2);

    await cleanupPlugin();
  });

  test("旧会话启动未完成时 register 新会话：旧启动不得覆盖新 live", async () => {
    const { log, factory } = makeFakeServerFactory();
    const gate = deferred();
    log.listenGates.push(gate);
    PLUGIN.__test.setServerFactory(factory);

    const first = makePluginCtx({ port: 19306 });
    await PLUGIN.register(first.ctx);
    const pendingStart = startTool(first.ctx).execute({ action: "start" });
    await waitUntil(() => log.listenCount === 1, "旧会话进入 listen");

    const second = makePluginCtx({ port: 19307 });
    await PLUGIN.register(second.ctx);

    gate.resolve();
    const firstText = await pendingStart;

    assert.doesNotMatch(firstText, /直播挂件已启动/, "旧启动不该报成功");
    assert.equal(log.apps.length, 1, "旧启动应该被取消，不留服务");
    assert.equal(log.apps[0].closeSettled, 1, "半成品监听要自己收掉");
    assert.equal(PLUGIN.__test.getRuntime().live, null, "旧启动不得占用 live");

    const secondText = await startTool(second.ctx).execute({ action: "start" });
    assert.match(secondText, /直播挂件已启动/);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19307);

    await cleanupPlugin();
  });

  test("旧会话停止与新会话启动交错：不会同时存在两份服务", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const first = makePluginCtx({ port: 19308 });
    await PLUGIN.register(first.ctx);
    await startTool(first.ctx).execute({ action: "start" });
    assert.equal(log.apps.length, 1);

    // 让旧服务的 close 停在中间：退场还没结束
    const closeGate = deferred();
    log.closeGate = closeGate;

    const second = makePluginCtx({ port: 19309 });
    await PLUGIN.register(second.ctx); // 触发 retire，卡在 close

    const startPromise = startTool(second.ctx).execute({ action: "start" });
    await tick();
    await tick();
    assert.equal(log.apps.length, 1, "旧服务退场期间不得先建新监听");

    closeGate.resolve();
    const text = await startPromise;

    assert.match(text, /直播挂件已启动/);
    assert.equal(log.apps.length, 2);
    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(log.apps[1].closeSettled, 0);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19309);

    await cleanupPlugin();
  });

  test("正常 register → start → restart → unregister 全链路仍然通过", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 19310 });
    await PLUGIN.register(ctx);
    const tool = startTool(ctx);

    assert.match(await tool.execute({ action: "start" }), /直播挂件已启动/);
    assert.match(await tool.execute({ action: "restart" }), /直播挂件已启动/);
    assert.equal(log.apps.length, 2);
    assert.equal(log.closeCount, 1);

    await PLUGIN.unregister();

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.live, null);
    assert.equal(runtime.starting, null);
    assert.equal(runtime.startingSession, null);
    assert.equal(log.apps[1].closeSettled, 1, "最后一份服务也要关掉");

    await cleanupPlugin();
  });

  test("重复 unregister 幂等", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 19311 });
    await PLUGIN.register(ctx);
    await startTool(ctx).execute({ action: "start" });

    await PLUGIN.unregister();
    await PLUGIN.unregister();
    await PLUGIN.unregister();

    assert.equal(log.apps.length, 1);
    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(PLUGIN.__test.getRuntime().live, null);

    await cleanupPlugin();
  });

  test("启动失败时返回失败文案，不谎报已启动", async () => {
    PLUGIN.__test.setServerFactory(() => ({
      config: { port: 19312 },
      state: {},
      hub: { size: 0, broadcast() {} },
      async listen() {
        throw new Error("boom");
      },
      async close() {},
    }));

    const { ctx } = makePluginCtx({ port: 19312 });
    await PLUGIN.register(ctx);
    const text = await startTool(ctx).execute({ action: "start" });

    assert.match(text, /起不来/);
    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.equal(PLUGIN.__test.getRuntime().live, null);

    await cleanupPlugin();
  });
});

/* ---------------------------------------------------------- A4.1 open() */

describe("批 A4.1 · open() 的会话归属（index.cjs）", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("正常 open：返回本次启动的地址", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const { ctx } = makePluginCtx({ port: 19321 });
    await PLUGIN.register(ctx);

    const url = await PLUGIN.open();

    assert.equal(url, "http://127.0.0.1:19321/");
    assert.equal(log.apps.length, 1);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19321);

    await cleanupPlugin();
  });

  test("未注册时 open：返回 null，不起服务", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const url = await PLUGIN.open();

    assert.equal(url, null);
    assert.equal(log.apps.length, 0);

    await cleanupPlugin();
  });

  test("open 卡在 listen 时被停用并换会话：不返回新会话地址", async () => {
    const { log, factory } = makeFakeServerFactory();
    const gate = deferred();
    log.listenGates.push(gate);
    PLUGIN.__test.setServerFactory(factory);

    const first = makePluginCtx({ port: 19322 });
    await PLUGIN.register(first.ctx);

    const openPromise = PLUGIN.open();
    await waitUntil(() => log.listenCount === 1, "open 进入 listen");

    // 停用旧会话：它会等这次 listen 收尾，所以不 await
    const unregisterPromise = PLUGIN.unregister();

    const second = makePluginCtx({ port: 19323 });
    await PLUGIN.register(second.ctx);
    const startPromise = startTool(second.ctx).execute({ action: "start" });

    gate.resolve();
    await unregisterPromise;

    const url = await openPromise;
    const startText = await startPromise;

    assert.equal(url, null, "旧 open 不得返回任何地址，更不能是新会话的");
    assert.match(startText, /直播挂件已启动/);

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.live.port, 19323, "新会话的服务要保持可用");
    assert.equal(runtime.live.app.closeSettled, 0, "新服务不能被旧 open 关掉");
    assert.equal(log.apps.length, 2, "只该有两份：旧半成品 + 新服务");

    await cleanupPlugin();
  });
});

/* ---------------------------------------------------------- A4.2 退场队列 */

describe("批 A4.2 · 退场队列与未确认关闭（index.cjs）", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("连续 register：A 未关完前不许建新监听，放行后才起 C", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19401 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });
    assert.equal(log.apps.length, 1);
    assert.equal(log.listenCount, 1);

    const gate = deferred();
    log.apps[0].gate = gate;

    const B = makePluginCtx({ port: 19402 });
    await PLUGIN.register(B.ctx);
    const C = makePluginCtx({ port: 19403 });
    await PLUGIN.register(C.ctx);

    const startPromise = startTool(C.ctx).execute({ action: "start" });
    for (let i = 0; i < 6; i += 1) await tick();

    // A 的 close 还挂在 gate 上：一个都不能多
    assert.equal(log.apps.length, 1, "A 未关闭前不得创建第二个 server");
    assert.equal(log.listenCount, 1, "A 未关闭前不得进入 listen");
    assert.equal(log.apps[0].closeCalled, 1);
    assert.equal(log.apps[0].closeSettled, 0, "A 的 close 仍未完成");
    assert.equal(log.apps[0].closeRejected, 0);

    const blocked = PLUGIN.__test.getRuntime();
    assert.deepEqual(
      blocked.unclosed.map((e) => e.state),
      ["closing"],
      "A 应当挂在未确认关闭名单里",
    );

    gate.resolve();
    const text = await startPromise;

    assert.match(text, /直播挂件已启动/);
    assert.equal(log.apps.length, 2, "放行后 C 才能建自己的服务");
    assert.equal(log.listenCount, 2);
    assert.equal(log.apps[0].closeSettled, 1, "A 必须先确认关闭");
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19403, "最终只有 C 的 live");
  });

  test("close reject：B 不得建新监听，A 仍被追踪", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19411 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    log.apps[0].failWith = new Error("close boom");

    const B = makePluginCtx({ port: 19412 });
    await PLUGIN.register(B.ctx);
    for (let i = 0; i < 6; i += 1) await tick();

    assert.equal(log.apps[0].closeCalled, 1);
    assert.equal(log.apps[0].closeRejected, 1, "close 确实失败了");
    assert.equal(log.apps[0].closeSettled, 0, "失败不能算关闭成功");

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.unclosed.length, 1, "失败的 app 必须留在追踪里");
    assert.equal(runtime.unclosed[0].state, "failed");
    assert.ok(runtime.unclosed[0].error, "失败原因要留着");
    assert.equal(runtime.unclosed[0].port, 19411);

    const text = await startTool(B.ctx).execute({ action: "start" });

    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.equal(log.listenCount, 1, "旧监听未确认关闭时不得起新监听");
    assert.equal(log.apps.length, 1, "不得创建新 server");
    assert.equal(PLUGIN.__test.getRuntime().live, null);
  });

  test("close 永久 pending：unregister 有上限，B 仍被阻断", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19421 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    const never = deferred();
    log.apps[0].gate = never;

    const startedAt = Date.now();
    await PLUGIN.unregister();
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed < 1000, `unregister 应当在上限内返回，实际 ${elapsed}ms`);
    assert.equal(log.apps[0].closeCalled, 1);
    assert.equal(log.apps[0].closeSettled, 0, "超时不等于关闭成功");

    const afterUnreg = PLUGIN.__test.getRuntime();
    assert.equal(afterUnreg.unclosed.length, 1, "超时后仍要留着追踪");
    assert.equal(afterUnreg.unclosed[0].state, "closing");
    assert.equal(afterUnreg.live, null);

    const B = makePluginCtx({ port: 19422 });
    await PLUGIN.register(B.ctx);
    const text = await startTool(B.ctx).execute({ action: "start" });

    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.equal(log.listenCount, 1, "旧监听还挂着，不得起新监听");
    assert.equal(log.apps.length, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 1, "B 不得绕过旧资源");
  });

  test("close 后续完成：B 才能正常启动", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19431 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    const gate = deferred();
    log.apps[0].gate = gate;
    await PLUGIN.unregister();

    const B = makePluginCtx({ port: 19432 });
    await PLUGIN.register(B.ctx);
    assert.doesNotMatch(
      await startTool(B.ctx).execute({ action: "start" }),
      /直播挂件已启动/,
      "A 还没关完时 B 不能起",
    );

    gate.resolve();
    for (let i = 0; i < 6; i += 1) await tick();

    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    const text = await startTool(B.ctx).execute({ action: "start" });
    assert.match(text, /直播挂件已启动/);
    assert.equal(log.apps.length, 2);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19432);
  });

  test("连续三次退场：每个旧服务都关完才允许最终会话启动", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19441 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    // A 的 close 卡住，同时连续换两个会话，再换第四个来启动
    const gate = deferred();
    log.apps[0].gate = gate;

    const B = makePluginCtx({ port: 19442 });
    await PLUGIN.register(B.ctx);
    const C = makePluginCtx({ port: 19443 });
    await PLUGIN.register(C.ctx);
    const D = makePluginCtx({ port: 19444 });
    await PLUGIN.register(D.ctx);

    const startPromise = startTool(D.ctx).execute({ action: "start" });
    for (let i = 0; i < 8; i += 1) await tick();

    assert.equal(log.apps.length, 1, "A 没关完，谁都不能建");
    assert.equal(log.listenCount, 1);
    assert.equal(log.apps[0].closeSettled, 0);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 1);

    gate.resolve();
    const text = await startPromise;

    assert.match(text, /直播挂件已启动/);
    assert.equal(log.apps[0].closeSettled, 1, "A 必须确认关闭");
    assert.equal(log.apps.length, 2);
    assert.equal(log.listenCount, 2);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19444, "只有 D 的 live");
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);
  });

  test("关服务失败时不得打印「已停止」", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const lines = [];
    const A = makePluginCtx({ port: 19451 });
    A.ctx.log = (...a) => lines.push(a.join(" "));
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    log.apps[0].failWith = new Error("close boom");
    const B = makePluginCtx({ port: 19452 });
    // 关闭发生在 B 的上下文里，日志从 currentCtx 走，两个都要接
    B.ctx.log = (...a) => lines.push(a.join(" "));
    await PLUGIN.register(B.ctx);
    for (let i = 0; i < 6; i += 1) await tick();

    const joined = lines.join("\n");
    assert.match(joined, /关闭服务失败/, "失败要有明确日志");
    assert.doesNotMatch(joined, /挂件服务已停止/, "失败时不能打成功日志");
  });
});

/* ---------------------------------------------------------- A4.2.1 边界 */

describe("批 A4.2.1 · 统一退场与半成品追踪（index.cjs）", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("旧会话 unregister 遇到 pending close：有上限，不解除阻断", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19501 });
    await PLUGIN.register(A.ctx);
    const oldSession = PLUGIN.__test.getSession();
    await startTool(A.ctx).execute({ action: "start" });

    const never = deferred();
    log.apps[0].gate = never;

    // 换成新会话，让 A 变成「旧会话」
    const B = makePluginCtx({ port: 19502 });
    await PLUGIN.register(B.ctx);

    const startedAt = Date.now();
    await PLUGIN.unregister(oldSession); // 旧会话迟到的 dispose
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed < 1000, `旧会话 unregister 应当在上限内返回，实际 ${elapsed}ms`);
    assert.equal(log.apps[0].closeCalled, 1);
    assert.equal(log.apps[0].closeSettled, 0, "超时不等于关闭成功");

    const after = PLUGIN.__test.getRuntime();
    assert.equal(after.unclosed.length, 1, "超时后仍要留着追踪");
    assert.equal(after.unclosed[0].state, "closing");
    assert.equal(after.live, null);

    // 新会话补一次 start：旧资源没确认关闭，照样不许起
    const text = await startTool(B.ctx).execute({ action: "start" });
    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.equal(log.listenCount, 1, "旧监听还挂着，不得起新监听");
    assert.equal(log.apps.length, 1);
  });

  test("旧会话 unregister 遇到 pending starting：有上限且不影响新会话", async () => {
    const { log, factory } = makeFakeServerFactory();
    const startGate = deferred();
    log.listenGates.push(startGate);
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19511 });
    await PLUGIN.register(A.ctx);
    const oldSession = PLUGIN.__test.getSession();
    const pendingStart = startTool(A.ctx).execute({ action: "start" });
    await waitUntil(() => log.listenCount === 1, "旧会话进入 listen");

    // 换会话，A 变成旧会话
    const B = makePluginCtx({ port: 19512 });
    await PLUGIN.register(B.ctx);

    const startedAt = Date.now();
    await PLUGIN.unregister(oldSession);
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed < 1000, `旧会话 unregister 应当在上限内返回，实际 ${elapsed}ms`);

    // 放行旧的 listen：旧启动必须自己被取消，不能占用新会话
    startGate.resolve();
    const oldText = await pendingStart;
    assert.doesNotMatch(oldText, /直播挂件已启动/);
    assert.equal(log.apps.length, 1, "旧启动不得留下服务");
    assert.equal(log.apps[0].closeSettled, 1, "半成品要被确认关掉");
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    // 新会话不受旧会话迟到的 dispose 影响
    const text = await startTool(B.ctx).execute({ action: "start" });
    assert.match(text, /直播挂件已启动/);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19512);
  });

  test("启动中途取消：半成品 close reject 仍被追踪并阻断后续启动", async () => {
    const { log, factory } = makeFakeServerFactory();
    const startGate = deferred();
    log.listenGates.push(startGate);
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19521 });
    await PLUGIN.register(A.ctx);
    const pendingStart = startTool(A.ctx).execute({ action: "start" });
    await waitUntil(() => log.listenCount === 1, "A 进入 listen");

    // 这个半成品的 close 会失败
    log.apps[0].failWith = new Error("orphan close boom");

    const B = makePluginCtx({ port: 19522 });
    await PLUGIN.register(B.ctx);

    startGate.resolve();
    const oldText = await pendingStart;
    assert.doesNotMatch(oldText, /直播挂件已启动/);

    for (let i = 0; i < 6; i += 1) await tick();

    assert.equal(log.apps[0].closeCalled, 1);
    assert.equal(log.apps[0].closeRejected, 1, "半成品的 close 确实失败了");
    assert.equal(log.apps[0].closeSettled, 0);

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.unclosed.length, 1, "失败的半成品必须留在追踪里");
    assert.equal(runtime.unclosed[0].state, "failed");
    assert.equal(runtime.unclosed[0].port, 19521, "端口要能定位到它");

    const text = await startTool(B.ctx).execute({ action: "start" });
    assert.doesNotMatch(text, /直播挂件已启动/, "旧的半成品没关掉，新启动必须被挡住");
    assert.equal(log.listenCount, 1);
    assert.equal(log.apps.length, 1);
  });

  test("接线失败：已 listen 的半成品走统一追踪关掉", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);
    PLUGIN.__test.setDanmakuFactory(() => {
      throw new Error("bridge boom");
    });

    // 开了弹幕，wireDanmaku 才会真的去建桥并抛错
    const A = makePluginCtx({
      port: 19531,
      danmaku: { enabled: true, roomId: 1234, blockKeywords: [] },
    });
    await PLUGIN.register(A.ctx);

    const text = await startTool(A.ctx).execute({ action: "start" });

    assert.match(text, /起不来/);
    assert.doesNotMatch(text, /直播挂件已启动/);

    assert.equal(log.apps.length, 1);
    assert.equal(log.listenCount, 1);
    assert.equal(log.apps[0].closeCalled, 1, "接线失败也要把半成品关掉");
    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(log.apps[0].closeRejected, 0);
    assert.equal(PLUGIN.__test.getRuntime().live, null);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0, "关干净就该解除阻断");
  });

  test("接线失败且半成品 close reject：一样留在追踪里", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);
    PLUGIN.__test.setDanmakuFactory(() => {
      throw new Error("bridge boom");
    });

    const A = makePluginCtx({
      port: 19541,
      danmaku: { enabled: true, roomId: 1234, blockKeywords: [] },
    });
    await PLUGIN.register(A.ctx);

    // 让这次创建的 app 的 close 失败
    const originalFactory = factory;
    let madeApp = null;
    PLUGIN.__test.setServerFactory((options) => {
      madeApp = originalFactory(options);
      madeApp.failWith = new Error("orphan close boom");
      return madeApp;
    });

    const text = await startTool(A.ctx).execute({ action: "start" });
    assert.match(text, /起不来/);
    assert.equal(madeApp.closeRejected, 1);

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.unclosed.length, 1);
    assert.equal(runtime.unclosed[0].state, "failed");
    assert.equal(runtime.unclosed[0].port, 19541);
  });

  test("真正的多服务退场：A→B→C→D 逐个确认关闭", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19551 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });
    assert.equal(log.apps.length, 1);
    assert.equal(log.listenCount, 1);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19551);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    // ---- A 的 close 卡住，B 起不来
    const gateA = deferred();
    log.apps[0].gate = gateA;

    const B = makePluginCtx({ port: 19552 });
    await PLUGIN.register(B.ctx);
    assert.doesNotMatch(
      await startTool(B.ctx).execute({ action: "start" }),
      /直播挂件已启动/,
      "A 没关完，B 不能起",
    );
    assert.equal(log.apps.length, 1);
    assert.equal(log.listenCount, 1);
    assert.equal(log.apps[0].closeCalled, 1);
    assert.equal(log.apps[0].closeSettled, 0);
    assert.equal(log.apps[0].closeRejected, 0);
    assert.equal(PLUGIN.__test.getRuntime().live, null);
    assert.deepEqual(PLUGIN.__test.getRuntime().unclosed.map((e) => e.state), ["closing"]);

    gateA.resolve();
    for (let i = 0; i < 6; i += 1) await tick();
    assert.equal(log.apps[0].closeSettled, 1, "A 必须确认关闭");
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    // ---- B 建起来
    assert.match(await startTool(B.ctx).execute({ action: "start" }), /直播挂件已启动/);
    assert.equal(log.apps.length, 2);
    assert.equal(log.listenCount, 2);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19552);

    // ---- B 的 close 卡住，C 起不来
    const gateB = deferred();
    log.apps[1].gate = gateB;

    const C = makePluginCtx({ port: 19553 });
    await PLUGIN.register(C.ctx);
    assert.doesNotMatch(
      await startTool(C.ctx).execute({ action: "start" }),
      /直播挂件已启动/,
      "B 没关完，C 不能起",
    );
    assert.equal(log.apps.length, 2);
    assert.equal(log.listenCount, 2);
    assert.equal(log.apps[1].closeCalled, 1);
    assert.equal(log.apps[1].closeSettled, 0);
    assert.equal(log.apps[0].closeSettled, 1, "A 保持已关闭");
    assert.deepEqual(PLUGIN.__test.getRuntime().unclosed.map((e) => e.state), ["closing"]);

    gateB.resolve();
    for (let i = 0; i < 6; i += 1) await tick();
    assert.equal(log.apps[1].closeSettled, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    // ---- C 建起来
    assert.match(await startTool(C.ctx).execute({ action: "start" }), /直播挂件已启动/);
    assert.equal(log.apps.length, 3);
    assert.equal(log.listenCount, 3);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19553);

    // ---- C 的 close 卡住，D 起不来
    const gateC = deferred();
    log.apps[2].gate = gateC;

    const D = makePluginCtx({ port: 19554 });
    await PLUGIN.register(D.ctx);
    assert.doesNotMatch(
      await startTool(D.ctx).execute({ action: "start" }),
      /直播挂件已启动/,
      "C 没关完，D 不能起",
    );
    assert.equal(log.apps.length, 3);
    assert.equal(log.listenCount, 3);
    assert.equal(log.apps[2].closeCalled, 1);
    assert.equal(log.apps[2].closeSettled, 0);
    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(log.apps[1].closeSettled, 1);
    assert.deepEqual(PLUGIN.__test.getRuntime().unclosed.map((e) => e.state), ["closing"]);

    gateC.resolve();
    for (let i = 0; i < 6; i += 1) await tick();
    assert.equal(log.apps[2].closeSettled, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    // ---- D 最后才起来
    assert.match(await startTool(D.ctx).execute({ action: "start" }), /直播挂件已启动/);
    assert.equal(log.apps.length, 4);
    assert.equal(log.listenCount, 4);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19554);

    // 全程没有任何一次关闭失败，也没有重复关闭同一个 app
    for (const app of log.apps) {
      assert.equal(app.closeRejected, 0);
      assert.ok(app.closeCalled <= 1, `app@${app.config.port} 被重复关闭了`);
    }
    assert.deepEqual(
      log.apps.map((a) => a.closeSettled),
      [1, 1, 1, 0],
      "前三份都确认关闭，最后一份还在跑",
    );
  });
});

/* ---------------------------------------------------------- A4.2.2 幂等与交错 */

describe("批 A4.2.2 · 半成品关闭幂等与交错边界（index.cjs）", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("启动取消且半成品 close 首次 reject：只 close 一次，记录留一条", async () => {
    const { log, factory } = makeFakeServerFactory();
    const gate = deferred();
    log.listenGates.push(gate);
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19601 });
    await PLUGIN.register(A.ctx);
    const pendingStart = startTool(A.ctx).execute({ action: "start" });
    await waitUntil(() => log.listenCount === 1, "A 进入 listen");

    // 这个半成品的 close 会失败
    log.apps[0].failWith = new Error("orphan close boom");

    // 换会话，A 的启动续体恢复时会发现 session 失效
    const B = makePluginCtx({ port: 19602 });
    await PLUGIN.register(B.ctx);

    gate.resolve();
    const oldText = await pendingStart;
    assert.doesNotMatch(oldText, /直播挂件已启动/);

    for (let i = 0; i < 8; i += 1) await tick();

    assert.equal(log.apps.length, 1, "只该有一份半成品");
    assert.equal(log.apps[0].closeCalled, 1, "同一个 app 只发起一次 close");
    assert.equal(log.apps[0].closeRejected, 1, "close 确实失败了");
    assert.equal(log.apps[0].closeSettled, 0, "失败不算关闭成功");

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.unclosed.length, 1, "不能因为重复登记多出记录");
    assert.equal(runtime.unclosed[0].state, "failed");
    assert.equal(runtime.unclosed[0].port, 19601);

    // 后续启动仍然被阻断
    const text = await startTool(B.ctx).execute({ action: "start" });
    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.equal(log.listenCount, 1, "旧监听没确认关掉，不得起新监听");
    assert.equal(log.apps.length, 1);
    assert.equal(PLUGIN.__test.getRuntime().live, null);
  });

  test("启动取消日志抛错时，半成品也不会被关第二次", async () => {
    const { log, factory } = makeFakeServerFactory();
    const gate = deferred();
    log.listenGates.push(gate);
    PLUGIN.__test.setServerFactory(factory);

    // 让「启动已取消」这条日志抛错，逼续体掉进外层 catch
    const A = makePluginCtx({ port: 19611 });
    A.ctx.log = (...a) => {
      if (a.join(" ").includes("启动已取消")) throw new Error("cancel log boom");
    };
    await PLUGIN.register(A.ctx);
    const pendingStart = startTool(A.ctx).execute({ action: "start" });
    await waitUntil(() => log.listenCount === 1, "A 进入 listen");

    const B = makePluginCtx({ port: 19612 });
    B.ctx.log = (...a) => {
      if (a.join(" ").includes("启动已取消")) throw new Error("cancel log boom");
    };
    await PLUGIN.register(B.ctx);

    gate.resolve();
    const oldText = await pendingStart;
    assert.doesNotMatch(oldText, /直播挂件已启动/);

    for (let i = 0; i < 8; i += 1) await tick();

    assert.equal(log.apps[0].closeCalled, 1, "日志抛错也不该触发第二次 close");
    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0, "关干净就该解除阻断");
  });

  test("listen 失败、close 成功：半成品关掉后不阻断后续启动", async () => {
    PLUGIN.__test.setServerFactory((options) => ({
      config: { port: options.port },
      state: {},
      hub: { size: 0, broadcast() {} },
      closeCalled: 0,
      closeSettled: 0,
      async listen() {
        // 端口被占：listenWithFallback 会一直失败到放弃
        const e = new Error("listen boom");
        e.code = "EADDRINUSE";
        throw e;
      },
      async close() {
        this.closeCalled += 1;
        this.closeSettled += 1;
      },
    }));

    const A = makePluginCtx({ port: 19621 });
    await PLUGIN.register(A.ctx);
    const text = await startTool(A.ctx).execute({ action: "start" });

    assert.match(text, /起不来/);
    assert.doesNotMatch(text, /直播挂件已启动/);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0, "close 成功就该解除阻断");
    assert.equal(PLUGIN.__test.getRuntime().live, null);
  });

  test("listen 失败、close reject：半成品留在追踪里并阻断后续启动", async () => {
    const made = [];
    PLUGIN.__test.setServerFactory((options) => {
      const app = {
        config: { port: options.port },
        state: {},
        hub: { size: 0, broadcast() {} },
        closeCalled: 0,
        closeRejected: 0,
        async listen() {
          const e = new Error("listen boom");
          e.code = "EADDRINUSE";
          throw e;
        },
        async close() {
          this.closeCalled += 1;
          this.closeRejected += 1;
          throw new Error("close boom");
        },
      };
      made.push(app);
      return app;
    });

    const A = makePluginCtx({ port: 19631 });
    await PLUGIN.register(A.ctx);
    const text = await startTool(A.ctx).execute({ action: "start" });

    assert.match(text, /起不来/);
    assert.equal(made.length, 1);
    assert.equal(made[0].closeCalled, 1);
    assert.equal(made[0].closeRejected, 1);

    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.unclosed.length, 1, "close 失败要留在追踪里");
    assert.equal(runtime.unclosed[0].state, "failed");
    assert.equal(runtime.live, null);

    // 后续启动被挡住
    const again = await startTool(A.ctx).execute({ action: "start" });
    assert.doesNotMatch(again, /直播挂件已启动/);
  });

  test("A 启动未完成 → B 注册 → A 迟到 unregister → B 启动 → A 启动取消", async () => {
    const { log, factory } = makeFakeServerFactory();
    const gate = deferred();
    log.listenGates.push(gate);
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19641 });
    await PLUGIN.register(A.ctx);
    const aSession = PLUGIN.__test.getSession();
    const aStart = startTool(A.ctx).execute({ action: "start" });
    await waitUntil(() => log.listenCount === 1, "A 进入 listen");

    // B 成为当前会话
    const B = makePluginCtx({ port: 19642 });
    await PLUGIN.register(B.ctx);
    const bSession = PLUGIN.__test.getSession();
    assert.notEqual(aSession, bSession, "B 应当是新会话");

    // A 的旧 unregister 迟到执行（不能 await 太久，它有上限）
    const lateUnregister = PLUGIN.unregister(aSession);
    await tick();

    // A 还在 listen，B 发起 start 必须被挡住
    const bStart = startTool(B.ctx).execute({ action: "start" });
    for (let i = 0; i < 6; i += 1) await tick();
    assert.equal(log.apps.length, 1, "A 的半成品没关掉，B 不得创建服务");
    assert.equal(log.listenCount, 1, "B 不得进入 listen");

    // 放行 A 的 listen：A 的续体应当自己取消
    const aApp = log.apps[0];
    gate.resolve();
    const aText = await aStart;
    assert.doesNotMatch(aText, /直播挂件已启动/, "A 的启动必须被取消");
    await lateUnregister;

    for (let i = 0; i < 8; i += 1) await tick();

    // A 的迟到注销不能清掉 B 的 activeSession
    assert.equal(PLUGIN.__test.getSession(), bSession, "B 的 activeSession 不能被旧注销清掉");
    // A 的半成品被关掉一次，且没动 B 的资源
    assert.equal(aApp.closeCalled, 1, "A 的半成品只关一次");
    assert.equal(aApp.closeSettled, 1, "A 的半成品确认关闭");
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0);

    // A 清理完成后 B 能正常启动（没有死锁）
    const bText = await bStart;
    assert.match(bText, /直播挂件已启动/);
    assert.equal(log.apps.length, 2, "只多出 B 自己那一份");
    assert.equal(log.listenCount, 2);
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19642);
  });
});

/* ---------------------------------------------------------- A4.2.3 真实服务 */

/** 占住一段连续端口，返回 { base, blockers }；找不到就换一段再试 */
async function occupyConsecutivePorts(count) {
  for (let round = 0; round < 20; round += 1) {
    const base = 20000 + Math.floor(Math.random() * 20000);
    const blockers = [];
    let ok = true;
    for (let i = 0; i < count; i += 1) {
      const s = net.createServer(() => {});
      try {
        await new Promise((resolve, reject) => {
          s.once("error", reject);
          s.listen(base + i, "127.0.0.1", () => {
            s.removeListener("error", reject);
            resolve();
          });
        });
        blockers.push(s);
      } catch {
        ok = false;
        try {
          s.close();
        } catch {
          /* 忽略 */
        }
        break;
      }
    }
    if (ok && blockers.length === count) return { base, blockers };
    for (const b of blockers) {
      await new Promise((r) => b.close(r));
    }
  }
  throw new Error("找不到连续空闲端口，无法构造端口耗尽场景");
}

async function closeAll(servers) {
  for (const s of servers) {
    await new Promise((r) => s.close(r));
  }
}

describe("批 A4.2.3 · 真实 HTTP server 的监听与关闭（app.cjs）", () => {
  test("连续十几个端口都被占：listen 失败不累积 listening 监听器，close 后无残留", async () => {
    const { base, blockers } = await occupyConsecutivePorts(12);
    const app = createRealServer({ port: base });
    const baseline = app.server.listenerCount("listening");

    try {
      const codes = [];
      for (let i = 0; i < 12; i += 1) {
        app.config.port = base + i;
        try {
          await app.listen();
          codes.push("OK");
        } catch (e) {
          codes.push(e.code);
        }
        // 每一次失败都必须把自己的 listening 监听摘掉，回到基线
        assert.equal(
          app.server.listenerCount("listening"),
          baseline,
          `第 ${i + 1} 次失败后 listening 监听器不该增长`,
        );
        assert.equal(app.server.listenerCount("error"), 0, "error 监听也不该残留");
      }

      assert.deepEqual(codes, new Array(12).fill("EADDRINUSE"), "12 次都该是端口占用");
      assert.equal(app.server.listening, false, "始终没有真监听起来");

      await app.close();
      assert.equal(app.server.listening, false, "close 之后没有监听残留");
    } finally {
      await closeAll(blockers);
    }
  });

  test("从未 listen 成功就 close：按已关闭处理，不留监听", async () => {
    const app = createRealServer({ port: 0 });
    assert.equal(app.server.listening, false);

    await app.close();

    assert.equal(app.server.listening, false, "空壳服务 close 之后仍是未监听");
    assert.equal(app.server.listenerCount("listening"), 1, "只剩 Node 自己的内部监听");
  });

  test("端口占用后换一个端口，同一个 server 实例还能正常起来再关掉", async () => {
    const { base, blockers } = await occupyConsecutivePorts(1);
    const app = createRealServer({ port: base });

    try {
      await assert.rejects(() => app.listen(), (e) => e.code === "EADDRINUSE");
      assert.equal(app.server.listening, false);

      app.config.port = 0; // 让系统分配，避免再撞车
      const cfg = await app.listen();
      assert.equal(app.server.listening, true);
      assert.ok(cfg.port > 0);

      await app.close();
      assert.equal(app.server.listening, false);
    } finally {
      await closeAll(blockers);
    }
  });
});

describe("批 A4.2.3 · failed 记录的显式重试（index.cjs）", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("重试成功会替换旧的 entry.done，随后新启动不再被挡", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19651 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    // 第一次退场失败
    log.apps[0].failWith = new Error("close boom");
    const B = makePluginCtx({ port: 19652 });
    await PLUGIN.register(B.ctx);
    for (let i = 0; i < 8; i += 1) await tick();

    assert.equal(log.apps[0].closeRejected, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed[0].state, "failed");

    // 第二次启动会显式重试一次，这次让它成功
    log.apps[0].failWith = null;
    const text = await startTool(B.ctx).execute({ action: "start" });

    assert.match(text, /直播挂件已启动/, "重试成功后应当能起来");
    assert.equal(log.apps[0].closeCalled, 2, "一次首次关闭 + 一次显式重试");
    assert.equal(log.apps[0].closeRejected, 1, "失败历史不该被抹掉");
    assert.equal(log.apps[0].closeSettled, 1);
    assert.equal(PLUGIN.__test.getRuntime().unclosed.length, 0, "重试成功后解除阻断");
    assert.equal(PLUGIN.__test.getRuntime().live.port, 19652);
  });

  test("重试仍失败时 entry.done 被替换，记录继续挡着", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const A = makePluginCtx({ port: 19661 });
    await PLUGIN.register(A.ctx);
    await startTool(A.ctx).execute({ action: "start" });

    log.apps[0].failWith = new Error("close boom");
    const B = makePluginCtx({ port: 19662 });
    await PLUGIN.register(B.ctx);
    for (let i = 0; i < 8; i += 1) await tick();
    assert.equal(log.apps[0].closeRejected, 1);

    // 再启动两次，每次都重试一次、每次都失败
    for (let round = 0; round < 2; round += 1) {
      const text = await startTool(B.ctx).execute({ action: "start" });
      assert.doesNotMatch(text, /直播挂件已启动/);
    }

    assert.equal(log.apps[0].closeCalled, 3, "首次 + 两次显式重试");
    assert.equal(log.apps[0].closeRejected, 3);
    const runtime = PLUGIN.__test.getRuntime();
    assert.equal(runtime.unclosed.length, 1, "失败记录始终只有一条");
    assert.equal(runtime.unclosed[0].state, "failed");
    assert.equal(runtime.live, null);
  });
});

/* ---------------------------------------------------------- A4-2 GC */

/**
 * 可控时钟；gcIntervalMs=0，测试手动触发 GC。
 *
 * 注意：这里测的是「同一个 interaction 实例上就地改 cfg」时的 GC 行为。
 * 生产路径里改弹幕配置会走 applySettingsFromPanel → rewireRuntime，
 * 先 teardownWired() 再新建一个 interaction，旧 Map 直接随实例丢弃。
 * 所以这组用例证明的是 GC 读取的是实时配置，不代表生产配置更新会保留旧记录。
 */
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

  test("giftAt 窗口动态延长：已有礼物记录不提前失效", () => {
    const { engine, clock } = makeEngine({
      userCooldownSec: 1,
      dedupeWindowSec: 1,
      gift: { userCooldownSec: 30, thanks: false },
    });

    engine.handleGift({ uid: "g1", user: "观众A", giftName: "礼物", price: 1, num: 1 });
    assert.equal(engine.__test.mapSizes().giftAt, 1);

    clock.advance(60_000); // 已经超过最初 30 秒
    engine.config.gift.userCooldownSec = 1800;

    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().giftAt, 1, "窗口延长后礼物记录不得被提前删除");

    clock.advance(1_800_001); // 超过新的 1800 秒
    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().giftAt, 0, "超过新窗口后应当被清掉");
  });

  test("giftAt 窗口动态缩短：旧记录不会无限期保留", () => {
    const { engine, clock } = makeEngine({
      userCooldownSec: 1,
      dedupeWindowSec: 1,
      gift: { userCooldownSec: 3600, thanks: false },
    });

    engine.handleGift({ uid: "g1", user: "观众A", giftName: "礼物", price: 1, num: 1 });

    clock.advance(120_000);
    engine.config.gift.userCooldownSec = 10;

    engine.__test.collectGarbage();
    assert.equal(engine.__test.mapSizes().giftAt, 0, "窗口缩短后旧礼物记录应当被清掉");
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

/* ---------------------------------------------------------- A4.2.4 工具 */

/** 找一个当前空着的端口 */
async function freePort() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

/** 这个端口现在能不能绑上：能绑上就说明没人在听 */
function canBind(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
  });
}

/** 真的发一次 HTTP 请求，拿状态码 —— 「在监听」不能只看 listen 返回值 */
function httpStatus(url) {
  const http = require("node:http");
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once("error", reject);
    req.setTimeout(3000, () => req.destroy(new Error("http timeout")));
  });
}

/**
 * A4.2.4 · startLive 的 epoch 捕获时机。
 *
 * 缺陷形状：epoch 在 settleClosing / retireTail 这些 await **之后**才读，
 * 等待期间 stopLive 把 epoch 推上去，恢复后读到的就是新值，基线被重置，
 * 后面的 `epoch !== session.epoch` 永远相等 → 取消失效、服务照样起来。
 */
describe("批 A4.2.4 · startLive 的 epoch 捕获时机", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  test("启动卡在 settleClosing 时被 stop：不建服务、不监听、不留 starting", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);
    PLUGIN.__test.setWaitMs({ unregister: TEST_UNREG_WAIT_MS, closeSettle: 800 });

    const port = await freePort();
    const { ctx } = makePluginCtx({ port });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();

    // 先有一份服务，再用一个卡住的 close 让它进入「关闭中」
    const first = await PLUGIN.__test.startLive(session);
    assert.ok(first, "第一份服务应当起来");
    assert.equal(log.listenCount, 1);

    const gate = deferred();
    log.closeGate = gate;
    const stopping = PLUGIN.__test.stopLive(session);
    await waitUntil(() => PLUGIN.__test.getRuntime().unclosed.length === 1, "进入关闭中");

    // 从这里起换成真实构造器：被取消的启动一旦建服务就会被计数
    let created = 0;
    PLUGIN.__test.setServerFactory((options) => {
      created += 1;
      return createRealServer(options);
    });

    const canceledStart = PLUGIN.__test.startLive(session);
    await tick(); // 让它停在 settleClosing 的 await 上

    // 关键动作：等待期间 stop
    const canceling = PLUGIN.__test.stopLive(session);

    log.closeGate = null; // 只放行这一次，别把后面的 close 也卡住
    gate.resolve();
    await stopping;
    await canceling;

    const out = await canceledStart;
    assert.equal(out, null, "被取消的启动必须返回 null");
    assert.equal(created, 0, "取消之后不该创建 HTTP 服务");
    assert.equal(PLUGIN.__test.getRuntime().starting, null, "starting 必须清空");
    assert.equal(await canBind(port), true, "端口上不该有监听");
  });

  test("启动卡在 retireTail 时被 stop：不建服务、旧启动也不 listen", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);

    const port = await freePort();
    const { ctx } = makePluginCtx({ port });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();

    // 用 listen gate 把一次启动卡住：后面 retireTail 会 await 它
    const listenGate = deferred();
    log.listenGates.push(listenGate);
    const gatedStart = PLUGIN.__test.startLive(session);
    await waitUntil(() => !!PLUGIN.__test.getRuntime().starting, "启动进入 listen");

    // 这个会话退场：stopLive 会 await 那条挂着的启动 → retireTail 一直 pending
    const retire = PLUGIN.__test.retireSession(session);
    await tick();

    let created = 0;
    PLUGIN.__test.setServerFactory((options) => {
      created += 1;
      return createRealServer(options);
    });

    const canceledStart = PLUGIN.__test.startLive(session);
    await tick(); // 此刻应当停在 await retireTail
    assert.equal(created, 0, "还没过 retireTail 就不该建服务");

    // 关键动作：等待期间 stop。这里不能 await —— stopLive 会等那条挂着的启动，
    // 直接 await 就把自己锁在 listenGate 前面了
    const canceling = PLUGIN.__test.stopLive(session);

    listenGate.resolve();
    await canceling;
    await retire;
    const gated = await gatedStart;
    const out = await canceledStart;

    assert.equal(gated, null, "被取消的旧启动也不能把服务留下");
    assert.equal(out, null, "被取消的启动必须返回 null");
    assert.equal(created, 0, "取消之后不该创建 HTTP 服务");
    assert.equal(PLUGIN.__test.getRuntime().starting, null, "starting 必须清空");
    assert.equal(await canBind(port), true, "端口上不该有监听");
  });

  test("同 session 合法并发启动仍然复用同一份真实服务", async () => {
    const port = await freePort();
    const { ctx } = makePluginCtx({ port });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();

    const [a, b] = await Promise.all([
      PLUGIN.__test.startLive(session),
      PLUGIN.__test.startLive(session),
    ]);

    assert.ok(a, "并发启动应当拿到服务");
    assert.equal(a, b, "同 session 并发启动必须复用同一份");

    // 真的在监听：能收到 HTTP 响应，不只是 listening 标志位
    assert.equal(a.app.server.listening, true, "服务必须真的在监听");
    assert.equal(await httpStatus(`http://127.0.0.1:${a.port}/`), 200, "端口上要能真的取到页面");

    await PLUGIN.__test.stopLive(session);
    assert.equal(await canBind(a.port), true, "关掉之后端口应当可以重新绑定");
  });

  test("旧 session 的取消不影响新 session 启动", async () => {
    const port1 = await freePort();
    const { ctx: ctx1 } = makePluginCtx({ port: port1 });
    await PLUGIN.register(ctx1);
    const oldSession = PLUGIN.__test.getSession();

    const first = await PLUGIN.__test.startLive(oldSession);
    assert.equal(first.app.server.listening, true, "旧会话的服务要先真的起来");

    const port2 = await freePort();
    const { ctx: ctx2 } = makePluginCtx({ port: port2 });
    await PLUGIN.register(ctx2); // 旧会话作废，退场排队
    const newSession = PLUGIN.__test.getSession();
    assert.notEqual(oldSession, newSession, "应当换成了新会话");

    const second = await PLUGIN.__test.startLive(newSession);
    assert.ok(second, "新会话必须能起来");
    assert.equal(second.session, newSession);
    assert.equal(second.app.server.listening, true, "新服务必须真的在监听");

    // 旧会话再被停一次：epoch 只会动它自己
    await PLUGIN.__test.stopLive(oldSession);

    assert.equal(PLUGIN.__test.getRuntime().live, second, "旧会话的 stop 不该关掉新服务");
    assert.equal(second.app.server.listening, true, "新服务必须还在监听");
    assert.equal(await httpStatus(`http://127.0.0.1:${second.port}/`), 200, "新服务仍然可访问");
  });
});

/**
 * A4.2.4 · 安装子进程的会话生命周期。
 *
 * 缺陷形状：execFile 的句柄被丢掉，unregister 既取消不了也等不到；
 * 子进程可能在停用之后继续写场景配置，再回报一次安装成功。
 *
 * 这里用真实子进程（node -e），不是「已经完成的 Promise 假实现」。
 */
describe("批 A4.2.4 · 安装子进程归会话管", () => {
  /** 本轮起过的所有真实子进程，收尾时兜底杀干净，免得把测试进程拖住 */
  const spawned = [];

  /** 用真实 node 子进程顶替安装脚本；argv 不影响，只看生命周期 */
  function spawnScript(script) {
    return (file, argv, options, cb) => {
      const child = require("node:child_process").execFile(
        process.execPath,
        ["-e", script],
        options,
        (err, stdout, stderr) => cb(err, stdout, stderr),
      );
      spawned.push(child);
      return child;
    };
  }

  function installTool(ctx) {
    const tool = ctx.tools.find((t) => t.id === "bili-live-pet_install");
    assert.ok(tool, "应当注册了 installer 工具");
    return tool;
  }

  /**
   * 子进程是不是真的停了。
   *
   * 被 kill 掉的进程 exitCode 是 null、signalCode 才有值（Windows 上是 SIGTERM），
   * 所以不能只看 exitCode —— 那会把「被信号终止」误判成「还活着」。
   */
  function hasExited(child) {
    return child.exitCode !== null || child.signalCode !== null;
  }

  afterEach(async () => {
    // 先兜底杀掉还没退出的子进程，再走常规清理
    for (const child of spawned.splice(0)) {
      if (child && child.exitCode === null && !child.killed) {
        try {
          child.kill();
        } catch {
          /* 已经退出 */
        }
      }
    }
    PLUGIN.__test.setExecFile(null);
    PLUGIN.__test.setInstallWaitMs(5000);
    await cleanupPlugin();
  });

  test("正常安装仍能成功：真实子进程退出、句柄清零", async () => {
    const { ctx } = makePluginCtx({ port: 19301 });
    await PLUGIN.register(ctx);
    const tool = installTool(ctx);

    PLUGIN.__test.setExecFile(spawnScript('console.log("写入完成: C:/fake/collection.json"); process.exit(0);'));

    const out = await tool.execute({ url: "http://127.0.0.1:8848/", name: "测试源" });

    assert.match(out, /已把它写进直播姬的场景配置/);
    assert.match(out, /写入完成/);
    assert.equal(spawned.length, 1, "应当只起了一个子进程");
    assert.equal(spawned[0].exitCode, 0, "子进程应当正常退出");
    assert.deepEqual(PLUGIN.__test.getInstallState(), { installs: 0, children: 0 }, "句柄与任务都要释放");
  });

  test("安装中 unregister：子进程真的退出、结果报取消、不报安装成功", async () => {
    const { ctx } = makePluginCtx({ port: 19311 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    // 一直不写配置，就挂着
    PLUGIN.__test.setExecFile(spawnScript("setTimeout(() => {}, 60000);"));

    const executing = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "子进程句柄已登记");

    const child = spawned[0];
    assert.equal(hasExited(child), false, "此刻子进程还活着");

    const t0 = Date.now();
    await PLUGIN.unregister();
    const elapsed = Date.now() - t0;

    assert.equal(hasExited(child), true, "unregister 返回前子进程必须已经退出");
    assert.equal(PLUGIN.__test.getInstallState(session).children, 0, "句柄必须摘干净");
    assert.equal(PLUGIN.__test.getInstallState(session).installs, 0, "任务必须摘干净");
    assert.ok(elapsed < 3000, `取消不该拖满上限，实际 ${elapsed}ms`);

    const out = await executing;
    assert.match(out, /安装已取消/);
    // 真实子进程被 kill 时既没打印「准备写入」也没留终止标记，
    // 父进程拿不到任何证据说它没写，所以只能是「不知道」
    assert.match(out, /写入状态未知/);
    assert.doesNotMatch(out, /场景配置没有被这次安装改动/);
    assert.doesNotMatch(out, /已把它写进直播姬的场景配置/, "取消绝不能报安装成功");
  });

  test("已经写过场景配置后被取消：明确说清副作用不可回滚", async () => {
    const { ctx } = makePluginCtx({ port: 19321 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    // 先打印「写入完成」，然后继续挂着不退出
    PLUGIN.__test.setExecFile(
      spawnScript('console.log("写入完成: C:/fake/collection.json"); setTimeout(() => {}, 60000);'),
    );

    const executing = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "子进程句柄已登记");
    await new Promise((resolve) => setTimeout(resolve, 250)); // 等 stdout 真的出来

    await PLUGIN.unregister();

    const out = await executing;
    assert.match(out, /安装已取消/);
    assert.match(out, /已经把场景配置写进去了/, "不可逆的外部写入必须说清楚");
    assert.match(out, /不会自动回滚/);
    assert.doesNotMatch(out, /场景配置没有被这次安装改动/, "不能虚报「什么都没写」");
  });

  test("子进程异常退出：报失败、句柄照样释放", async () => {
    const { ctx } = makePluginCtx({ port: 19331 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setExecFile(spawnScript('console.error("写配置失败: 找不到场景集合"); process.exit(1);'));

    const out = await tool.execute({});

    assert.match(out, /装进直播姬失败/);
    assert.match(out, /写配置失败/);
    assert.equal(spawned[0].exitCode, 1, "子进程应当以 1 退出");
    assert.equal(PLUGIN.__test.getInstallState(session).installs, 0);
    assert.equal(PLUGIN.__test.getInstallState(session).children, 0);
  });

  test("旧会话的取消只杀自己的子进程，不影响新会话的安装", async () => {
    const { ctx: ctx1 } = makePluginCtx({ port: 19341 });
    await PLUGIN.register(ctx1);
    const oldSession = PLUGIN.__test.getSession();
    const tool1 = installTool(ctx1);

    PLUGIN.__test.setExecFile(spawnScript("setTimeout(() => {}, 60000);"));
    const oldRun = tool1.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(oldSession).children === 1, "旧会话子进程已起");
    const oldChild = spawned[0];

    // 先把旧会话收干净：子进程退出后写锁才释放，新会话才有资格装
    await PLUGIN.unregister(oldSession);
    assert.equal(hasExited(oldChild), true, "旧会话的子进程必须被取消");
    assert.equal(PLUGIN.__test.getInstallLock(), null, "旧任务结束后写锁要放开");

    // 换新会话，新会话自己装一次（这次正常成功）
    const { ctx: ctx2 } = makePluginCtx({ port: 19351 });
    await PLUGIN.register(ctx2);
    const newSession = PLUGIN.__test.getSession();
    const tool2 = installTool(ctx2);

    PLUGIN.__test.setExecFile(spawnScript('console.log("写入完成"); process.exit(0);'));
    const newOut = await tool2.execute({});
    const newChild = spawned[1];

    assert.match(newOut, /已把它写进直播姬的场景配置/);
    assert.equal(newChild.exitCode, 0, "新会话的安装应当正常完成");

    // 旧会话再迟到一次 dispose：只能收它自己那一份，不能碰新会话的子进程
    await PLUGIN.unregister(oldSession);

    assert.equal(PLUGIN.__test.getInstallState(oldSession).children, 0, "旧会话句柄要清空");
    assert.equal(newChild.exitCode, 0, "新会话的子进程不得被误杀");
    assert.equal(PLUGIN.__test.getInstallState(newSession).children, 0, "新会话本来就没有残留");

    const oldOut = await oldRun;
    assert.match(oldOut, /安装已取消/);
  });
});

/**
 * A4.2.5 · 安装任务停用缺陷。
 *
 * 覆盖三块：
 *   1. 子进程不响应 kill 时，取消超时不能被当成「停用成功」
 *   2. 工具调用自己要有上限，超时后如实回报、后台继续跟踪
 *   3. 写入状态三态与同步 callback 的句柄登记边界
 *
 * 真实进程部分用真 node 子进程；「不响应 kill」这种在 Windows 上没法靠真进程
 * 稳定复现，用受控 fake child 测状态机，下面每个用例会注明用的是哪一种。
 */
describe("批 A4.2.5 · 安装任务停用与取消超时", () => {
  const { EventEmitter } = require("node:events");
  /** 本轮造出来的假子进程，afterEach 统一收掉 */
  const madeChildren = [];

  /**
   * 可控假子进程。
   *
   * ignoreKill=true 时 kill() 只记录调用、不发事件，用来模拟「杀不掉」。
   * finish() 手动制造一次正常退出（exit + close）。
   */
  function makeFakeChild(options = {}) {
    const child = new EventEmitter();
    child.exitCode = options.exitCode === undefined ? null : options.exitCode;
    child.signalCode = options.signalCode === undefined ? null : options.signalCode;
    child.killed = false;
    child.killCalls = 0;
    child.ignoreKill = options.ignoreKill === true;
    child.kill = () => {
      child.killCalls += 1;
      child.killed = true;
      if (child.ignoreKill) return true; // 信号发出去了，进程不理
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      return true;
    };
    child.finish = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit("exit", code, null);
      child.emit("close", code, null);
    };
    madeChildren.push(child);
    return child;
  }

  /** 用假子进程顶替 execFile；给了 callbackArgs 就立刻回调一次 */
  function execWith(child, callbackArgs) {
    return (file, argv, options, cb) => {
      child.__cb = cb;
      if (callbackArgs) cb(...callbackArgs);
      return child;
    };
  }

  /** 带日志捕获的 ctx */
  function makeLoggedCtx(options = {}) {
    const { ctx } = makePluginCtx(options);
    const logs = [];
    ctx.log = (...a) => logs.push(a.join(" "));
    return { ctx, logs };
  }

  function installTool(ctx) {
    const tool = ctx.tools.find((t) => t.id === "bili-live-pet_install");
    assert.ok(tool, "应当注册了 installer 工具");
    return tool;
  }

  afterEach(async () => {
    // 先让所有假子进程退出，免得 cleanup 陪它们等超时
    for (const child of madeChildren.splice(0)) {
      try {
        child.finish(0);
      } catch {
        /* 已经退出了 */
      }
    }
    PLUGIN.__test.setExecFile(null);
    PLUGIN.__test.setInstallWaitMs(5000);
    PLUGIN.__test.setInstallToolWaitMs(45000);
    await cleanupPlugin();
  });

  test("子进程不响应 kill：unregister 超时，不宣告成功停用", async () => {
    const { ctx, logs } = makeLoggedCtx({ port: 19701 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(120);
    const child = makeFakeChild({ ignoreKill: true });
    PLUGIN.__test.setExecFile(execWith(child, [null, "准备写入: X", ""]));

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");

    const t0 = Date.now();
    const out = await PLUGIN.unregister();
    const elapsed = Date.now() - t0;

    // 超时了，但 unregister 必须回得来（有上限）
    assert.ok(elapsed < 2000, `停用不能无限等，实际 ${elapsed}ms`);
    assert.equal(child.killCalls >= 1, true, "取消时确实发过 kill");
    assert.equal(out.installs.ok, false, "必须如实报告未收完");
    assert.equal(out.installs.pending, 1, "还有 1 个任务没结束");
    assert.equal(out.installs.alive, 1, "子进程还活着");

    // 不能被当成「已停用」
    const joined = logs.join("\n");
    assert.match(joined, /停用未完成/, "要明确记录超时");
    assert.match(joined, /还有 1 个没结束/, "要给出未结束的任务数");
    assert.doesNotMatch(joined, /\[bili-live-pet\] 已停用/, "超时不能宣告停用完成");

    // 句柄必须还留在跟踪集合里，不能因为超时就当它没了
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 1, children: 1 });

    running.catch(() => {});
  });

  test("超时后子进程真退出：集合自动清理，工具调用不会再报成功", async () => {
    const { ctx } = makeLoggedCtx({ port: 19711 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(100);
    PLUGIN.__test.setInstallToolWaitMs(100);
    const child = makeFakeChild({ ignoreKill: true });
    PLUGIN.__test.setExecFile(execWith(child, [null, "准备写入: X", ""]));

    const out = await tool.execute({});
    // 工具没有卡死，并且如实说「还没结束」
    assert.match(out, /安装还没有结束/);
    assert.match(out, /无法确认/);
    assert.doesNotMatch(out, /已把它写进直播姬的场景配置/);
    assert.equal(PLUGIN.__test.getInstallTasks(session)[0].waitTimedOut, true, "标记了超时");
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 1, children: 1 });

    // 后来子进程自己退出了
    child.finish(0);
    await waitUntil(() => PLUGIN.__test.getInstallState(session).installs === 0, "任务自动收尾");

    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 });
    // 已经返回的调用不会因为这次退出又冒出一个成功
    assert.match(out, /安装还没有结束/);
  });

  test("工具 execute 在自己的上限到达后返回，不永久挂起", async () => {
    const { ctx } = makeLoggedCtx({ port: 19721 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallToolWaitMs(120);
    // 永不 close、也不响应 kill 的受控替身
    const child = makeFakeChild({ ignoreKill: true });
    PLUGIN.__test.setExecFile(execWith(child));

    const t0 = Date.now();
    const out = await tool.execute({});
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 2000, `工具调用必须在自己的上限内返回，实际 ${elapsed}ms`);
    assert.match(out, /安装还没有结束/);
    assert.match(out, /还在后台跑着/, "要说清后台没被清理");
    assert.match(out, /没有被取消/, "没被杀掉就不能说取消");
    assert.equal(PLUGIN.__test.getInstallState(session).children, 1, "句柄仍受跟踪");
  });

  test("写入状态未知时不得说「没有改动」", async () => {
    const { ctx } = makeLoggedCtx({ port: 19731 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(120);
    // 已经进了写盘阶段（打印过「准备写入」），随后挂住——状态无法确认
    const child = makeFakeChild();
    PLUGIN.__test.setExecFile(execWith(child, [null, "备份: b\n准备写入: X", ""]));

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");

    await PLUGIN.unregister(); // kill 成功，child.finish 会触发
    const out = await running;

    assert.match(out, /安装已取消/);
    assert.match(out, /写入状态未知/, "判不出来就要说不知道");
    assert.doesNotMatch(out, /场景配置没有被这次安装改动/, "不能把未知说成没改动");
  });

  test("没进写盘阶段才允许说「没有改动」", async () => {
    const { ctx } = makeLoggedCtx({ port: 19741 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(120);
    const child = makeFakeChild();
    // 子进程正常退到写盘之前，并留下终止标记：这是唯一能证明「没动原文件」的证据
    PLUGIN.__test.setExecFile(execWith(child, [null, "场景集合: X\n阶段结束: backup", ""]));

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");

    await PLUGIN.unregister();
    const out = await running;

    assert.match(out, /安装已取消/);
    assert.match(out, /场景配置没有被这次安装改动/, "确实没写盘时才这么说");
  });

  test("正常停用会输出停用日志，且不依赖已清空的 currentCtx", async () => {
    const { ctx, logs } = makeLoggedCtx({ port: 19751 });
    await PLUGIN.register(ctx);

    await PLUGIN.unregister();

    const joined = logs.join("\n");
    assert.match(joined, /已停用/, "正常停用必须留痕");
    assert.doesNotMatch(joined, /停用未完成/);
  });

  test("日志回调自己抛错，也不能把 teardown 拖垮", async () => {
    const { ctx } = makeLoggedCtx({ port: 19761 });
    ctx.log = () => {
      throw new Error("log boom");
    };
    await PLUGIN.register(ctx);

    // 不抛就算通过：unregister 内部自己吞掉了日志异常
    await PLUGIN.unregister();
    assert.equal(PLUGIN.__test.getSession(), null, "会话已经收干净");
  });

  test("旧 session 的超时残留不影响新 session", async () => {
    const { ctx: ctx1 } = makeLoggedCtx({ port: 19771 });
    await PLUGIN.register(ctx1);
    const oldSession = PLUGIN.__test.getSession();
    const oldTool = installTool(ctx1);

    PLUGIN.__test.setInstallWaitMs(100);
    const stubborn = makeFakeChild({ ignoreKill: true });
    PLUGIN.__test.setExecFile(execWith(stubborn, [null, "准备写入: X", ""]));

    const oldRun = oldTool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(oldSession).children === 1, "旧会话句柄已登记");

    const oldOut = await PLUGIN.unregister(oldSession); // 换会话前先收旧的
    assert.equal(oldOut.installs.ok, false, "旧会话确实没杀干净");
    assert.equal(PLUGIN.__test.getInstallState(oldSession).installs, 1, "旧任务仍在旧会话名下");

    // 新会话起来，但旧任务的写锁还攥着：这次安装必须被挡住，不能并发写
    const { ctx: ctx2 } = makeLoggedCtx({ port: 19781 });
    await PLUGIN.register(ctx2);
    const newSession = PLUGIN.__test.getSession();
    const newTool = installTool(ctx2);

    const fresh = makeFakeChild();
    let freshSpawned = 0;
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      freshSpawned += 1;
      // 正常路径：callback 异步回来，然后退出
      setImmediate(() => {
        cb(null, "备份: b\n准备写入: X\n写入完成: X\n阶段结束: wrote", "");
        fresh.finish(0);
      });
      return fresh;
    });

    const blockedOut = await newTool.execute({});
    assert.match(blockedOut, /现在还不能安装/, "锁被占着时必须明确拒绝");
    assert.match(blockedOut, /它的子进程还没有退出/, "要说明是谁占着");
    assert.match(blockedOut, /场景配置没有被动过/, "被挡住时确实没写盘");
    assert.equal(freshSpawned, 0, "被挡住时不该 spawn 任何子进程");
    assert.deepEqual(PLUGIN.__test.getInstallState(newSession), { installs: 0, children: 0 });
    assert.equal(PLUGIN.__test.getInstallLock().sessionId, oldSession.id, "锁仍归旧会话的任务");

    // 旧会话那份残留还在，没被新会话的清理顺手带走
    assert.deepEqual(PLUGIN.__test.getInstallState(oldSession), { installs: 1, children: 1 });
    assert.equal(stubborn.killed, true, "旧子进程收到过 kill（只是没响应）");

    // 让旧残留真正退出：锁才该放开
    stubborn.finish(0);
    await waitUntil(() => PLUGIN.__test.getInstallState(oldSession).installs === 0, "旧残留自行收尾");
    assert.deepEqual(PLUGIN.__test.getInstallState(oldSession), { installs: 0, children: 0 });
    assert.equal(PLUGIN.__test.getInstallLock(), null, "子进程真退出后锁必须释放");

    // 锁放开之后，新会话可以正常装了
    const newOut = await newTool.execute({});
    assert.match(newOut, /已把它写进直播姬的场景配置/);
    assert.equal(freshSpawned, 1, "这次才真的 spawn");
    assert.deepEqual(PLUGIN.__test.getInstallState(newSession), { installs: 0, children: 0 });

    oldRun.catch(() => {});
  });

  test("同步 callback + 返回已退出的 child：不泄漏句柄", async () => {
    const { ctx } = makeLoggedCtx({ port: 19791 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    // 极端替身：callback 同步触发，返回的 child 进来时就已经退出了
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      const child = makeFakeChild({ exitCode: 0 });
      cb(null, "准备写入: X\n写入完成: X", "");
      return child;
    });

    const out = await tool.execute({});

    assert.match(out, /已把它写进直播姬的场景配置/);
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 }, "集合必须归零");
    assert.deepEqual(PLUGIN.__test.getInstallTasks(session), []);
  });

  test("同步 callback 且不返回 child：任务照样收干净", async () => {
    const { ctx } = makeLoggedCtx({ port: 19801 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      cb(null, "准备写入: X\n写入完成: X", "");
      return undefined; // 没有句柄
    });

    const out = await tool.execute({});

    assert.match(out, /已把它写进直播姬的场景配置/);
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 });
  });

  test("child 在监听器注册前后退出都能收尾（不重复 resolve）", async () => {
    const { ctx } = makeLoggedCtx({ port: 19811 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    // 监听器注册之后才退出：这是最常见的一条
    const child = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      setImmediate(() => {
        cb(null, "备份: b\n准备写入: X\n写入完成: X", "");
        child.finish(0);
        child.finish(0); // 重复退出也不能让任务二次收尾
      });
      return child;
    });

    const out = await tool.execute({});

    assert.match(out, /已把它写进直播姬的场景配置/);
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 });
    assert.equal(child.killCalls, 0, "正常结束不该动 kill");
  });

  test("execFile 同步抛错：报失败，集合不残留（真实进程派生的入口兜底）", async () => {
    const { ctx } = makeLoggedCtx({ port: 19821 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setExecFile(() => {
      throw new Error("spawn 参数不合法");
    });

    const out = await tool.execute({});

    assert.match(out, /装进直播姬失败/);
    assert.match(out, /spawn 参数不合法/);
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 });
  });
});

/**
 * A4.2.6 · 跨会话写入锁。
 *
 * 安装脚本用固定的 .tmp-cyrene、先读后写再 rename。两个子进程同时跑会互相
 * 覆盖，所以写权必须跨会话互斥。这里用受控 fake 覆盖锁的完整生命周期。
 */
describe("批 A4.2.6 · 跨会话写入锁", () => {
  const { EventEmitter } = require("node:events");
  const madeChildren = [];

  function makeFakeChild(options = {}) {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.killCalls = 0;
    child.ignoreKill = options.ignoreKill === true;
    child.kill = () => {
      child.killCalls += 1;
      child.killed = true;
      if (child.ignoreKill) return true;
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      return true;
    };
    child.finish = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit("exit", code, null);
      child.emit("close", code, null);
    };
    madeChildren.push(child);
    return child;
  }

  function makeLoggedCtx(options = {}) {
    const { ctx } = makePluginCtx(options);
    const logs = [];
    ctx.log = (...a) => logs.push(a.join(" "));
    return { ctx, logs };
  }

  function installTool(ctx) {
    const tool = ctx.tools.find((t) => t.id === "bili-live-pet_install");
    assert.ok(tool, "应当注册了 installer 工具");
    return tool;
  }

  afterEach(async () => {
    for (const child of madeChildren.splice(0)) {
      try {
        child.finish(0);
      } catch {
        /* 已经退出了 */
      }
    }
    PLUGIN.__test.setExecFile(null);
    PLUGIN.__test.setInstallWaitMs(5000);
    PLUGIN.__test.setInstallToolWaitMs(45000);
    await cleanupPlugin();
  });

  test("同一次安装没结束时，第二次安装被挡住且不 spawn", async () => {
    const { ctx } = makeLoggedCtx({ port: 19901 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    const first = makeFakeChild(); // 一直不退
    let spawnCount = 0;
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      spawnCount += 1;
      first.__cb = cb;
      return first;
    });

    const firstRun = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "第一个子进程已起");

    const secondOut = await tool.execute({});
    assert.match(secondOut, /现在还不能安装/, "第二次必须被明确挡住");
    assert.match(secondOut, /场景配置没有被动过/);
    assert.equal(spawnCount, 1, "第二次不该 spawn");
    assert.equal(PLUGIN.__test.getInstallState(session).children, 1, "只有第一个句柄");

    // 第一个正常结束，锁释放
    first.finish(0);
    await waitUntil(() => PLUGIN.__test.getInstallLock() === null, "锁已释放");
    await firstRun;

    // 现在再装就能过了
    const third = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      spawnCount += 1;
      setImmediate(() => {
        cb(null, "备份: b\n准备写入: X\n写入完成: X\n阶段结束: wrote", "");
        third.finish(0);
      });
      return third;
    });
    const thirdOut = await tool.execute({});
    assert.match(thirdOut, /已把它写进直播姬的场景配置/);
    assert.equal(spawnCount, 2, "锁放开后才会再 spawn");
  });

  test("unregister 超时不得释放仍被旧进程占用的锁", async () => {
    const { ctx, logs } = makeLoggedCtx({ port: 19911 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(100);
    const stubborn = makeFakeChild({ ignoreKill: true });
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      stubborn.__cb = cb;
      return stubborn;
    });

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");

    const out = await PLUGIN.unregister(session);
    assert.equal(out.installs.ok, false, "确实没杀干净");

    const lock = PLUGIN.__test.getInstallLock();
    assert.ok(lock, "超时之后锁必须还在");
    assert.equal(lock.sessionId, session.id, "锁仍记在原会话名下");
    assert.match(logs.join("\n"), /停用未完成/);

    // 子进程真退出后，锁才放开
    stubborn.finish(0);
    await waitUntil(() => PLUGIN.__test.getInstallLock() === null, "真正退出后锁释放");
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 });

    running.catch(() => {});
  });

  test("旧会话清理不释放新会话持有的锁", async () => {
    const { ctx: ctx1 } = makeLoggedCtx({ port: 19921 });
    await PLUGIN.register(ctx1);
    const oldSession = PLUGIN.__test.getSession();
    const oldTool = installTool(ctx1);

    PLUGIN.__test.setInstallWaitMs(80);
    const stubborn = makeFakeChild({ ignoreKill: true });
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      stubborn.__cb = cb;
      return stubborn;
    });
    const oldRun = oldTool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(oldSession).children === 1, "旧句柄已登记");
    await PLUGIN.unregister(oldSession); // 超时，锁留着

    // 让旧任务退出、锁释放
    stubborn.finish(0);
    await waitUntil(() => PLUGIN.__test.getInstallLock() === null, "旧锁释放");

    // 新会话拿到锁并一直占着
    const { ctx: ctx2 } = makeLoggedCtx({ port: 19931 });
    await PLUGIN.register(ctx2);
    const newSession = PLUGIN.__test.getSession();
    const newTool = installTool(ctx2);

    const holder = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      holder.__cb = cb;
      return holder;
    });
    const newRun = newTool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(newSession).children === 1, "新句柄已登记");

    // 旧会话再迟到一次：不能把新会话的锁解掉
    await PLUGIN.unregister(oldSession);

    const lock = PLUGIN.__test.getInstallLock();
    assert.ok(lock, "新会话的锁必须还在");
    assert.equal(lock.sessionId, newSession.id, "锁属于新会话");
    assert.equal(PLUGIN.__test.getInstallState(newSession).children, 1, "新子进程没被误杀");

    holder.finish(0);
    await newRun;
    oldRun.catch(() => {});
  });
});

/**
 * A4.2.6 · 写入状态是否可信。
 *
 * 关键区别：「子进程执行了 console.log」和「父进程收到了那几行」是两件事。
 * 这里的 fake 只模拟父进程实际收到的 stdout —— 传空串就等于「一个字节都没收到」，
 * 正好对应「子进程打印了但管道里的数据丢了」那种情形。
 */
describe("批 A4.2.6 · 写入状态可信度", () => {
  const { EventEmitter } = require("node:events");
  const madeChildren = [];

  function makeFakeChild() {
    const child = new EventEmitter();
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.killCalls = 0;
    child.kill = () => {
      child.killCalls += 1;
      child.killed = true;
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
      return true;
    };
    child.finish = (code = 0) => {
      if (child.exitCode !== null) return;
      child.exitCode = code;
      child.emit("exit", code, null);
      child.emit("close", code, null);
    };
    madeChildren.push(child);
    return child;
  }

  function makeLoggedCtx(options = {}) {
    const { ctx } = makePluginCtx(options);
    const logs = [];
    ctx.log = (...a) => logs.push(a.join(" "));
    return { ctx, logs };
  }

  function installTool(ctx) {
    const tool = ctx.tools.find((t) => t.id === "bili-live-pet_install");
    assert.ok(tool, "应当注册了 installer 工具");
    return tool;
  }

  afterEach(async () => {
    for (const child of madeChildren.splice(0)) {
      try {
        child.finish(0);
      } catch {
        /* 已经退出了 */
      }
    }
    PLUGIN.__test.setExecFile(null);
    PLUGIN.__test.setInstallWaitMs(5000);
    await cleanupPlugin();
  });

  test("判定表：只有拿到终止标记才敢说 not-yet", () => {
    const c = PLUGIN.__test.classifyWriteState;

    assert.equal(c("写入完成: X"), "done");
    assert.equal(c("阶段结束: wrote"), "done", "rename 之后退出，即使完成行丢了也是 done");
    assert.equal(c("准备写入: X"), "maybe", "进了写盘阶段、没终止标记：不知道");
    assert.equal(c("阶段结束: backup"), "not-yet", "停在写盘之前，可以证明没写");
    assert.equal(c("阶段结束: read"), "not-yet");
    assert.equal(c("阶段结束: attached"), "not-yet");
    assert.equal(c(""), "unknown", "什么都没收到，不能推断任何事");
    assert.equal(c("场景集合: X"), "unknown", "有输出但没有阶段证据，仍是不知道");
    assert.equal(c("准备写入: X\n阶段结束: writing"), "maybe");
  });

  test("子进程执行了「准备写入」但父进程一个字节都没收到：只能说不知道", async () => {
    const { ctx } = makeLoggedCtx({ port: 19941 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(100);
    const child = makeFakeChild();
    // 子进程实际已经进了写盘阶段，但管道里那几行没送到父进程 → out 为空
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      child.__cb = cb;
      cb(null, "", ""); // ← 父进程什么都没收到
      return child;
    });

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");
    await PLUGIN.unregister(session);
    const out = await running;

    assert.match(out, /安装已取消/);
    assert.match(out, /写入状态未知/, "没有证据就必须说不知道");
    assert.doesNotMatch(out, /场景配置没有被这次安装改动/, "不能把没收到当成没写");
  });

  test("收到「准备写入」但没等到完成标记就被终止：状态未知，不能说已写也不能说没写", async () => {
    const { ctx } = makeLoggedCtx({ port: 19951 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(100);
    const child = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      child.__cb = cb;
      cb(null, "备份: b\n准备写入: X", ""); // 只到准备写入，完成行没送达
      return child;
    });

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");
    await PLUGIN.unregister(session);
    const out = await running;

    assert.match(out, /安装已取消/);
    assert.match(out, /写入状态未知/);
    assert.doesNotMatch(out, /已经把场景配置写进去了/, "没看到完成标记就不能断言已写");
    assert.doesNotMatch(out, /场景配置没有被这次安装改动/, "也不能断言没写");
  });

  test("写盘完成但完成标记没送达：只能是未知，不能当成功", async () => {
    const { ctx } = makeLoggedCtx({ port: 19961 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    const child = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      setImmediate(() => {
        // 已经 rename 成功，但 stdout 只送到了「准备写入」那一行
        cb(null, "备份: b\n准备写入: X", "");
        child.finish(0);
      });
      return child;
    });

    const out = await tool.execute({});

    assert.doesNotMatch(out, /已把它写进直播姬的场景配置/, "没有完成证据不能报成功");
    assert.match(out, /装进直播姬失败|写入状态未知/);
  });

  test("正常写盘完成：done，报成功", async () => {
    const { ctx } = makeLoggedCtx({ port: 19971 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    const child = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      setImmediate(() => {
        cb(null, "备份: b\n准备写入: X\n写入完成: X\n阶段结束: wrote", "");
        child.finish(0);
      });
      return child;
    });

    const out = await tool.execute({});

    assert.match(out, /已把它写进直播姬的场景配置/);
    assert.doesNotMatch(out, /写入状态未知/);
    assert.deepEqual(PLUGIN.__test.getInstallState(session), { installs: 0, children: 0 });
  });

  test("确实没进写盘阶段：有终止标记才报「没有改动」", async () => {
    const { ctx } = makeLoggedCtx({ port: 19981 });
    await PLUGIN.register(ctx);
    const session = PLUGIN.__test.getSession();
    const tool = installTool(ctx);

    PLUGIN.__test.setInstallWaitMs(100);
    const child = makeFakeChild();
    PLUGIN.__test.setExecFile((file, argv, options, cb) => {
      child.__cb = cb;
      cb(null, "场景集合: X\n阶段结束: read", "");
      return child;
    });

    const running = tool.execute({});
    await waitUntil(() => PLUGIN.__test.getInstallState(session).children === 1, "句柄已登记");
    await PLUGIN.unregister(session);
    const out = await running;

    assert.match(out, /安装已取消/);
    assert.match(out, /场景配置没有被这次安装改动/, "有终止标记才敢这么说");
    assert.doesNotMatch(out, /写入状态未知/);
  });
});

/* ---------------------------------------------------------- A4.2.8 */

/**
 * 会话归属与持久化竞态（Codex P1 @ index.cjs:2137）。
 *
 * 竞态时序：
 *   T0  A 是 activeSession，currentCtx = ctxA
 *   T1  宿主停用 A → unregister(A) 走主路径：A.disposed = true，activeSession = null，
 *       然后卡在 await（取消安装子进程 / 等退服队列）
 *   T2  宿主重新启用 → register(B)：因为 activeSession 已被置空，previous 为 null，
 *       B 直接成为当前会话，currentCtx = ctxB，stateOwner = B
 *   T3  A 的 unregister 从 await 恢复
 *   T4  修复前：无条件 recent.length = 0 / startedAt = 0 / currentCtx = null
 *       → B 的持久化上下文被抹掉
 *   T5  用户在 B 里改设置 → persistConfig 看到 currentCtx 为空，静默跳过
 *       storage.set，只在内存改 cfg；重启读回旧值
 *
 * 这些用例全部用可控 Deferred 卡住 A 的 close，把 T2 精确插进 T1/T3 之间。
 */
describe("批 A4.2.8 · 停用期间换会话不得清掉新会话的持久化上下文", () => {
  // 这几个用例要把「新会话注册」精确插进旧会话的 await 窗口里。
  // 等待上限必须足够大，否则慢机器上旧会话会先超时返回、自己把清理做完，
  // 窗口就消失了，用例会变成假通过。
  // cleanupPlugin 每次会把上限重置成 50ms，所以每个用例前都要重新抬起来。
  beforeEach(() => {
    PLUGIN.__test.setWaitMs({ unregister: 2000 });
  });

  afterEach(async () => {
    await cleanupPlugin();
  });

  /** 造一个「停用会卡住」的 A：有 live 服务，close 停在 gate 上 */
  async function setupSessionWithBlockedClose(port = 18901) {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);
    const closeGate = deferred();
    log.closeGate = closeGate;

    const a = makePluginCtx({ port });
    await PLUGIN.register(a.ctx);
    const sessionA = PLUGIN.__test.getSession();
    await PLUGIN.__test.startLive(sessionA);
    assert.ok(PLUGIN.__test.getRuntime().live, "A 应当已经起了服务");

    return { a, sessionA, closeGate };
  }

  test("A 停用卡住期间 register B：A 收尾后 B 仍是当前会话", async () => {
    const { sessionA, closeGate } = await setupSessionWithBlockedClose(18901);

    const pendingA = PLUGIN.unregister(sessionA); // 卡在 close
    await tick();

    const b = makePluginCtx({ port: 18902 });
    await PLUGIN.register(b.ctx); // T2：期间换会话
    const sessionB = PLUGIN.__test.getSession();
    assert.notEqual(sessionB, sessionA, "应当已经是新会话");

    closeGate.resolve(); // T3：放行 A
    await pendingA;

    assert.equal(PLUGIN.__test.getSession(), sessionB, "新会话仍是当前会话");
    assert.equal(
      PLUGIN.__test.getStateOwner(),
      sessionB,
      "currentCtx / recent / startedAt 仍归新会话",
    );
  });

  test("A 收尾之后，新会话改配置仍能写进 storage", async () => {
    const { sessionA, closeGate } = await setupSessionWithBlockedClose(18903);

    const pendingA = PLUGIN.unregister(sessionA);
    await tick();

    const b = makePluginCtx({ port: 18904 });
    await PLUGIN.register(b.ctx);
    const writes = [];
    b.ctx.storage.set = (key, value) => {
      writes.push({ key, value });
    };

    closeGate.resolve();
    await pendingA;

    const out = await PLUGIN.__test.applySettingsFromPanel({ bubbleMs: 4321 });

    assert.equal(writes.length, 1, "storage.set 必须被真正调用，不能被静默跳过");
    assert.equal(writes[0].key, "config");
    assert.equal(writes[0].value.bubbleMs, 4321, "写进存储的是新会话这次改的值");
    assert.match(out.message, /已保存/);
  });

  test("新旧会话复用同一个 ctx 对象：仍按会话身份判断归属", async () => {
    const { log, factory } = makeFakeServerFactory();
    PLUGIN.__test.setServerFactory(factory);
    const closeGate = deferred();
    log.closeGate = closeGate;

    // 同一个 ctx 对象用两次：按 ctx 引用判身份会直接失效
    const shared = makePluginCtx({ port: 18905 });
    await PLUGIN.register(shared.ctx);
    const sessionA = PLUGIN.__test.getSession();
    await PLUGIN.__test.startLive(sessionA);

    const pendingA = PLUGIN.unregister(sessionA);
    await tick();

    await PLUGIN.register(shared.ctx);
    const sessionB = PLUGIN.__test.getSession();
    assert.notEqual(sessionB, sessionA, "同一个 ctx 也是两个会话");
    assert.equal(sessionB.ctx, sessionA.ctx, "ctx 对象确实是同一个");

    closeGate.resolve();
    await pendingA;

    assert.equal(PLUGIN.__test.getSession(), sessionB);
    assert.equal(PLUGIN.__test.getStateOwner(), sessionB, "不能因为 ctx 相同就当成旧会话");
  });

  test("旧会话的收尾迟到两代：不影响后来的会话", async () => {
    const { sessionA, closeGate } = await setupSessionWithBlockedClose(18906);

    const pendingA = PLUGIN.unregister(sessionA);
    await tick();

    // B 注册后立刻停用，但**不 await**：让它和 A 的收尾一起挂在队列上，
    // 这样两份迟到的清理都会落在 C 注册之后。
    const b = makePluginCtx({ port: 18907 });
    await PLUGIN.register(b.ctx);
    const sessionB = PLUGIN.__test.getSession();
    const pendingB = PLUGIN.unregister(sessionB);

    // C 成为当前会话
    const c = makePluginCtx({ port: 18908 });
    await PLUGIN.register(c.ctx);
    const sessionC = PLUGIN.__test.getSession();

    closeGate.resolve();
    await Promise.all([pendingA, pendingB]);

    assert.equal(PLUGIN.__test.getSession(), sessionC, "两代之后的会话仍然有效");
    assert.equal(PLUGIN.__test.getStateOwner(), sessionC, "旧会话不能覆盖两代之后的状态");
  });

  test("连续启停与并发清理：最终归属稳定，最后才真正清空", async () => {
    PLUGIN.__test.setServerFactory(makeFakeServerFactory().factory);

    const sessions = [];
    for (let i = 0; i < 3; i += 1) {
      const p = makePluginCtx({ port: 18910 + i });
      await PLUGIN.register(p.ctx);
      sessions.push(PLUGIN.__test.getSession());
    }
    const last = sessions[sessions.length - 1];

    // 三个旧会话的收尾并发跑：它们都属于 early-return 分支
    await Promise.all(sessions.slice(0, -1).map((s) => PLUGIN.unregister(s)));

    assert.equal(PLUGIN.__test.getSession(), last, "最后一次注册的会话仍然有效");
    assert.equal(PLUGIN.__test.getStateOwner(), last);

    // 只有停用当前会话才会真正清空共享状态
    await PLUGIN.unregister(last);
    assert.equal(PLUGIN.__test.getSession(), null);
    assert.equal(PLUGIN.__test.getStateOwner(), null, "停干净后归属也要清空");
  });
});

/* ---------------------------------------------------------- A4.2.9 */

/**
 * 旧会话弹幕回调的隔离（PR #41 A4.2.8 后续审查）。
 *
 * wireDanmaku 只在 pushRecent 里带了会话守卫；回调后面读的是模块级 inter /
 * aiEngine。旧桥的 message 事件在 stop() 之后仍可能排在事件循环里触发时，
 * 新会话已经注册好了，于是旧事件会打进新会话的互动引擎、AI 与气泡。
 *
 * 用例构造：A 起服务 → 停用 A → B 起服务 → 手动触发 A 的旧桥回调。
 * 断言 B 的互动引擎 / AI / recent 全部没有收到，且 B 自己的事件照常处理。
 */
describe("批 A4.2.9 · 旧会话的弹幕回调不得打到新会话", () => {
  afterEach(async () => {
    await cleanupPlugin();
  });

  const DANMAKU = { enabled: true, roomId: 1001, blockKeywords: [] };

  /** 桥接替身：记下每次创建的 opts；stop 之后回调仍可被测试手动触发 */
  function makeCapturingBridgeFactory() {
    const bridges = [];
    const factory = (opts) => {
      const rec = { opts, stopped: 0 };
      bridges.push(rec);
      return {
        stop() {
          rec.stopped += 1;
        },
      };
    };
    return { bridges, factory };
  }

  function fireAll(rec, prefix) {
    const e = { user: prefix, uid: 1, at: Date.now() };
    rec.opts.onDanmaku({ ...e, text: `${prefix}-danmaku` });
    rec.opts.onGift({ ...e, giftName: `${prefix}-gift`, num: 1, price: 10 });
    rec.opts.onSuperChat({ ...e, text: `${prefix}-sc`, price: 30 });
    rec.opts.onEnter(e);
    rec.opts.onFollow(e);
    rec.opts.onGuard({ ...e, guardLevel: 3, num: 1 });
    rec.opts.onLike(e);
  }

  function spyInteraction(engine) {
    const hits = {
      handleDanmaku: 0,
      handleGift: 0,
      handleSuperChat: 0,
      handleEnter: 0,
      handleGuard: 0,
      handleLike: 0,
    };
    for (const name of Object.keys(hits)) {
      const orig = engine[name].bind(engine);
      engine[name] = (...args) => {
        hits[name] += 1;
        return orig(...args);
      };
    }
    return hits;
  }

  test("A 注销后 B 注册：A 的旧回调不进 B 的互动引擎、不触发 AI、不进 recent；B 自己的事件正常", async () => {
    PLUGIN.__test.setServerFactory(makeFakeServerFactory().factory);
    const capturer = makeCapturingBridgeFactory();
    PLUGIN.__test.setDanmakuFactory(capturer.factory);

    // A：注册并启动
    await PLUGIN.register(makePluginCtx({ port: 18921, danmaku: DANMAKU }).ctx);
    const sessionA = PLUGIN.__test.getSession();
    await PLUGIN.__test.startLive(sessionA);
    assert.equal(capturer.bridges.length, 1, "A 应当建了一条弹幕桥");
    const bridgeA = capturer.bridges[0];

    // 注销 A
    await PLUGIN.unregister(sessionA);
    assert.equal(bridgeA.stopped, 1, "A 的弹幕桥应当被 stop");

    // B：在旧桥仍可能冒出迟到回调的时候注册并启动
    const AI_ON = {
      enabled: true,
      llm: { baseUrl: "http://127.0.0.1:9/v1", model: "test-model", apiKey: "test-key" },
      tts: {},
      reply: {},
    };
    await PLUGIN.register(makePluginCtx({ port: 18922, danmaku: DANMAKU, ai: AI_ON }).ctx);
    const sessionB = PLUGIN.__test.getSession();
    assert.notEqual(sessionB, sessionA);
    await PLUGIN.__test.startLive(sessionB);
    assert.equal(capturer.bridges.length, 2, "B 应当建了自己的弹幕桥");
    const bridgeB = capturer.bridges[1];

    const bApp = PLUGIN.__test.getRuntime().live.app;
    const bEngine = bApp.interaction;
    assert.ok(bEngine, "B 应当有自己的互动引擎");

    const hits = spyInteraction(bEngine);

    // 旧 app.letAiReply 若读到的是模块级 aiEngine，就会打到 B 这份上
    const aiCalls = [];
    assert.equal(bApp.ai.enabled, true, "测试替身 B 的 AI 应当处于启用态");
    bApp.ai.willHandle = () => true;
    bApp.ai.handle = (...args) => {
      aiCalls.push(args);
      return null;
    };

    const beforeRecent = PLUGIN.__test.getRecentCount();

    // 关键动作：触发 A 的旧桥回调（真实 WebSocket message 在 stop 后仍可能已排队）
    fireAll(bridgeA, "oldA");
    await tick();

    assert.deepEqual(
      hits,
      {
        handleDanmaku: 0,
        handleGift: 0,
        handleSuperChat: 0,
        handleEnter: 0,
        handleGuard: 0,
        handleLike: 0,
      },
      "旧会话事件不得进入 B 的互动引擎",
    );
    assert.equal(aiCalls.length, 0, "旧会话回调不得触发 B 的 AI 回复");
    assert.equal(PLUGIN.__test.getRecentCount(), beforeRecent, "旧会话事件不得写进 B 的 recent");

    const statsAfterOld = bEngine.stats();
    assert.equal(statsAfterOld.danmaku, 0, "旧弹幕不应计入 B 的统计");
    assert.equal(statsAfterOld.gifts, 0, "旧礼物不应计入 B 的统计");
    assert.equal(statsAfterOld.superChats, 0, "旧醒目留言不应计入 B 的统计");
    assert.equal(statsAfterOld.enters, 0, "旧进场 / 关注不应计入 B 的统计");
    assert.equal(statsAfterOld.guards, 0, "旧上舰不应计入 B 的统计");
    assert.equal(statsAfterOld.likes, 0, "旧点赞不应计入 B 的统计");

    // B 自己的事件仍要完整处理，顺序与行为不变
    fireAll(bridgeB, "newB");
    await tick();

    assert.equal(hits.handleDanmaku, 1, "B 自己的弹幕要进互动引擎");
    assert.equal(hits.handleGift, 1, "B 自己的礼物要进互动引擎");
    assert.equal(hits.handleSuperChat, 1, "B 自己的醒目留言要进互动引擎");
    assert.equal(hits.handleEnter, 2, "B 自己的进场与关注都要进互动引擎");
    assert.equal(hits.handleGuard, 1, "B 自己的上舰要进互动引擎");
    assert.equal(hits.handleLike, 1, "B 自己的点赞要进互动引擎");
    assert.ok(aiCalls.length >= 1, "B 自己的事件应当照常走到 AI");
    assert.equal(
      PLUGIN.__test.getRecentCount(),
      beforeRecent + 6,
      "B 自己的事件应当进 recent（点赞不记）",
    );
  });
});
