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

const { test, describe, afterEach } = require("node:test");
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
