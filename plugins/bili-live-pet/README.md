# 昔涟 · 直播姬浏览器源

把昔涟的 Live2D 模型放进哔哩哔哩直播姬的直播画面：透明背景、会呼吸眨眼、头顶能弹气泡说话，弹幕和礼物也能接进来。她还能接大模型现编台词，再用 TTS 把话说出声。

---

## 先说清楚一件事

直播姬的 `plugins` 目录里全是编译好的 `.dll`（`obs.dll`、`obs-browser.dll`、`obs-ffmpeg.dll`……），它是基于 OBS 改的，插件走的是 C++ 那套 ABI。桌面桌宠那个 `cyrene-pet-live` 是纯 JS 的 Cyrene 插件，源码复制过去一张都加载不了，运气不好还会把直播姬一起带崩。

所以这里换了条正规通道：**浏览器源**。直播姬自带 `obs-browser.dll`，支持加一个网页当画面来源。这份东西就是一个本地网页 + 一个本地小服务，形象直接叠在直播画面上。不用编译、不用装驱动、不碰直播姬的安装目录。

---

## 三步用起来

### 1. 起服务

```bash
node start.cjs
```

看到这行就对了：

```
挂件地址   http://127.0.0.1:8848/
```

想顺便在浏览器里看一眼效果：

```bash
node start.cjs --open
```

### 2. 装进直播姬

**别手动加**，用脚本一次搞定：

```bash
node tools/install-to-livehime.cjs
```

它只会写进一份确定的场景集合。机器上只有一个直播姬账号、只有一份集合时，脚本自己就选中了；有多个账号或多份集合时，它会停下来让你点名，不会按修改时间猜——猜错会把挂件写进另一个账号。先看看有哪些：

```bash
node tools/install-to-livehime.cjs --collections
```

挑好之后把完整路径带上：

```bash
node tools/install-to-livehime.cjs --scene-file "C:\Users\你\AppData\Local\bililive\User Data\12345\Scene Collection\support_group_collection.json"
```

只想先写配置、不碰进程：

```bash
node tools/install-to-livehime.cjs --apply --scene-file "..."
```

`--apply` 不需要知道直播姬装在哪。要重新拉起它、却装在候选目录之外时，用 `--exe` 指一下：

```bash
node tools/install-to-livehime.cjs --exe "D:\路径\livehime.exe"
```

只想看看这一份里有哪些场景：

```bash
node tools/add_to_livehime.cjs --list
```

> **直播姬有两套场景配置**：`User Data/<uid>/untitledv2.json` 是旧的，常规模式根本不读它；真正生效的是 `User Data/<uid>/Scene Collection/*.json`。同一个 uid 下也可能有多份集合，所以这里按「候选唯一才自动选」处理，多候选一律要求 `--scene-file`。对话里让她装的时候，同样可以传 `sceneFile`。

### 3. 让她说话

写接口要带运行令牌，先取一次（这是 `GET`，不需要令牌）：

```powershell
$token = (Invoke-RestMethod http://127.0.0.1:8848/api/settings/token).token
Invoke-RestMethod -Method Post http://127.0.0.1:8848/api/say `
  -ContentType "application/json" `
  -Headers @{ "X-Cyrene-Pet-Token" = $token } `
  -Body '{"text":"欢迎来到直播间","name":"昔涟"}'
```

用 `curl` 的话，先单独取令牌、把返回值里的 token 复制下来：

```cmd
curl -s http://127.0.0.1:8848/api/settings/token
set PET_TOKEN=粘贴上面的 token
curl -X POST http://127.0.0.1:8848/api/say ^
  -H "Content-Type: application/json" ^
  -H "X-Cyrene-Pet-Token: %PET_TOKEN%" ^
  -d "{\"text\":\"欢迎来到直播间\",\"name\":\"昔涟\"}"
```

CMD 没有内置的 JSON 解析，所以要手动复制一次；PowerShell 能直接把 `.token` 取出来，推荐用上面那个。令牌每次重启都会换，服务重启过就重新取。

头顶就会弹出来。动作、表情同理，见下面接口表——**所有 `POST` 都要这样带令牌**。

### 4. 设置界面

服务起来之后，浏览器打开：

```bash
http://127.0.0.1:8848/settings
```

画面比例、气泡时长、弹幕开关与直播间号、防刷屏参数、关键词与动作、进场欢迎、礼物 / 上舰 / 醒目留言的文案与门槛、AI 的模型和回复节奏、TTS 的地址与音色，都在这一页里改，不用再手改 `config.json`。

**插件模式同样能用。** 在 Cyrene 里启用这个插件之后，设置页读写的是宿主的插件存储，不再依赖 `node start.cjs`。当面说一句「打开直播挂件设置」，或者直接调 `bili-live-pet_settings`，就会把这一页打开。

几件事先说清楚：

- **保存立刻生效**：画面参数当场推到页面；弹幕和 AI 的改动会原地重建一次运行时，直播姬里那个浏览器源不用重开。
- **key 留空 = 不改**：页面上只显示 `sk-c9…4jjh` 这样的脱敏值。想换 key 就填新的，不想换就留空。保存时不会把已经存下的 key 冲掉。
- **试听会真的合成一句**：点「试听」会调用 TTS，消耗一次额度，不是本地假播放。
- **参考音频不是 WAV 时会整段上传**：比如 27MB 的 MP3，每次合成都得先把整段传上去，会明显变慢；设置页会显示文件大小提醒。要快，就换成 WAV，并把 `voiceRefMaxSec` 设成 5 左右。
- **端口改动要重新启用一次插件**：服务已经监听在旧端口上，改完不会当场搬家，页面会提示。

---

## 在 Cyrene 里用

插件启用后，这些工具可以直接叫：

| 工具 | 作用 |
|---|---|
| `bili-live-pet_start` | 起 / 停 / 重启挂件服务 |
| `bili-live-pet_status` | 看服务、弹幕、AI 的当前状态 |
| `bili-live-pet_settings` | 打开设置页，只想要地址就传 `open=false` |
| `bili-live-pet_say` | 在直播画面里说一句 |
| `bili-live-pet_play` | 做动作或换表情 |
| `bili-live-pet_size` | 调人偶大小和画面占比 |
| `bili-live-pet_danmaku` | 开关弹幕、设直播间号、调防刷屏 |
| `bili-live-pet_install` | 往直播姬当前场景里加浏览器源 |

---

## 弹幕互动

填上直播间号并打开开关就开始工作：

```json
"danmaku": {
  "enabled": true,
  "roomId": 12345
}
```

临时试一次不用改配置：

```bash
node start.cjs --room 12345
```

想先看看效果又不想真开播：

```bash
node start.cjs --mock
```

`--mock` 会按脚本喂一串假事件（弹幕、复读、进场、礼物、大额礼物、上舰、醒目留言），走的是和真实弹幕完全相同的互动引擎与推送通道。窗口里能看见她一条条回应，就说明链路通了。

### 她会怎么反应

| 触发 | 反应 |
|---|---|
| 普通弹幕 | 头顶气泡念出来（带昵称） |
| 命中关键词 | 播对应动作 / 表情（见下表） |
| 礼物 | 谢谢 + 小额播动作；大额换特殊表情 |
| 上舰 | 谢谢 + 闪耀 + 动作，等级自动写成舰长 / 提督 / 总督 |
| 醒目留言 | 念出内容 + 动作 |
| 进场 | 默认不响应（人多会吵），可开 |

内置关键词：

| 弹幕里出现 | 动作 | 表情 |
|---|---|---|
| 你好 / hi / hello / 哈喽 / 嗨 | wink | — |
| 可爱 / 好可爱 / 卡哇伊 | cute | 星星眼 |
| 笑 / 笑了 | smile | 开心眼 |
| 唱 / 唱歌 / 歌 | cute | — |
| ? / ？ / 为什么 / 怎么 | — | 问号 |
| 厉害 / 牛 / 666 | — | 闪耀 |

同时命中多个词时，**匹配更长的那条优先**——「好可爱呀」走「可爱」，不会走「你」。

### 防刷屏

直播间的弹幕密度和测试环境完全不同，所以默认开了三层闸：

| 配置 | 默认 | 作用 |
|---|---|---|
| `minGapMs` | 1500 | 全局最小间隔，两条之间至少隔这么久 |
| `userCooldownSec` | 20 | 同一位观众多久内只念一条 |
| `dedupeWindowSec` | 8 | 相同内容多久内不重复念（治复读机） |

被拦下的弹幕**不会念**，但里面的关键词仍然会触发动作——刷屏的时候她照样会有反应，只是不吭声。

`blockKeywords` 填几个词就能让含这些词的弹幕彻底不念，比如 `["广告", "加群"]`。

---

## AI 互动与语音

前面那套是**规则**：命中关键词就播动作，念观众原话。想让她的回应像真人接话，就得让模型现编一句——再交给 TTS 念出来。

两件事各自独立，可以只开一样：

| 开关 | 作用 | 不开时 |
|---|---|---|
| `ai.enabled` | 台词交给大模型生成 | 还是念弹幕原文 / 模板文案 |
| `ai.tts.enabled` | 生成的台词合成语音播放 | 只有气泡，没有声音 |

### 1. 填配置

**MiMo（本机实测可用）**

```jsonc
"ai": {
  "enabled": true,

  "llm": {
    "baseUrl": "https://api.xiaomimimo.com/v1",
    "apiKey": "你的 MiMo key",
    "model": "mimo-v2.6-flash",
    "temperature": 0.9,
    "maxTokens": 80,
    "timeoutMs": 12000,
    "persona": "",
    "extraBody": { "thinking": { "type": "disabled" } }  // 关思考，省 1.4 秒
  },

  "tts": {
    "enabled": true,
    "protocol": "mimo",                              // 关键：走 MiMo 原生协议
    "baseUrl": "https://api.xiaomimimo.com/v1",
    "apiKey": "同一个 MiMo key",
    "path": "/chat/completions",                     // TTS 复用 chat 接口
    "model": "mimo-v2.5-tts-voiceclone",             // 音色克隆
    "format": "wav",                                 // MiMo 只出 wav
    "timeoutMs": 60000,

    // 只能引用插件 assets 目录或 voiceAudioRoots 里的文件，见下面「参考音色」
    "voiceAudioPath": "assets/voice-ref/ref-5s.wav",
    "voiceAudioRoots": [],                           // 额外授权目录；留空 = 只允许插件 assets
    "voiceRefMaxSec": 5,                             // 压到 5 秒，见下面的实测
    "stylePrompt": "清澈空灵的少女音，句尾自然用「呀、啦、呢、吗」，以「♪」表示轻快"
  },

  "reply": {
    "kinds": { "danmaku": true, "gift": true, "guard": true, "superChat": true, "enter": false },
    "contextKinds": { "danmaku": true, "gift": false, "guard": false, "superChat": false, "enter": false },
    "maxChars": 40,
    "minGapMs": 1200,
    "contextLines": 6
  }
}
```

**通用 OpenAI 兼容服务**

把 `tts.protocol` 改回 `"openai"`、路径填 `/audio/speech`、模型填 `tts-1` 这类即可，其余不动。

`apiKey` 也可以不写进文件，改用环境变量 `BILI_PET_LLM_KEY` / `BILI_PET_TTS_KEY`。

### 2. MiMo 的接口长什么样

这家的 TTS 不按 OpenAI 那套来，实测踩清楚了：

```
POST https://api.xiaomimimo.com/v1/chat/completions
Header: api-key: <你的 key>        ← 不是 Authorization: Bearer
Body: {
  "model": "mimo-v2.5-tts-voiceclone",
  "messages": [
    { "role": "user", "content": "<音色描述，可省>" },
    { "role": "assistant", "content": "<要念的文本>" }
  ],
  "audio": {
    "format": "wav",
    "voice": "data:audio/wav;base64,<参考音频>"   // 克隆才需要
  }
}
返回: choices[0].message.audio.data  (base64 WAV)
```

可选模型：`mimo-v2.5-tts`（普通）、`mimo-v2.5-tts-voiceclone`（克隆）、`mimo-v2.5-tts-voicedesign`（按描述设计音色）。

### 3. 延迟与稳定性：本机实测

同一台机器、同一网络，取多次结果：

| 环节 | 参数 | 耗时 |
|---|---|---|
| LLM | 关思考 + 无上下文 | **1.4 s** |
| LLM | 关思考 + 6 条上下文 | 1.8 s |
| LLM | 开思考 | 2.8 s |
| TTS | 参考 12s | 9.8 s |
| TTS | 参考 8s + 描述 | 3.0 s |
| TTS | 参考 5s + 描述 | **1.5 s** |
| TTS | 不克隆（普通 tts） | 1.1 s |

真实的完整一轮（弹幕进来 → 气泡出现 → 语音就绪）实测 **2.7–5.5 秒**，7 条连发时依次在 2.7 / 5.8 / 9.5 / 12.8 / 17.0 / 21.0 / 25.5 秒完成，队列没有堆积。

#### 三条必须知道的坑

**① 并发会 429**

6 条事件几乎同时进来，如果各自直接打 TTS，实测一半被 `Too many requests` 挡回。

现在 AI 处理是**串行队列**：一次一条，多的排队（`reply.queueMax`，默认 4）。队列满了优先丢普通弹幕，礼物 / 上舰 / 醒目留言尽量留着。

串行之后 7 条全成功，`rateLimited 0`。

**② 同一句话能长到 19 秒**

实测同一句 17 个字的话，四次生成得到 3.52s / 5.28s / 7.68s / 19.04s。

分析波形发现：内容没重复，是**中间插了 1–4 秒的空白**（一句话被切成 13 段）。所以插件做两件事：

- `trimSilence`：把超过 `silenceMinMs`（320ms）的静音压到 `silenceKeepMs`（220ms）
- 输出时长超过「这句话应有长度」的 `maxDurationRatio`（2.2 倍）就重试一次（`retryOnTooLong`）

压完之后同样那几句是 3.7 / 3.4 / 3.2 / 5.0 秒，节奏正常。

**③ 服务端偶尔要 60 秒**

有一次单条合成花了 59.7 秒（排队/冷启动），刚好卡在旧的 60 秒超时线内。

`tts.timeoutMs` 现在默认 20 秒：超时就放弃这条的语音，**气泡照常显示**。直播里没声音可以接受，卡住不能接受。

### 4. 她会怎么接

- 弹幕、礼物、上舰、醒目留言 → 模型生成一句 40 字以内的口语回应 → 气泡 + 语音
- 生成失败（超时 / 500 / 空回话）→ 自动退回原来的模板文案，画面不空
- 语音合成失败 → 气泡照常显示，只是没声音
- 被冷却、去重、屏蔽词拦下的弹幕，不会调用模型（省钱）
- **礼物 / 上舰不带上下文**：实测带上下文会让它把上一条弹幕的内容一起答进来

### 5. 配套的参考音色

`assets/voice-ref/ref-5s.wav` 里带了一段 5 秒参考音频，是从本机已有的语音缓存里截的。

换音色就把 `voiceAudioPath` 指向自己的文件，插件会自动按 `voiceRefMaxSec` 截短。MP3 没法在纯 Node 里截（没有解码器），会按原样整段上传——文件大时每次合成都明显变慢，建议先转成 WAV。

参考音频不是随便放哪都行，保存配置时会先过一遍校验：

| 规则 | 具体要求 |
|---|---|
| 授权目录 | 插件自己的 `assets/` 目录，加上 `ai.tts.voiceAudioRoots` 里列的目录 |
| 路径写法 | 相对路径按插件目录算；不能包含 `..` |
| 真实路径 | 会解析符号链接和目录联接，指向授权目录外面的直接拒绝 |
| 格式 | `.wav` `.mp3` `.flac` `.ogg` |
| 类型与体积 | 必须是普通文件，不超过 32 MB |

`voiceAudioRoots` 里写的目录必须真实存在，盘根（比如 `D:\`）会被忽略——那等于把整块盘都授权了。想把音色放在别处，就先把它加进这个列表：

```json
{
  "ai": {
    "tts": {
      "voiceAudioPath": "D:\\音色库\\我的音色.wav",
      "voiceAudioRoots": ["D:\\音色库"]
    }
  }
}
```

`voiceAudioPath` 留空表示不做音色克隆，走普通合成。校验不通过时保存会返回 400 并说明是哪一条没过，已存下的配置不受影响。

### 4. 直播里要能听见

语音是页面里的 `<audio>` 播的。直播姬的浏览器源默认会把它算进音频，混音器里会多一路「昔涟挂件」。

没声音时按顺序查：

1. 浏览器打开 `http://127.0.0.1:8848/`，等一条弹幕，看是否出声
2. 混音器里那一栏是不是被静音 / 音量拉到 0
3. `curl http://127.0.0.1:8848/api/ai/status` 看 `ttsReady` 和 `speakFailed`
4. 手动验一次：`POST /api/ai/say`（见下面接口表），它会返回 `voice.url`

---

## 配置

`config.json`，改完重启服务生效。只写想改的项就行，没写的用默认值。

```jsonc
{
  "port": 8848,          // 端口，被占了会自动往后找
  "personRatio": 0.98,   // 模型占画面高度的比例
  "modelZoom": 1,        // 只缩模型本体，1 = 自适应铺满
  "bubbleMs": 6000,      // 一条气泡默认停多久（毫秒）

  "danmaku": {
    "enabled": false,              // 弹幕桥总开关
    "roomId": 0,                   // 直播间号，短号就行

    "showName": true,              // 气泡上带观众昵称
    "minGapMs": 1500,              // 全局最小间隔
    "maxLength": 60,               // 超长弹幕截断

    "userCooldownSec": 20,         // 同一观众冷却
    "dedupeWindowSec": 8,          // 相同内容去重窗口
    "blockKeywords": [],           // 命中这些词的弹幕不念

    "keywordReplyEnabled": false,  // 关键词语要不要额外回一句台词
    "keywords": [                  // 命中规则，按匹配长度优先
      { "match": ["你好", "hi"], "motion": "wink" },
      { "match": ["可爱"], "motion": "cute", "expression": "星星眼" }
    ],

    "welcome": {                   // 进场欢迎，人多的直播间建议别开
      "enabled": false,
      "minGapMs": 20000,
      "template": "欢迎 {user} 来到直播间"
    },

    "gift": {
      "thanks": true,
      "motionMinPrice": 100,       // 多少钱以上播动作
      "userCooldownSec": 15,       // 同一个人连刷礼物只谢一次
      "thanksTemplate": "谢谢 {user} 的 {gift}{numText}",
      "bigMinPrice": 5000,         // 大额门槛
      "bigExpression": "星星眼",
      "bigMotion": "cute",
      "bigTemplate": "哇！谢谢 {user} 的 {gift}{numText}，人家好开心♪"
    },

    "guard": {
      "enabled": true,
      "expression": "闪耀",
      "motion": "smile",
      "template": "谢谢 {user} 的{level}！"
    },

    "superChat": {
      "enabled": true,
      "motion": "smile",
      "ms": 9000
    }
  }
}
```

模板里能用的占位：`{user}` `{gift}` `{num}` `{numText}` `{level}` `{text}`。

改完想确认读进去了：

```bash
curl http://127.0.0.1:8848/api/stats
```

---

## 接口

服务只监听 `127.0.0.1`，外面连不进来。

### 鉴权

只读接口（`GET` / `HEAD`）照常能调。状态变更接口（`POST`）要同时满足四个条件：

- `Host` 只能是 `127.0.0.1`、`localhost`、`::1`，精确匹配，`127.0.0.1.evil.com` 这种不算
- 请求带了 `Origin` 时，必须和服务同源（同主机名、同端口）
- `Content-Type` 必须是 `application/json`
- 请求头带 `X-Cyrene-Pet-Token`

令牌是服务每次启动时用 32 字节随机数现生成的，只存在内存里：不写配置文件、不进日志、也不出现在任何 URL 或查询参数里。服务重启（或插件停用再启用）后旧令牌立刻失效，重新取一次就行。

外部脚本调写接口，先取令牌再带上。令牌获取接口是 `GET`，本身不需要令牌；它拒绝带 `Sec-Fetch-Site: cross-site` 的请求，普通命令行工具不会发这个头，可以直接调。

PowerShell：

```powershell
$token = (Invoke-RestMethod http://127.0.0.1:8848/api/settings/token).token
Invoke-RestMethod -Method Post http://127.0.0.1:8848/api/say `
  -ContentType "application/json" `
  -Headers @{ "X-Cyrene-Pet-Token" = $token } `
  -Body '{"text":"你好","name":"昔涟"}'
```

CMD：

```cmd
curl -s http://127.0.0.1:8848/api/settings/token
set PET_TOKEN=粘贴上面的 token
curl -X POST http://127.0.0.1:8848/api/say ^
  -H "Content-Type: application/json" ^
  -H "X-Cyrene-Pet-Token: %PET_TOKEN%" ^
  -d "{\"text\":\"你好\",\"name\":\"昔涟\"}"
```

PowerShell 能直接解析 JSON，CMD 不行，所以在 CMD 里要手动把 token 复制进变量一次。不要把它写死在脚本里——服务重启后就变成无效值了。

设置页自己走的就是这条路，不用手动管。

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | 看服务状态、连了几个页面、弹幕桥通没通 |
| GET | `/api/stats` | 只看互动统计，排查「她为什么没反应」用这个 |
| GET | `/api/events` | SSE 长连接，页面用这个收指令 |
| POST | `/api/say` | 说话：`{ text, name?, ms? }` |
| POST | `/api/play` | 播动作：`{ name }` |
| POST | `/api/expression` | 换表情：`{ name }` |
| POST | `/api/config` | 运行时调大小：`{ personRatio?, modelZoom?, scale? }` |
| POST | `/api/reload` | 让页面重新加载 |
| GET | `/api/danmaku-status` | 弹幕桥状态 |
| GET | `/api/ai/status` | AI / TTS 是否就绪、生成与失败计数 |
| POST | `/api/ai/say` | 手动说一句并合成语音：`{ text, name?, voice? }` |
| GET | `/tts/<id>.<ext>` | 取合成好的音频（内存缓存，只留最近几十条） |
| GET | `/settings` | 设置界面，浏览器直接打开 |
| GET | `/api/settings` | 读当前配置（key 已脱敏） |
| GET | `/api/settings/token` | 取本次运行的令牌，设置页用这个 |
| POST | `/api/settings` | 保存配置，key 留空表示不改 |
| POST | `/api/settings/test-voice` | 设置页的试听：合成一句并返回音频地址 |

表里的 `POST` 都要带 `X-Cyrene-Pet-Token` 和 `Content-Type: application/json`，缺一个就是 403 或 415。

`/api/stats` 会给出这些计数，每一项都对应一类被跳过或被执行的情况：

```json
{
  "danmaku": 128,        // 收到多少条弹幕
  "danmakuSaid": 41,     // 真正念了多少条
  "skippedCooldown": 60, // 被观众冷却拦下
  "skippedDedupe": 22,   // 被复读去重拦下
  "skippedBlocked": 5,   // 命中屏蔽词
  "keywordHits": 17,     // 关键词命中次数
  "gifts": 6, "giftThanks": 6,
  "enters": 34, "welcomes": 0,
  "guards": 1, "superChats": 2, "likes": 900
}
```

### 动作名

| name | 效果 |
|---|---|
| `start` | 初始化（拉一下状态） |
| `reset` | 动作回正 |
| `wink` | 眨个眼 |
| `cute` | 「我可爱吧~」 |
| `smile` | 「笑一笑吧~」 |
| `sway` | 荡秋千 |
| `random` | 随机一个 |
| `组名:序号` | 直接指定，比如 `Tick3:2` |

### 表情名

`表情回正`、`墨镜`、`问号`、`闪耀`、`星星眼`、`圈圈眼`、`开心眼`、`拽秋千1`、`拽秋千2`、`拽秋千回正`、`开`、`关`

---

## 弹幕连接

走的是网页端公开的弹幕长连接，匿名身份（uid=0），只要直播间号就能连。不登录、不碰 Cookie、不往你账号里写任何东西。没开播也能连上，只是没弹幕。

连上之后控制台会打 `[弹幕] 已连接`。断了会自动重连，八次还不行就停，不影响挂件画面。

想看连接细节和统计：

```bash
curl http://127.0.0.1:8848/api/stats
```

---

## 自检

几个脚本，按需跑，都不需要开播。

| 命令 | 跑什么 | 耗时 |
|---|---|---|
| `node tools/test-plugin.cjs` | 插件入口、工具注册、服务启停、SSE（62 项，自己起停） | 约 8 秒 |
| `node tools/test-security.cjs` | 接口鉴权、运行令牌、参考音频路径、配置完整性、真实持久化链路、弹幕拆包（78 项，自己起停） | 约 1 秒 |
| `node tools/selftest.cjs` | 静态资源、接口、SSE 推送（要服务已在跑） | 几秒 |
| `node tools/test-interact.cjs` | 互动规则的 44 项单元测试（不用起服务） | 1 秒 |
| `node tools/test-e2e.cjs` | 起服务 + 演练弹幕 + 收 SSE + 查统计（27 项，自己关服务） | 约 15 秒 |
| `node tools/test-ai.cjs` | AI 台词 / TTS / 降级 / 音频接口（39 项，用本地假服务，不花钱） | 约 2 秒 |
| `node tools/test-audio.cjs` | 静音压缩 / 时长估算 / 参考音频截短（11 项，纯计算） | 1 秒 |

互动规则改动之后至少跑一次 `test-interact`，它会把「关键词有没有触发、冷却有没有生效、礼物分级对不对」逐条验一遍。

`test-e2e` 用的是随机空闲端口，不会和你正在跑的 8848 打架。

---

## 踩过的坑

### 1. `process is not defined`（模型完全不显示）

直播姬的 CEF 里没有 Node 的 `process` 全局对象，而 `cubism4.min.js`（pixi-live2d-display 的 Cubism4 运行时）会引用它，直接抛：

```
Uncaught ReferenceError: process is not defined (cubism4.min.js:1)
```

桌面桌宠跑在 Electron 里天然有 `process`，所以从来不会暴露这个问题。

修法是在 `web/index.html` 里、所有 vendor 脚本**之前**补一个最小 polyfill：

```html
<script>
  if (typeof window.process === "undefined") {
    window.process = { env: { NODE_ENV: "production" }, browser: true, versions: {}, nextTick: (fn) => setTimeout(fn, 0) };
  }
</script>
```

这个 polyfill 在 Electron 里会被自动跳过，两边都安全。

### 2. 改错配置文件

直播姬有**两套**场景配置：

| 文件 | 是否生效 |
|---|---|
| `User Data/<uid>/untitledv2.json` | ✗ 旧格式，常规模式不读 |
| `User Data/<uid>/Scene Collection/*.json` | ✓ 真正在用 |

改完没效果，八成是改了前者。

### 3. 直播姬以管理员权限运行

外部普通权限进程既结束不了它，也没法往它窗口发按键（Windows 的 UIPI 隔离）。`install-to-livehime.cjs` 因此选择"等你退出 → 改配置 → 重新拉起"的路线。

### 4. 预览区不渲染时别急着怀疑插件

直播姬窗口被遮挡或没激活时，预览可能整块是黑的，浏览器源也拿不到渲染表面。判断插件是否正常，看这几项更可靠：

- `netstat -ano | findstr ":8848"` 有没有来自 livehime 的 ESTABLISHED
- `http://127.0.0.1:8848/api/health` 的 `clients` 是否 ≥ 1
- 访问日志（每次请求都会记一行）：Windows 在 `%TEMP%\cyrene-live-pet-access.log`，macOS 在 `$TMPDIR/cyrene-live-pet-access.log`，Linux 在 `/tmp/cyrene-live-pet-access.log`——位置取自 Node 的 `os.tmpdir()`，所以就是文件的真实落点
- 直播姬日志 `%LOCALAPPDATA%\bililive\User Data\bililive_debug.log` 里的 `[obs-browser: '昔涟挂件']`

---

## 常见问题

**加进去是黑底 / 有白底**

直播姬的浏览器源默认透明。如果出现底色，检查自定义 CSS 有没有被填了 `body{background:#000}` 之类的东西。

**她在画面里太小或太大**

调 `config.json` 的 `personRatio`（占画面高度比例），或者直接 POST `/api/config`：

```powershell
$token = (Invoke-RestMethod http://127.0.0.1:8848/api/settings/token).token
Invoke-RestMethod -Method Post http://127.0.0.1:8848/api/config `
  -ContentType "application/json" `
  -Headers @{ "X-Cyrene-Pet-Token" = $token } `
  -Body '{"modelZoom":1.2}'
```

CMD 的写法见上面「鉴权」那一节，先 `curl -s .../api/settings/token` 拿到 token 再放进 `%PET_TOKEN%`。

**直播姬里一片空白**

先在浏览器打开 `http://127.0.0.1:8848/` 看看。浏览器里正常、直播姬里空白，多半是直播姬的浏览器源缓存了旧页面 —— 删掉来源重新加一个。

**直播里听不到她说话**

先在系统浏览器打开 `http://127.0.0.1:8848/`，等一条弹幕。浏览器里有声、直播姬里没有，去混音器看「昔涟挂件」那一路有没有被静音。

再确认服务这边：

```bash
curl http://127.0.0.1:8848/api/ai/status
```

`ttsReady` 是不是 true、`speakFailed` 有没有一直涨。手动合成一次（写接口，要带令牌）：

```powershell
$token = (Invoke-RestMethod http://127.0.0.1:8848/api/settings/token).token
Invoke-RestMethod -Method Post http://127.0.0.1:8848/api/ai/say `
  -ContentType "application/json" `
  -Headers @{ "X-Cyrene-Pet-Token" = $token } `
  -Body '{"text":"能听见人家说话吗"}'
```

返回里 `voice.url` 有值就说明服务端合成成功，问题在播放端；`voice.error` 有内容就说明 TTS 那边没通。

**端口被占了**

`start.cjs` 会自动往后找，控制台会打出实际用的端口，以那行输出为准。

**想改模型**

把新模型放进 `assets/models/<名字>/`，改 `web/overlay.js` 顶部的 `MODEL_URL` 和 `CONTENT`（内容框）。`CONTENT` 是模型在画布里的有效区域，填错了会偏或者裁边。

---

## 目录结构

```
bili-live-pet/
  start.cjs              启动入口
  config.json            当前配置（会被服务读取）
  config.example.json    配置模板，换机器时照它重建
  server/
    app.cjs              HTTP 服务 + SSE + 接口
    danmaku.cjs          B 站弹幕桥
    interact.cjs         互动引擎：关键词 / 礼物 / 上舰 / 进场
    ai.cjs               台词生成 + TTS + 音频缓存
  web/
    index.html           直播姬浏览器源页面（透明）
    overlay.js           页面逻辑：加载模型、气泡、动作
    settings.html        设置界面：画面 / 弹幕 / AI / 语音
  assets/
    vendor/              pixi + cubism 运行时
    models/cyrene/       模型本体
    voice-ref/ref-5s.wav 音色克隆用的 5 秒参考音频
  tools/
    selftest.cjs         自检（要服务在跑）
    test-interact.cjs    互动规则单测
    test-e2e.cjs         端到端验证
    test-ai.cjs          AI 台词 / TTS / 降级验证
    test-audio.cjs       静音压缩 / 时长估算验证
    add_to_livehime.cjs  往直播姬场景里加源
    livehime-target.cjs  定位场景集合、多账号时要求点名
    install-to-livehime.cjs  一键装进直播姬
  启动挂件服务.bat        双击起服务
  一键装进直播姬.bat      双击装进直播姬
```

不依赖任何 npm 包，只要有 Node 18 以上就能跑（本项目在 Node 24 上验证）。
