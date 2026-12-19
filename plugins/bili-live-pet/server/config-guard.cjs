"use strict";

/**
 * 配置的合并与形状校验。
 *
 * 单独放一个文件，是为了让 index.cjs 和回归测试跑的是同一份实现 ——
 * 测试里另抄一遍合并逻辑，等于没测到真正落盘的那条路。
 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * 深度合并。
 * 只有两边都是普通对象时才递归，数组整段替换。
 */
function deepMerge(base, patch) {
  const out = { ...base };
  for (const key of Object.keys(patch || {})) {
    const v = patch[key];
    if (isPlainObject(v) && isPlainObject(base[key])) {
      // 递归合，别让 ai.llm 这类三层结构被整段替换（会把已经存下的 key 冲掉）
      out[key] = deepMerge(base[key], v);
    } else if (v !== undefined) {
      out[key] = v;
    }
  }
  return out;
}

/** 必须保持对象形状的分区，以及它们下面同样必须是对象的子分区 */
const OBJECT_SECTIONS = ["danmaku"];
const NESTED_OBJECT_SECTIONS = {
  ai: ["llm", "tts", "reply"],
};

/**
 * 校验一份「即将落盘」的完整配置。
 *
 * 落盘前必须过这一关：`danmaku: null` 这种补丁一旦写进去，
 * 下一次启用会在 register() 读 cfg.danmaku.enabled 时直接抛错，
 * 等于把用户的配置写坏了。宁可在写之前就拒绝。
 */
function assertConfigShape(next) {
  if (!isPlainObject(next)) {
    throw new Error("配置必须是对象");
  }
  for (const key of OBJECT_SECTIONS) {
    if (!isPlainObject(next[key])) {
      throw new Error(`配置里的 ${key} 必须是对象（不能是 null、数组或其他类型）`);
    }
  }
  for (const key of Object.keys(NESTED_OBJECT_SECTIONS)) {
    if (next[key] === undefined) continue;
    if (!isPlainObject(next[key])) {
      throw new Error(`配置里的 ${key} 必须是对象（不能是 null、数组或其他类型）`);
    }
    for (const child of NESTED_OBJECT_SECTIONS[key]) {
      if (next[key][child] === undefined) continue;
      if (!isPlainObject(next[key][child])) {
        throw new Error(`配置里的 ${key}.${child} 必须是对象（不能是 null、数组或其他类型）`);
      }
    }
  }
  return next;
}

/**
 * 合并 → 校验，一步到位。
 * 抛错时不会产生任何副作用：base 原对象不动，也不会碰存储。
 */
function buildNextConfig(base, patch) {
  if (!isPlainObject(patch)) {
    throw new Error("配置补丁必须是对象");
  }
  return assertConfigShape(deepMerge(base, patch));
}

module.exports = { isPlainObject, deepMerge, assertConfigShape, buildNextConfig };
