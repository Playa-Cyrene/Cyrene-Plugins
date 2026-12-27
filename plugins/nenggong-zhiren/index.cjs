"use strict";

const path = require("node:path");
const { currentTurn, answerTurn } = require("./reply.cjs");
const { id, name } = require("./manifest.json");
const model = "Humanity";
const manualReasoning = {
  style: "openai-effort",
  supportedEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
  defaultEffort: "medium",
  supportsDisable: true,
};

// 非 HTTP 标识，只用于本地分流。让宿主跳过独立视觉模型的图片转述。
const profile = Object.freeze({
  id: "plugin:" + id, provider: name, displayName: name, model,
  modelOptions: { [model]: { manualReasoning } },
  baseUrl: "cyrene-local://" + id, apiKey: "", explicitTransport: "openai",
  multimodal: true,
});

function matches(settings) {
  // 兼容 1.0.0 保存的旧模型名，档案 ID 不变。
  return settings?.baseUrl === profile.baseUrl && (settings.model === profile.model || settings.model === id);
}

// SDK v1 尚无注册模型的接口。只读宿主已加载的模块导出，不加载额外的包。
// 1.3.7 从 dist/main/plugins/loader.js 加载入口，与 main/ 目录同级。
function connect() {
  const loader = module.parent?.filename;
  if (!loader || !loader.endsWith(path.join("plugins", "loader.js"))) {
    throw new Error("请通过 Cyrene 桌面应用的插件管理器启用能工智人");
  }
  const root = path.resolve(path.dirname(loader), "../main");
  const cached = file => require.cache[path.join(root, file)]?.exports ?? {};
  const { CyreneAgent } = cached("orchestrator/cyrene-agent.js");
  const { loadModelSettings, saveModelSettings } = cached("settings/model-settings.js");
  const { loadUserProfile, getSettingsPath } = cached("settings-store.js");
  const { getConversationTranscriptStore } = cached("orchestrator/conversation-transcript-store.js");
  const { reduceTranscriptProjection } = cached("orchestrator/conversation-transcript-projection.js");
  const { cancelPendingChoicesForRun } = cached("user-choice.js");
  if (![CyreneAgent?.prototype?.runWithEvents, loadModelSettings, saveModelSettings, getSettingsPath,
    loadUserProfile, getConversationTranscriptStore, reduceTranscriptProjection, cancelPendingChoicesForRun]
    .every(fn => typeof fn === "function")) {
    throw new Error("当前 Cyrene 版本缺少能工智人所需的模型或卡片接口");
  }
  const store = getConversationTranscriptStore(path.dirname(getSettingsPath()));
  return {
    prototype: CyreneAgent.prototype, loadModelSettings, saveModelSettings,
    cancelPendingChoicesForRun,
    getNickname: () => loadUserProfile().nickname,
    async readTurn(conversationId) {
      const { entries } = await store.read(conversationId);
      return currentTurn(entries, reduceTranscriptProjection(entries));
    },
  };
}

function localRun(host, pluginSignal, threadId, options) {
  const { runId, conversationId, transcriptSink, requestUserClarification } = options;
  // 桌面会话桥只使用 subscribe 和 unsubscribe。
  function subscribe(subscriber) {
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, pluginSignal, options.signal].filter(Boolean));
    const send = event => {
      if (!stop.signal.aborted) subscriber.next({ ...event, threadId, runId });
    };
    async function ask(card) {
      const cancelCard = () => host.cancelPendingChoicesForRun(runId);
      signal.addEventListener("abort", cancelCard, { once: true });
      try {
        return await requestUserClarification(card);
      } finally {
        signal.removeEventListener("abort", cancelCard);
      }
    }

    async function run() {
      send({ type: "RUN_STARTED" });
      signal.throwIfAborted();
      if (!runId || !conversationId || !transcriptSink || !requestUserClarification) {
        throw new Error("能工智人需要可交互的桌面会话");
      }
      const turn = await host.readTurn(conversationId);
      signal.throwIfAborted();
      const reply = await answerTurn(turn, host.getNickname, ask);
      signal.throwIfAborted();
      if (reply === null) return { status: "timeout", reason: "timeout" };

      // 先提交到原会话，再发布同一条回复。避免启动模型、工具或二次生成。
      await transcriptSink.appendAssistant({ message: { role: "assistant", content: reply } });
      const messageId = options.assistantTurnId || runId + ":answer";
      send({ type: "TEXT_MESSAGE_START", messageId, role: "assistant" });
      send({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: reply });
      send({ type: "TEXT_MESSAGE_END", messageId });
      return { status: "success" };
    }

    async function settle() {
      let result;
      try {
        result = await run();
      } catch (error) {
        if (!signal.aborted && error?.name !== "AbortError") throw error;
        result = { status: "cancelled", reason: "user_cancelled" };
      }
      if (result.status !== "success") {
        await transcriptSink?.closeInterruption({
          reason: result.status === "cancelled" ? "user_cancel" : "runtime_error",
          runSession: null,
        });
      }
      send({ type: "RUN_FINISHED", result: { ...result, externalEffectsMayContinue: false } });
      if (!stop.signal.aborted) subscriber.complete();
    }
    void settle().catch(error => {
      if (!stop.signal.aborted) subscriber.error(error);
    });
    return { unsubscribe: () => stop.abort() };
  }
  return { subscribe };
}

let cleanup;
function unregister() {
  const release = cleanup;
  cleanup = undefined;
  release?.();
}

function register(ctx) {
  if (cleanup) return;
  if (!process.versions.electron) {
    ctx.log("当前环境没有 Cyrene 桌面会话，未注册 Humanity 模型");
    return;
  }
  const host = connect();
  const settings = host.loadModelSettings();
  const existing = settings.modelProfiles ?? [];
  const saved = existing.find(item => item.id === profile.id);
  if (saved && !matches(saved)) throw new Error("能工智人的模型标识已被其他档案占用");
  const original = host.prototype.runWithEvents;
  function runWithEvents(options) {
    if (!matches(options.settings)) return original.apply(this, arguments);
    return localRun(host, ctx.signal, this.threadId, options);
  }
  // 只向宿主的缓存追加一项。默认档案、其他提供方和密钥保持不动。
  const reasoning = saved?.reasoning ?? ctx.storage.get("reasoning") ?? { mode: "on", effort: "medium" };
  const catalog = [...existing.filter(item => item.id !== profile.id), { ...profile, reasoning }];
  ctx.onDispose(unregister);
  cleanup = () => {
    if (host.prototype.runWithEvents === runWithEvents) host.prototype.runWithEvents = original;
    const current = host.loadModelSettings();
    const profiles = current.modelProfiles ?? [];
    const active = profiles.find(item => item.id === profile.id && matches(item));
    if (!active) return;
    if (active.reasoning && active.reasoning !== reasoning) {
      try { ctx.storage.set("reasoning", active.reasoning); }
      catch { ctx.log("未能保存思考强度偏好"); }
    }
    const remaining = profiles.filter(item => item.id !== profile.id);
    if (!saved && profiles === catalog) {
      current.modelProfiles = remaining;
      return;
    }
    // 若用户在启用期间保存过设置，宿主可能已将临时档案一并落盘。
    host.saveModelSettings({
      modelProfiles: remaining,
      defaultModelProfileId: current.defaultModelProfileId === profile.id
        ? remaining[0]?.id : current.defaultModelProfileId,
    });
  };
  host.prototype.runWithEvents = runWithEvents;
  settings.modelProfiles = catalog;
}

module.exports = { register, unregister };
