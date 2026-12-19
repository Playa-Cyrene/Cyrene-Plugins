/**
 * 往直播姬「常规模式」的场景集合里加昔涟挂件。
 *
 * 直播姬有两套场景配置：
 *   - User Data/<uid>/untitledv2.json                  旧格式，常规模式不读
 *   - User Data/<uid>/Scene Collection/*.json          实际在用的（support_group_collection.json）
 *
 * 这里改的是后者。
 *
 * 用法:
 *   node add_to_livehime.cjs                 # 只有一份场景集合时才自动选中
 *   node add_to_livehime.cjs --url http://127.0.0.1:8848/
 *   node add_to_livehime.cjs --list          # 只列出这一份里的场景，不改
 *   node add_to_livehime.cjs --collections   # 列出所有账号 / 所有场景集合
 *   node add_to_livehime.cjs --scene-file "C:\\...\\support_group_collection.json"
 *
 * 机器上有多份场景集合（多账号、或同账号多集合）时必须用 --scene-file 点名，
 * 不能靠修改时间猜——猜错就会写进另一个账号，还回报成功。
 */
"use strict";

const fs = require("node:fs");
const crypto = require("node:crypto");
const { resolveTarget, describeCandidates, listCandidates } = require("./livehime-target.cjs");

/* ---------------------------------------------------------- 参数 */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === "--url") out.url = argv[++i];
    else if (t === "--name") out.name = argv[++i];
    else if (t === "--list") out.list = true;
    else if (t === "--collections") out.collections = true;
    else if (t === "--scene") out.scene = argv[++i];
    else if (t === "--scene-file") out.sceneFile = argv[++i];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const URL = args.url || "http://127.0.0.1:8848/";
const SOURCE_NAME = args.name || "昔涟挂件";
const CANVAS_W = 1920;
const CANVAS_H = 1080;

/* ---------------------------------------------------------- 阶段跟踪 */

/*
 * 调用方要靠输出来判断「场景配置到底改没改」，所以必须在每条退出路径上
 * 留一个终止标记。父进程只要看到 `阶段结束: backup` 这种写盘之前的阶段，
 * 就能确定原文件没被碰过；什么都收不到时它只能说「不知道」。
 *
 * 这个 handler 只在正常退出时跑。被强杀的进程不会留下标记，
 * 而那正是「状态无法确认」的情形 —— 这正是我们想要的语义。
 */
let stage = "start";
process.on("exit", () => {
  console.log("阶段结束: " + stage);
});

/* ---------------------------------------------------------- 定位文件 */

// 只列不写：把所有账号、所有集合都摊开，方便挑
if (args.collections) {
  stage = "collections";
  const all = listCandidates();
  console.log(describeCandidates(all));
  process.exit(0);
}

const picked = resolveTarget({ sceneFile: args.sceneFile });
if (!picked.ok) {
  console.error(picked.hint);
  process.exit(picked.reason === "none" ? 1 : 3);
}
stage = "resolved";

const abs = picked.target.path;
console.log("场景集合: " + abs + "（账号 " + picked.target.uid + "）");
if (picked.candidates.length > 1) {
  console.log(
    "这份是你用 --scene-file 指定的；机器上另外还有 " +
      (picked.candidates.length - 1) +
      " 份集合没有动。",
  );
}

const data = JSON.parse(fs.readFileSync(abs, "utf8"));
stage = "read";

/* ---------------------------------------------------------- 只列出 */

if (args.list) {
  stage = "list";
  console.log("");
  console.log("current_scene = " + data.current_scene);
  console.log("场景列表:");
  for (const s of data.scene_order || []) {
    const def = data.sources.find((x) => x && x.name === s.name && x.id === "scene");
    const n = def && def.settings && Array.isArray(def.settings.items) ? def.settings.items.length : 0;
    const mark = s.name === data.current_scene ? "  <== 当前" : "";
    console.log(`  ${s.name}  (${n} 个源)${mark}`);
  }
  console.log("");
  console.log("非场景源:");
  for (const s of data.sources) {
    if (!s || s.id === "scene") continue;
    console.log(`  ${s.name}  [${s.id}]`);
  }
  process.exit(0);
}

/* ---------------------------------------------------------- 选场景 */

const targetSceneName = args.scene || data.current_scene;
if (!targetSceneName) {
  console.error("没有当前场景");
  process.exit(1);
}

const scene = data.sources.find((s) => s && s.name === targetSceneName && s.id === "scene");
if (!scene) {
  console.error("找不到场景定义: " + targetSceneName);
  process.exit(1);
}
if (!scene.settings) scene.settings = {};
if (!Array.isArray(scene.settings.items)) scene.settings.items = [];
stage = "selected";

console.log("目标场景: " + targetSceneName + "（现有 " + scene.settings.items.length + " 个源）");

/* ---------------------------------------------------------- 找/建浏览器源 */

let src = data.sources.find((s) => s && s.id === "browser_source" && s.name === SOURCE_NAME);
const existed = !!src;

if (src) {
  src.settings = src.settings || {};
  src.settings.url = URL;
  src.settings.set_url = URL;
  src.settings.is_local_file = false;
  // 顺手扶正这两个开关：服务中途重启时，切一次场景就能重新加载页面，
  // 不然 CEF 撞上空门会一直白屏。
  src.settings.shutdown = true;
  src.settings.restart_when_active = true;
  console.log("已有同名源，更新地址与刷新策略");
} else {
  src = {
    prev_ver: 536870916,
    name: SOURCE_NAME,
    uuid: crypto.randomUUID(),
    id: "browser_source",
    versioned_id: "browser_source",
    settings: {
      url: URL,
      set_url: URL,
      is_local_file: false,
      is_plugin: false,
      width: CANVAS_W,
      height: CANVAS_H,
      css: "",
      fps: 30,
      fps_custom: false,
      shutdown: true,
      restart_when_active: true,
      reroute_audio: false,
      webpage_control_level: 0,
      refresh_when_close_page: false,
    },
    mixers: 0,
    sync: 0,
    flags: 0,
    volume: 1.0,
    balance: 0.5,
    enabled: true,
    muted: false,
    "push-to-mute": false,
    "push-to-mute-delay": 0,
    "push-to-talk": false,
    "push-to-talk-delay": 0,
    hotkeys: { "ObsBrowser.Refresh": [] },
    deinterlace_mode: 0,
    deinterlace_field_order: 0,
    monitoring_type: 0,
    canvas_uuid: "6c69626f-6273-4c00-9d88-c5136d61696e",
    private_settings: {},
  };
  data.sources.push(src);
  console.log("新增浏览器源: " + SOURCE_NAME + "  uuid=" + src.uuid);
}
stage = "built";

/* ---------------------------------------------------------- 挂到场景 */

const inScene = scene.settings.items.some((it) => it && it.source_uuid === src.uuid);

if (inScene) {
  console.log("场景里已经有它了，跳过");
} else {
  const nextId = Number(scene.settings.id_counter || 0) + 1;
  scene.settings.id_counter = nextId;

  scene.settings.items.push({
    name: src.name,
    source_uuid: src.uuid,
    visible: true,
    locked: false,
    rot: 0.0,
    scale_ref: { x: CANVAS_W, y: CANVAS_H },
    align: 5,
    bounds_type: 1,
    bounds_align: 0,
    bounds_crop: false,
    crop_left: 0,
    crop_top: 0,
    crop_right: 0,
    crop_bottom: 0,
    id: nextId,
    group_item_backup: false,
    pos: { x: 0.0, y: 0.0 },
    pos_rel: { x: -1.0, y: -1.0 },
    scale: { x: 1.0, y: 1.0 },
    scale_rel: { x: 1.0, y: 1.0 },
    bounds: { x: CANVAS_W, y: CANVAS_H },
    bounds_rel: { x: 0.0, y: 0.0 },
    scale_filter: "disable",
    blend_method: "default",
    blend_type: "normal",
    show_transition: { duration: 0 },
    hide_transition: { duration: 0 },
    private_settings: {},
  });
  console.log(`已挂到场景「${targetSceneName}」，item id=${nextId}（放在最上层）`);
}
stage = "attached";

/* ---------------------------------------------------------- 备份 + 原子写 */

/*
 * 这三行输出是给调用方判断「写到哪一步」用的，顺序别动：
 *   备份:      → 已经拿到原文件，还没动它
 *   准备写入:  → 马上要 writeFile + rename，从这里起写盘结果就说不准了
 *   写入完成:  → rename 已经成功，配置确实落盘
 * 中间被 kill 的话，只看到「准备写入」就意味着状态未知，不能当成没写。
 */
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const backup = abs + ".bak-cyrene-" + stamp;
fs.copyFileSync(abs, backup);
console.log("备份: " + backup);
stage = "backup";

console.log("准备写入: " + abs);
stage = "writing";
const tmp = abs + ".tmp-cyrene";
fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
fs.renameSync(tmp, abs);
stage = "wrote";

console.log("写入完成: " + abs);
console.log(
  JSON.stringify(
    {
      existed,
      sourceName: SOURCE_NAME,
      url: URL,
      scene: targetSceneName,
      uuid: src.uuid,
      itemCount: scene.settings.items.length,
      totalSources: data.sources.length,
      // 让调用方知道到底写进了哪份文件，多账号时这点很关键
      collection: abs,
      uid: picked.target.uid,
    },
    null,
    2,
  ),
);
