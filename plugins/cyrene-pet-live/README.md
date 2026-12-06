# 昔涟 · 桌面 Live2D 桌宠（cyrene-pet-live）

一只住在 Cyrene 桌面上的昔涟。用项目里现成的 Cubism 3 模型（`assets/models/cyrene/Cyrene.model3.json`），
PIXI 实时渲染：会眨眼、会轻轻呼吸、会跟着鼠标看过来；点一下会演个小动作。

窗口由 Cyrene 主进程直接创建，不另起 Electron、不占端口、不需要 ffmpeg。

---

## 它做什么

| 能力 | 说明 |
|---|---|
| 透明置顶窗 | 无边框、透明背景、压在其他窗口之上、不进任务栏 |
| Live2D 实时渲染 | 眨眼 / 呼吸浮动 / 视线跟随 / 点一下演小动作 |
| 头顶聊天窗 | 她的话在头顶攒成小窗，比单条气泡留得久；窗弹出时人会稍微缩小让位 |
| 语音朗读 | 用系统音色把她的话念出来，语速 / 音量 / 音色都能调 |
| 右键快捷设置 | 在她身上点右键，鼠标旁弹出小面板：大小、缩放、读屏、语音、聊天窗、穿透、藏起来 |
| 模型大小可调 | 设置面板拖滑块，或在对话里说「大一点 / 小一点」，即时生效 |
| 自动读屏 | 按间隔抓屏存本地，昔涟在对话里看得见；可调间隔、尺寸、是否提醒 |
| 可被指挥 | 说话、演动作、显示隐藏、鼠标穿透、复位位置、开关读屏 |
| 能看屏幕 | 抓一张屏幕存成 PNG，交给对话里的昔涟用 Read 看图，再让她说一句 |
| 可自检 | 给窗口自拍，返回不透明像素统计，排查模型有没有画出来 |

---

## 装

两种方式，任选一种：

1. **导入 zip**：在 Cyrene 聊天窗口的「插件」面板点导入，选 `cyrene-pet-live-0.6.2.zip`；
   导入后默认停用，手动启用。
2. **开发拷贝**：把本目录整个复制到
   `%APPDATA%\live2d-cyrene\plugins\cyrene-pet-live\`，重启后在插件面板启用。

启用后窗口会自己出现在屏幕右下角（约 0.3 秒），不用再点任何按钮。
插件卡片上的「打开」按钮，打开的是**桌宠的设置界面**。

---

## 右键她

在她身上点右键，鼠标旁会弹出一块小面板：

- 大小滑块 + 小 / 标准 / 大 / 特大
- 模型缩放
- 鼠标穿透、藏起来
- **更多设置（含读屏）**

点空白处或按 Esc 就收起来。

---

## 读屏

「打开」面板里有独立的读屏一栏：
| 项 | 说明 |
|---|---|
| 开关 | 开了才会定时抓屏 |
| 间隔 | 1–60 分钟（也可在对话里说「每十分钟看一眼」） |
| 截图尺寸 | 宽 320–3840、高 200–2160 |
| 现在看一次 | 立刻抓一张，不用等 |
| 对话提醒 | 抓完是否把这张图带进下一轮对话 |
| 看图评价 | 抓完是否要求昔涟看图给出评价 |
| 一键关掉读屏 | 不用翻别处 |

右键面板里也有「读屏：开/关」和「现在看一眼」。

**评价是怎么出来的**

抓图 → 挂一条「待评价」→ 她下一轮回复时，插件会把这张图和一句硬指令送到她的上下文里（先用 Read 看图，再用 `cyrene-pet-live_say` 说出一到两句）。她一开口，待评价就清掉，不会反复催。

抓完的瞬间她会在气泡里先说一句「人家瞄一眼你的屏幕……」，让你知道读屏正在工作。

抓到的图存在 `plugin-data/cyrene-pet-live/shots/`，文件名 `screen-*.png`。

---

## 头顶聊天窗

默认开着。她的话不再一闪而过，而是攒在角色上方的小窗里，最多留 8 条，最后一条之后 24 秒收起。

窗出来时人会稍微缩小往下让一点，免得挡住脸。点空白处会自己收，也可以从面板「清空聊天窗」。

面板里可调：开关、停留时长（10 秒 / 24 秒 / 1 分 / 长留）。关掉就退回原来的单条气泡。

---

## 语音

用系统自带的朗读（Windows SAPI），离线可用，不联网。

| 项 | 说明 |
|---|---|
| 开关 | 开着她每次说话都会念出来 |
| 语速 | 0.5×–2× |
| 音量 | 0–100% |
| 音色 | 自动挑中文音色，也可以手动指定 |
| 试听一句 | 不管语音开没开，都会念一句，用来确认能不能出声 |

面板底部会显示系统里有几个音色、中文几个。读到 0 个说明这台机器没装中文语音包，需要去「设置 → 时间和语言 → 语音」里补一个。

---

## 调大小

用的是同一份配置，面板和对话改哪边另一边都会同步。

**一、设置面板**

插件卡片的「打开」，或者对话里说「打开桌宠设置」。面板里有：

| 项 | 范围 | 说明 |
|---|---|---|
| 整体大小 | 35%–300% | 窗口和模型一起缩放；拖动只改数字，松手后她才按新尺寸重新站好 |
| 模型缩放 | 30%–250% | 只改人物本体，窗口不变；超过 100% 会略微裁边，拖动即时生效 |
| 精确尺寸 | 宽 160–2000、高 180–2000 | 直接填像素，点「应用这个尺寸」 |

加上显示 / 隐藏、复位位置、鼠标穿透、恢复默认大小。

**二、对话里直接说**

> 「桌宠大一点。」
> 「她太大挡住我了，缩到 0.6 倍。」
> 「模型再放大一点，但窗口别变。」

---

## 尺寸怎么生效的（遇到的坑）

Windows 上有个互相打架的地方：

- `resizable: false` 的窗口，系统会**吞掉** `setBounds` 的宽高变化——程序看着调用成功，尺寸没变；
- `resizable: true` 的窗口，边缘就成了系统的缩放热区——用户拖她的时候会顺手把窗口拉变形。

所以现在的做法是：**常态 `resizable: false`**（拖她只会移动，不会变形），只在写尺寸的那一瞬间 `setResizable(true)`，`setBounds` 写完 160ms 后立刻锁回。

另外每次改完尺寸都会在 300ms 后回读 `getBounds` 校验：实际尺寸和期望差超过 3px 就销毁旧窗口、按新尺寸重建一次。显卡驱动或 Electron 版本再怪，尺寸也一定到位。

拖动的实现也统一了：全部走 `pointer` 事件 + IPC，页面里不再用 `-webkit-app-region: drag`，避免系统标题栏拖动和缩放热区混在一起。

### 拖动为什么会改大小（0.6.2 修复）

屏幕是 150% 缩放时，Windows 会在透明置顶窗被移动的瞬间让 `devicePixelRatio` / renderer 尺寸抖一下。原来的 `layout()` 用 `renderer.width ÷ devicePixelRatio` 现算模型缩放，这一下就会把模型放大或缩小，拖完还停在新的大小上。

现在的约束是四条：

1. 模型缩放只认配置里的 `width` / `height`（用户主动调大小时才更新），窗口自己的 `resize` 不再参与缩放计算；
2. 拖动用 `setBounds` 而不是 `setPosition`，每一帧都把拖动开始时的宽高一起写回去，系统没有机会顺手改尺寸；
3. 拖动开始时先取消「调大小后 160ms 解锁」的定时器，并立刻锁回 `resizable: false`；拖完再回读一次窗口尺寸，发现被改动就按原宽高恢复；
4. 窗口常驻 `setMinimumSize` = `setMaximumSize` = 配置尺寸。`resizable: false` 只挡住拖边框，Aero Snap、DPI 切换、跨屏移动仍能改窗口框；min/max 一起钉死之后，系统层面没有任何余量。程序自己要改尺寸时先 `releaseSizeGuard()`，写完立刻重新上锁。


---

## 工具（对话里直接使唤）

| 工具 id | 用途 |
|---|---|
| `cyrene-pet-live_say` | 让她在头顶说话：`mode` 选 `chat`（聊天窗）或 `bubble`（气泡） |
| `cyrene-pet-live_play` | 演动作：`wave` / `wink` / `smile` / `sway` / `random` |
| `cyrene-pet-live_size` | 调大小：`scale` 整体 / `zoom` 只缩模型 / `width`+`height` 直接指定 |
| `cyrene-pet-live_watch` | 读屏：`enabled` / `intervalSec` / `notify` / `evaluate` / `grabNow` |
| `cyrene-pet-live_voice` | 语音与聊天窗：`enabled` / `rate` / `volume` / `pitch` / `voiceName` / `chatEnabled` / `test` |
| `cyrene-pet-live_settings` | 打开设置面板 |
| `cyrene-pet-live_look` | 截一张当前屏幕，返回 PNG 路径（之后用 Read 看图，再让她说） |
| `cyrene-pet-live_selfie` | 截桌宠窗口本身 + 不透明像素统计，排查渲染问题 |
| `cyrene-pet-live_status` | 看窗口位置、尺寸、大小百分比、穿透状态、页面加载到哪一步 |
| `cyrene-pet-live_window` | `show` / `hide` / `reset` / `click-through-on` / `click-through-off` |

例：

> 「让桌宠说一句，今晚早点睡。」
> 「让她挥挥手。」
> 「桌宠看看我在干嘛。」——她会截屏、看图，然后自己说一句。

---

## 目录

```
cyrene-pet-live/
├── manifest.json          插件声明
├── index.cjs              宿主半边：窗口、尺寸、工具、截图、配置
├── runtime/
│   ├── index.html         透明页面骨架 + 气泡
│   ├── preload.js         窄通道（气泡 / 动作 / 拖动 / 配置 / 日志）
│   ├── renderer.js        PIXI + Cubism 渲染，按 modelZoom 缩放
│   ├── settings.html      完整设置面板（大小 + 读屏）
│   ├── mini.html          右键弹出的简版面板
│   └── settings-preload.js  两个面板共用的窄通道
├── assets/
│   ├── models/cyrene/     昔涟模型（moc3 + 贴图 + 动作 + 表情）
│   └── vendor/            pixi / pixi-live2d-display / Cubism Core
└── icon.svg
```

---

## 配置

配置存在插件私有存储里（`%APPDATA%\live2d-cyrene\plugin-data\cyrene-pet-live\`），
key 是 `config`：

```jsonc
{
  "width": 460,          // 窗口宽（基准 460×580，scale=1）
  "height": 580,
  "personRatio": 0.98,   // 模型高度占窗口比例上限
  "modelZoom": 1,        // 模型本体缩放，1 = 自适应铺满
  "clickThrough": false,
  "x": null,             // 拖过之后会记住位置
  "y": null,
  "showOnEnable": true,  // 启用插件时自动把窗口叫出来

  "watchEnabled": false, // 自动读屏开关
  "watchIntervalSec": 300, // 抓屏间隔（秒）
  "watchWidth": 1280,    // 截图尺寸
  "watchHeight": 720,
  "watchNotify": true,   // 抓完是否在对话里提醒昔涟
  "watchEvaluate": true, // 抓完是否要求她看图给评价

  "chatEnabled": true,   // 头顶聊天窗
  "chatHoldSec": 24,     // 最后一条之后多久收起
  "chatMaxMessages": 8,  // 最多留几条

  "voiceEnabled": false, // 语音朗读
  "voiceRate": 1,        // 0.5–2
  "voiceVolume": 1,      // 0–1
  "voicePitch": 1,       // 0.5–2
  "voiceName": ""        // 留空自动挑中文音色
}
```

截图存在同目录的 `shots/`：`screen-*.png` 是屏幕，`self-*.png` 是窗口自拍。

---

## 已知边界

- 只在 Windows 上验证过；透明窗与置顶档位在 macOS / Linux 上要另调。
- 插件的 LLM 服务只接受纯文本，所以「看图说话」走的是：插件截屏 → 对话里的昔涟用 Read 看图 → 用 `say` 说。不靠插件自己调视觉模型。
- 模型是 Cubism 3（`model.moc3`），`live2dcubismcore.min.js` 必须排在 `cubism4.min.js` 之前；页面里已经排好。
- 素材版权归模型原作者；这里只做本机使用。

---

## 许可

代码 MIT。Live2D 模型与 PixiJS / pixi-live2d-display / Cubism Core 版权归各自作者。
