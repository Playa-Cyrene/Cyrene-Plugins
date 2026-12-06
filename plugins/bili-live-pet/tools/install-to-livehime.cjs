/**
 * 一键把「昔涟挂件」装进直播姬的场景。
 *
 * 为什么需要这个脚本：
 *   直播姬以管理员权限运行，外部普通权限进程既结束不了它，
 *   也没法往它窗口发按键（Windows 的 UIPI 权限隔离）。
 *   所以只能走"改场景集合 + 重启直播姬"这条路，
 *   而这个脚本把「等你退出 → 改配置 → 重新打开」串成了一步。
 *
 * 用法:
 *   node install-to-livehime.cjs              # 等待退出 → 改配置 → 重新打开
 *   node install-to-livehime.cjs --apply      # 只改配置，不碰进程
 *   node install-to-livehime.cjs --url http://127.0.0.1:8848/
 *   node install-to-livehime.cjs --wait 180   # 最多等 180 秒
 *   node install-to-livehime.cjs --exe "D:\\路径\\livehime.exe"   # 装在别处时指定
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");

/* ---------------------------------------------------------- 参数 */

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const t = argv[i];
    if (t === "--apply") out.apply = true;
    else if (t === "--url") out.url = argv[++i];
    else if (t === "--wait") out.wait = Number(argv[++i]) || 120;
    else if (t === "--name") out.name = argv[++i];
    else if (t === "--exe") out.exe = argv[++i];
    else if (t === "--help" || t === "-h") out.help = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`
昔涟挂件装进直播姬

  node install-to-livehime.cjs              等待直播姬退出 → 改配置 → 重新打开
  node install-to-livehime.cjs --apply      只改配置，不动进程
  node install-to-livehime.cjs --url <地址> 指定挂件地址（默认 http://127.0.0.1:8848/）
  node install-to-livehime.cjs --wait 180   退出等待上限（秒）
  node install-to-livehime.cjs --exe <路径> 指定 livehime.exe（装在候选目录之外时用）
`);
  process.exit(0);
}

const URL = args.url || "http://127.0.0.1:8848/";
const SOURCE_NAME = args.name || "昔涟挂件";
const WAIT_SEC = Math.max(5, Math.min(600, args.wait || 120));

/* ---------------------------------------------------------- 找直播姬 */

const CANDIDATE_DIRS = [
  "F:\\新建文件夹\\livehime",
  "C:\\Program Files\\bilibili直播姬",
  "C:\\Program Files (x86)\\bilibili直播姬",
  "C:\\Program Files\\哔哩哔哩直播姬",
  "C:\\Program Files (x86)\\哔哩哔哩直播姬",
];

function findLivehimeExe() {
  for (const dir of CANDIDATE_DIRS) {
    try {
      if (!fs.existsSync(dir)) continue;
      const direct = path.join(dir, "livehime.exe");
      if (fs.existsSync(direct)) return direct;
      for (const sub of fs.readdirSync(dir)) {
        const p = path.join(dir, sub, "livehime.exe");
        if (fs.existsSync(p)) return p;
      }
    } catch {
      /* 忽略 */
    }
  }
  return null;
}

function findSceneFile() {
  const base = path.join(process.env.LOCALAPPDATA || "", "bililive", "User Data");
  if (!fs.existsSync(base)) return null;

  // 直播姬「常规模式」真正读的是 Scene Collection 目录下最新的那份。
  // 同级的 untitledv2.json 是旧格式，改它没有效果。
  let best = null;
  for (const uid of fs.readdirSync(base)) {
    const scDir = path.join(base, uid, "Scene Collection");
    if (!fs.existsSync(scDir)) continue;
    for (const f of fs.readdirSync(scDir)) {
      if (!f.toLowerCase().endsWith(".json")) continue;
      const p = path.join(scDir, f);
      try {
        const st = fs.statSync(p);
        if (!best || st.mtimeMs > best.mtime) best = { path: p, mtime: st.mtimeMs };
      } catch {
        /* 忽略 */
      }
    }
  }
  return best ? best.path : null;
}

function isLivehimeRunning() {
  try {
    const out = execFileSync("tasklist", ["/FI", "IMAGENAME eq livehime.exe", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
    });
    return out.includes("livehime.exe");
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ---------------------------------------------------------- 改配置 */

const addScript = path.join(__dirname, "add_to_livehime.cjs");

function applyScene() {
  // add_to_livehime.cjs 自己会挑最新的场景集合文件，这里不用传路径
  const out = execFileSync(process.execPath, [addScript, "--url", URL, "--name", SOURCE_NAME], {
    encoding: "utf8",
    windowsHide: true,
  });
  process.stdout.write(out);
}

/* ---------------------------------------------------------- 主流程 */

(async () => {
  const scene = findSceneFile();

  if (!scene) {
    console.error("没找到直播姬的场景集合文件（%LOCALAPPDATA%\\bililive\\User Data\\<uid>\\）。先在直播姬里随便保存一次场景再试。");
    process.exit(1);
  }

  // --apply 只改配置、不碰进程：不需要直播姬装在哪，
  // 装在候选目录之外的用户也不该在这里被提前挡下来
  if (args.apply) {
    console.log("场景集合    " + scene);
    console.log("挂件地址    " + URL);
    console.log("");

    applyScene();

    console.log("");
    console.log("配置改好了。下次打开直播姬就能在「Scene 1」里看到「" + SOURCE_NAME + "」。");
    return;
  }

  const exe = args.exe ? path.resolve(String(args.exe)) : findLivehimeExe();

  if (!exe) {
    console.error(
      "没找到 livehime.exe。装在候选目录之外时，用 --exe 指定它的完整路径；只想先改配置可以加 --apply。",
    );
    process.exit(1);
  }
  if (!fs.existsSync(exe)) {
    console.error("这个路径下没有 livehime.exe：" + exe);
    process.exit(1);
  }

  console.log("直播姬      " + exe);
  console.log("场景集合    " + scene);
  console.log("挂件地址    " + URL);
  console.log("");

  if (isLivehimeRunning()) {
    console.log("直播姬正在运行，而它以管理员权限启动，脚本没法替你关它。");
    console.log("");
    console.log("  请到任务栏右下角的托盘区，找到直播姬图标，右键 → 退出");
    console.log("");
    console.log(`  这边会等你 ${WAIT_SEC} 秒……`);

    const deadline = Date.now() + WAIT_SEC * 1000;
    let dots = 0;
    while (Date.now() < deadline) {
      if (!isLivehimeRunning()) break;
      await sleep(1000);
      dots += 1;
      if (dots % 5 === 0) process.stdout.write(".");
    }
    process.stdout.write("\n");

    if (isLivehimeRunning()) {
      console.log("");
      console.log("还没退出。等你退出之后，重新运行一次这个脚本就好。");
      console.log("（如果现在就想先把配置写好，可以加 --apply）");
      process.exit(2);
    }
    console.log("已经退出了，开始改配置。");
  }

  // 等一下，确保它真的把文件写完了
  await sleep(800);

  applyScene();

  console.log("");
  console.log("启动直播姬……");
  const child = spawn(exe, [], { detached: true, stdio: "ignore" });
  child.unref();

  console.log("");
  console.log("好了。等它打开，看「Scene 1」里应该有一个叫「" + SOURCE_NAME + "」的浏览器源。");
  console.log("如果没有，先在托盘里退出直播姬，再跑一次 node install-to-livehime.cjs --apply。");
})().catch((e) => {
  console.error("出错: " + (e && e.message ? e.message : String(e)));
  process.exit(1);
});
