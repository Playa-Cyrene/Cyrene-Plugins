"use strict";

function questionCard(nickname, text) {
  const name = typeof nickname === "string" ? nickname.trim() : "";
  return {
    mode: "semantic_clarification",
    intro: "",
    questions: [{
      field: "answer",
      question: (name ? name + "，" : "") + "昔涟想请教你一个问题：" + text,
      type: "text",
      options: [],
      allowCustom: true,
      freeTextPlaceholder: "在这里写下你的回答",
    }],
    deferredFields: [],
  };
}

// 使用当前分支的可见原文。附件元数据保存在对应的用户条目中，
// 不能从模型上下文里的文件路径提示或历史消息猜测。
function currentTurn(entries, projection) {
  const message = projection.messages.findLast(item => item.role === "user");
  const entry = message && entries.findLast(item => item.id === message.id);
  const user = entry?.kind === "turn_rewind" ? entry.payload.replacementUser
    : entry?.kind === "user" ? entry.payload : undefined;
  if (!user || typeof message.content !== "string") throw new Error("未找到本轮用户消息");
  const hasFile = [user.attachments, message.attachments].some(
    items => items?.some(item => item.kind !== "web-element"),
  );
  return { text: message.content, hasFile };
}

async function answerTurn(turn, getNickname, ask) {
  if (turn.hasFile) return "插件不支持的文件";
  const result = await ask(questionCard(getNickname(), turn.text));
  const text = result?.answers?.find(item => item.field === "answer")?.customText;
  // 原生卡片在超时或无交互窗口时返回空数组。不能臆造回答。
  return typeof text === "string" && text.trim() ? text : null;
}

module.exports = { currentTurn, answerTurn };
