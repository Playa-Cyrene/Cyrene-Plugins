/**
 * 直播姬「常规模式」场景集合文件的定位与选择。
 *
 * 为什么要单独抽出来：
 *   以前 add_to_livehime.cjs 和 install-to-livehime.cjs 各自按「mtime 最新」挑一份，
 *   机器上留着多个账号的配置时，最近被改过的那份属于谁完全看运气，
 *   挂件可能被写进另一个账号，还回报成功。
 *   现在两边共用同一个解析结果，候选不唯一就要求用户点名，不猜。
 *
 * 目录结构：
 *   %LOCALAPPDATA%\bililive\User Data\<uid>\Scene Collection\<集合名>.json
 *
 * 用法：
 *   const { listCandidates, resolveTarget, describeCandidates } = require("./livehime-target.cjs");
 *   const r = resolveTarget({ sceneFile: args.sceneFile });
 *   if (!r.ok) { ...打印 r.hint... }
 *   else { ...r.target... }
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

function userDataDir() {
  return path.join(process.env.LOCALAPPDATA || "", "bililive", "User Data");
}

/** 列出所有账号、所有集合里的场景文件，按修改时间从新到旧。 */
function listCandidates() {
  const base = userDataDir();
  if (!base || !fs.existsSync(base)) return [];

  const out = [];
  let uids = [];
  try {
    uids = fs.readdirSync(base);
  } catch {
    return [];
  }

  for (const uid of uids) {
    const scDir = path.join(base, uid, "Scene Collection");
    if (!fs.existsSync(scDir)) continue;

    let files = [];
    try {
      files = fs.readdirSync(scDir);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.toLowerCase().endsWith(".json")) continue;
      const abs = path.join(scDir, file);
      try {
        const st = fs.statSync(abs);
        out.push({ path: abs, uid, file, mtime: st.mtimeMs, size: st.size });
      } catch {
        /* 读不到就不列，别让一条坏文件挡住整批 */
      }
    }
  }

  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/** 把候选整理成给人看的一段话。 */
function describeCandidates(candidates) {
  if (!candidates || !candidates.length) {
    return "没有找到任何场景集合文件（%LOCALAPPDATA%\\bililive\\User Data\\<uid>\\Scene Collection\\）。先在直播姬里随便保存一次场景再试。";
  }
  const lines = candidates.map((c, i) => {
    const when = new Date(c.mtime).toLocaleString("zh-CN");
    return `  ${i + 1}. 账号 ${c.uid} | ${c.file}  （改于 ${when}）`;
  });
  return ["找到 " + candidates.length + " 份场景集合：", ...lines].join("\n");
}

/**
 * 解析要写哪一份。
 *
 * @param {{ sceneFile?: string }} opts
 *   sceneFile 可以是绝对路径，也可以只给文件名——但文件名必须唯一命中。
 * @returns {{ ok: true, target: object, candidates: object[] }
 *          | { ok: false, reason: "none"|"ambiguous"|"not-found", candidates: object[], hint: string }}
 */
function resolveTarget(opts = {}) {
  const candidates = listCandidates();
  const want = String(opts.sceneFile || "").trim();

  if (!candidates.length) {
    return {
      ok: false,
      reason: "none",
      candidates,
      hint: describeCandidates(candidates),
    };
  }

  if (want) {
    const norm = path.resolve(want).toLowerCase();
    const byPath = candidates.find((c) => path.resolve(c.path).toLowerCase() === norm);
    if (byPath) return { ok: true, target: byPath, candidates };

    // 带目录的路径没命中就是没命中，绝不能退回去按文件名匹配：
    // 用户明明点名了账号 111 的某份集合，路径写错时若按 basename 落到账号 222
    // 的同名文件上，挂件会被悄悄写进另一个账号。只有裸文件名才允许按名字找。
    const bare = path.basename(want) === want;
    if (!bare) {
      return {
        ok: false,
        reason: "not-found",
        candidates,
        hint:
          "指定的场景集合不存在：" +
          want +
          "\n（给了完整路径就按路径找，不会改用别处的同名文件）\n\n" +
          describeCandidates(candidates),
      };
    }

    // 裸文件名：唯一命中才算数，重名就要求给全路径
    const base = want.toLowerCase();
    const byName = candidates.filter((c) => c.file.toLowerCase() === base);
    if (byName.length === 1) return { ok: true, target: byName[0], candidates };
    if (byName.length > 1) {
      return {
        ok: false,
        reason: "ambiguous",
        candidates: byName,
        hint:
          "有 " +
          byName.length +
          " 份同名场景集合，光给文件名分不出来，请改用完整路径：\n" +
          describeCandidates(byName),
      };
    }

    return {
      ok: false,
      reason: "not-found",
      candidates,
      hint: "指定的场景集合不存在：" + want + "\n\n" + describeCandidates(candidates),
    };
  }

  if (candidates.length === 1) {
    return { ok: true, target: candidates[0], candidates };
  }

  return {
    ok: false,
    reason: "ambiguous",
    candidates,
    hint:
      [
        "检测到多个账号 / 多份场景集合，无法判断直播姬此刻用的是哪一份。",
        "按修改时间猜会把挂件写进别的账号，所以这里停下来让你选。",
        "",
        describeCandidates(candidates),
        "",
        "把要用的那一份用完整路径告诉脚本：",
        "  --scene-file \"" + candidates[0].path + "\"",
      ].join("\n"),
  };
}

module.exports = { userDataDir, listCandidates, describeCandidates, resolveTarget };
