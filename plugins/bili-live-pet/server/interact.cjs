/**
 * 昔涟 · 直播互动引擎
 *
 * 把「发生了什么」翻译成「她该怎么反应」。
 * 不碰网络、不碰窗口，只吃事件、产出指令，方便单独测。
 *
 * 产出的指令通过 emit 交给上层，最终走 SSE 推给直播姬里的页面。
 */
"use strict";

/* ---------------------------------------------------------- 小工具 */

function toMs(sec, fallbackMs) {
  const n = Number(sec);
  if (!Number.isFinite(n) || n < 0) return fallbackMs;
  return Math.round(n * 1000);
}

/** 模板占位替换：{user} {gift} {num} {text} {level} */
function fill(template, vars) {
  return String(template || "").replace(/\{(\w+)\}/g, (whole, key) => {
    const v = vars[key];
    return v == null ? whole : String(v);
  });
}

function clampText(text, maxLen) {
  const s = String(text == null ? "" : text).trim();
  if (!s) return "";
  const n = Number(maxLen) || 60;
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/**
 * 同一批配置里 match 可以是字符串或字符串数组。
 *
 * 返回这一条规则里「最长」的那个命中词：findRule 会拿它跟别的规则比长度，
 * 如果这里遇到第一个短词就返回，一条同时写了「a」和「abcdef」的规则会自降优先级，
 * 输给只命中「bc」的另一条规则。
 */
function matchAny(haystack, needles) {
  const list = Array.isArray(needles) ? needles : [needles];
  let best = null;
  for (const n of list) {
    const raw = String(n == null ? "" : n).trim();
    const k = raw.toLowerCase();
    if (!k || !haystack.includes(k)) continue;
    if (!best || k.length > best.length) best = raw;
  }
  return best;
}

/* ---------------------------------------------------------- 默认配置 */

const DEFAULT_RULES = [
  { match: ["你好", "hi", "hello", "哈喽", "嗨"], motion: "wink" },
  { match: ["可爱", "好可爱", "卡哇伊"], motion: "cute", expression: "星星眼" },
  { match: ["笑", "笑了"], motion: "smile", expression: "开心眼" },
  { match: ["唱", "唱歌", "歌"], motion: "cute" },
  { match: ["?", "？", "为什么", "怎么"], expression: "问号" },
  { match: ["厉害", "牛", "666"], expression: "闪耀" },
];

const DEFAULTS = {
  showName: true,
  minGapMs: 1500,
  maxLength: 60,

  /** 同一位观众多久内只念一条弹幕 */
  userCooldownSec: 20,
  /** 相同内容多久内不重复念（防复读机） */
  dedupeWindowSec: 8,
  /** 命中这些词的弹幕直接不念 */
  blockKeywords: [],
  /** 关键词规则；命中第一条就停 */
  keywords: DEFAULT_RULES,
  /** 命中的关键词要不要额外回一句（默认只做动作，弹幕本身照常念） */
  keywordReplyEnabled: false,

  /** 进场欢迎：人多会吵，默认关 */
  welcome: {
    enabled: false,
    minGapMs: 20000,
    template: "欢迎 {user} 来到直播间",
  },

  /** 礼物 */
  gift: {
    thanks: true,
    /** 多少钱以上播动作 */
    motionMinPrice: 100,
    /** 同一位观众送礼多久内只谢一次 */
    userCooldownSec: 15,
    thanksTemplate: "谢谢 {user} 的 {gift}{numText}",
    /** 大额礼物：特殊表情 + 动作 */
    bigMinPrice: 5000,
    bigExpression: "星星眼",
    bigMotion: "cute",
    bigTemplate: "哇！谢谢 {user} 的 {gift}{numText}，人家好开心♪",
  },

  /** 上舰 */
  guard: {
    enabled: true,
    expression: "闪耀",
    motion: "smile",
    template: "谢谢 {user} 的{level}！",
  },

  /** 醒目留言 */
  superChat: {
    enabled: true,
    motion: "smile",
    ms: 9000,
  },
};

/** 数字兜底：0 是合法值，不能用 `|| 默认值` 判 */
function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** 把外部配置和默认值合到一起，允许只写要改的几项 */
function normalize(conf) {
  const c = conf && typeof conf === "object" ? conf : {};
  return {
    showName: c.showName !== false,
    minGapMs: Math.max(0, num(c.minGapMs, DEFAULTS.minGapMs)),
    maxLength: Math.max(8, Math.min(400, num(c.maxLength, DEFAULTS.maxLength) || DEFAULTS.maxLength)),
    userCooldownSec: Math.max(0, num(c.userCooldownSec, DEFAULTS.userCooldownSec)),
    dedupeWindowSec: Math.max(0, num(c.dedupeWindowSec, DEFAULTS.dedupeWindowSec)),
    blockKeywords: Array.isArray(c.blockKeywords)
      ? c.blockKeywords.map((x) => String(x || "").trim()).filter(Boolean)
      : DEFAULTS.blockKeywords,
    keywords: Array.isArray(c.keywords)
      ? c.keywords
          .filter((r) => r && (Array.isArray(r.match) ? r.match.length : r.match))
          .map((r) => ({
            match: Array.isArray(r.match) ? r.match : [r.match],
            motion: r.motion ? String(r.motion) : "",
            expression: r.expression ? String(r.expression) : "",
            reply: r.reply ? String(r.reply) : "",
          }))
      : DEFAULTS.keywords,
    keywordReplyEnabled: c.keywordReplyEnabled === true,

    welcome: {
      ...DEFAULTS.welcome,
      ...(c.welcome && typeof c.welcome === "object" ? c.welcome : {}),
    },
    gift: {
      ...DEFAULTS.gift,
      ...(c.gift && typeof c.gift === "object" ? c.gift : {}),
    },
    guard: {
      ...DEFAULTS.guard,
      ...(c.guard && typeof c.guard === "object" ? c.guard : {}),
    },
    superChat: {
      ...DEFAULTS.superChat,
      ...(c.superChat && typeof c.superChat === "object" ? c.superChat : {}),
    },
  };
}

/* ---------------------------------------------------------- 引擎 */

/**
 * @param {object} options
 * @param {object} options.danmaku   config.json 里的 danmaku 段
 * @param {number} options.bubbleMs  一条气泡默认停多久
 * @param {(payload:object)=>void} options.emit  把指令发给页面
 * @param {(line:string)=>void} [options.log]
 */
function createInteraction(options = {}) {
  const cfg = normalize(options.danmaku);
  const bubbleMs = Math.max(1000, Number(options.bubbleMs) || 6000);
  const emit = typeof options.emit === "function" ? options.emit : () => {};
  const log = typeof options.log === "function" ? options.log : () => {};
  /** 可控时钟：回归测试推进它，不必真的等几十分钟 */
  const nowFn = typeof options.now === "function" ? options.now : Date.now;
  /** GC 间隔；0 = 不自动跑（测试会手动 collectGarbage） */
  const gcIntervalMs = Number.isFinite(Number(options.gcIntervalMs))
    ? Math.max(0, Number(options.gcIntervalMs))
    : 60000;

  /* --- 运行时状态：全部只在内存里，不写盘 --- */
  const state = {
    lastSayAt: 0,
    lastWelcomeAt: 0,
    userSayAt: new Map(), // uid -> ts
    textAt: new Map(), // text -> ts
    giftAt: new Map(), // uid -> ts
    stats: {
      danmaku: 0,
      danmakuSaid: 0,
      skippedCooldown: 0,
      skippedDedupe: 0,
      skippedBlocked: 0,
      keywordHits: 0,
      gifts: 0,
      giftThanks: 0,
      enters: 0,
      welcomes: 0,
      guards: 0,
      superChats: 0,
      likes: 0,
      startedAt: nowFn(),
    },
  };

  /**
   * 剪掉已经超出各自有效窗口的记录。
   *
   * 三个 Map 的窗口不是同一个数：
   *   userSayAt -> danmaku.userCooldownSec
   *   textAt    -> danmaku.dedupeWindowSec
   *   giftAt    -> danmaku.gift.userCooldownSec
   * 窗口在每次 GC 时现取，配置临时延长也不会把还该生效的记录提前删掉；
   * 配置缩短后，下一次 GC 就会把已经没用的记录清掉。
   */
  function collectGarbage() {
    const now = nowFn();
    const targets = [
      [state.userSayAt, cfg.userCooldownSec],
      [state.textAt, cfg.dedupeWindowSec],
      [state.giftAt, cfg.gift.userCooldownSec],
    ];

    for (const [map, sec] of targets) {
      const keep = Math.max(0, Number(sec) || 0) * 1000;
      for (const [k, ts] of map) {
        if (now - ts > keep) map.delete(k);
      }
    }
  }

  /** 定期清理，防止开播一整晚 Map 越堆越大 */
  let gcTimer = null;
  if (gcIntervalMs > 0) {
    gcTimer = setInterval(collectGarbage, gcIntervalMs);
    if (gcTimer.unref) gcTimer.unref();
  }

  function say(text, name, ms, kind) {
    const clean = clampText(text, cfg.maxLength);
    if (!clean) return null;
    const payload = {
      type: "say",
      text: clean,
      name: cfg.showName ? String(name || "") : "",
      ms: Math.max(1200, Number(ms) || bubbleMs),
      at: nowFn(),
      kind: String(kind || ""),
    };
    emit(payload);
    return payload;
  }

  function play(name) {
    const m = String(name || "").trim();
    if (!m) return;
    emit({ type: "play", name: m, at: nowFn() });
  }

  function express(name) {
    const e = String(name || "").trim();
    if (!e) return;
    emit({ type: "expression", name: e, at: nowFn() });
  }

  /**
   * 从一条弹幕里找关键词规则。
   *
   * 匹配长度最长的那条优先，而不是配置里排在前面的那条：
   * 「你好可爱」同时含「你好」和「可爱」，后者更具体，应该走后者。
   */
  function findRule(text) {
    const lower = text.toLowerCase();
    let best = null;

    for (const rule of cfg.keywords) {
      const hit = matchAny(lower, rule.match);
      if (!hit) continue;
      if (!best || hit.length > best.hit.length) best = { rule, hit };
    }

    return best;
  }

  /* ---------------- 弹幕 ---------------- */

  function handleDanmaku(e) {
    const text = clampText(e && e.text, cfg.maxLength);
    if (!text) return { ok: false, reason: "empty" };

    state.stats.danmaku += 1;
    const now = nowFn();
    const uid = String((e && e.uid) || (e && e.user) || "unknown");

    // 屏蔽词
    const lower = text.toLowerCase();
    if (cfg.blockKeywords.some((k) => lower.includes(k.toLowerCase()))) {
      state.stats.skippedBlocked += 1;
      return { ok: false, reason: "blocked" };
    }

    // 去重（复读机）
    if (cfg.dedupeWindowSec > 0) {
      const last = state.textAt.get(text) || 0;
      if (now - last < cfg.dedupeWindowSec * 1000) {
        state.stats.skippedDedupe += 1;
        // 关键词仍然要触发动作，只是不再念一遍
        triggerKeyword(text, null);
        return { ok: false, reason: "dedupe" };
      }
      state.textAt.set(text, now);
    }

    // 观众冷却
    if (cfg.userCooldownSec > 0) {
      const last = state.userSayAt.get(uid) || 0;
      if (now - last < cfg.userCooldownSec * 1000) {
        state.stats.skippedCooldown += 1;
        triggerKeyword(text, null);
        return { ok: false, reason: "cooldown" };
      }
      state.userSayAt.set(uid, now);
    }

    // 全局最小间隔：弹幕刷得太快时抽样
    if (cfg.minGapMs > 0 && now - state.lastSayAt < cfg.minGapMs) {
      triggerKeyword(text, null);
      return { ok: false, reason: "gap" };
    }

    state.lastSayAt = now;
    state.stats.danmakuSaid += 1;

    const who = e && e.user ? e.user : "";
    const keywordReply = triggerKeyword(text, null);

    // 关键词如果自带台词，就替代原弹幕念出来；否则照常念观众说的
    if (keywordReply && cfg.keywordReplyEnabled) {
      say(keywordReply, who, bubbleMs, "danmaku");
    } else {
      say(text, who, bubbleMs, "danmaku");
    }

    return { ok: true };
  }

  /**
   * 命中关键词就播动作/表情。
   * @returns {string} 规则里的 reply（可能为空）
   */
  function triggerKeyword(text, _unused) {
    const found = findRule(text);
    if (!found) return "";
    const { rule } = found;

    state.stats.keywordHits += 1;
    if (rule.motion) play(rule.motion);
    if (rule.expression) express(rule.expression);
    return rule.reply || "";
  }

  /* ---------------- 礼物 ---------------- */

  function handleGift(e) {
    state.stats.gifts += 1;
    const g = cfg.gift;
    const now = nowFn();
    const uid = String((e && e.uid) || (e && e.user) || "unknown");
    const num = Math.max(1, Number((e && e.num) || 1));
    const price = Number((e && e.price) || 0);

    const vars = {
      user: (e && e.user) || "观众",
      gift: (e && e.giftName) || "礼物",
      num,
      numText: num > 1 ? " ×" + num : "",
    };

    // 大额：特殊表情 + 动作，不受冷却限制；
    // 台词仍归「礼物道谢」开关管——关掉就该整场安静，只留表情和动作
    if (g.bigMinPrice > 0 && price >= g.bigMinPrice) {
      express(g.bigExpression);
      play(g.bigMotion);
      if (g.thanks) {
        say(fill(g.bigTemplate, vars), "", 7000, "gift");
        state.stats.giftThanks += 1;
      }
      state.giftAt.set(uid, now);
      return { ok: true, tier: "big" };
    }

    // 观众冷却：连刷礼物只谢一次
    if (g.userCooldownSec > 0) {
      const last = state.giftAt.get(uid) || 0;
      if (now - last < g.userCooldownSec * 1000) {
        return { ok: false, reason: "cooldown" };
      }
      state.giftAt.set(uid, now);
    }

    if (g.motionMinPrice > 0 && price >= g.motionMinPrice) {
      play("cute");
    }

    if (g.thanks) {
      say(fill(g.thanksTemplate, vars), "", 5000, "gift");
      state.stats.giftThanks += 1;
    }

    return { ok: true, tier: price >= g.motionMinPrice ? "motion" : "plain" };
  }

  /* ---------------- 醒目留言 ---------------- */

  function handleSuperChat(e) {
    state.stats.superChats += 1;
    if (!cfg.superChat.enabled) return { ok: false, reason: "disabled" };

    if (cfg.superChat.motion) play(cfg.superChat.motion);
    if (!cfg.showName) express("闪耀");

    if (e && e.text) {
      say(e.text, (e && e.user) || "", cfg.superChat.ms, "superChat");
    } else if (e && e.user) {
      say(`谢谢 ${e.user} 的醒目留言！`, "", cfg.superChat.ms, "superChat");
    }
    return { ok: true };
  }

  /* ---------------- 进场 / 关注 ---------------- */

  function handleEnter(e) {
    state.stats.enters += 1;
    if (!cfg.welcome.enabled) return { ok: false, reason: "disabled" };

    const now = nowFn();
    if (now - state.lastWelcomeAt < (Number(cfg.welcome.minGapMs) || 20000)) {
      return { ok: false, reason: "gap" };
    }
    state.lastWelcomeAt = now;
    state.stats.welcomes += 1;

    say(
      fill(cfg.welcome.template, { user: (e && e.user) || "新朋友" }),
      "",
      4500,
      "enter",
    );
    return { ok: true };
  }

  /* ---------------- 上舰 ---------------- */

  const GUARD_NAME = { 1: "总督", 2: "提督", 3: "舰长" };

  function handleGuard(e) {
    state.stats.guards += 1;
    if (!cfg.guard.enabled) return { ok: false, reason: "disabled" };

    const level = GUARD_NAME[Number(e && e.guardLevel)] || "舰长";

    if (cfg.guard.expression) express(cfg.guard.expression);
    if (cfg.guard.motion) play(cfg.guard.motion);

    say(
      fill(cfg.guard.template, {
        user: (e && e.user) || "观众",
        level,
        num: Math.max(1, Number((e && e.num) || 1)),
      }),
      "",
      8000,
      "guard",
    );
    return { ok: true };
  }

  /* ---------------- 点赞 ---------------- */

  function handleLike() {
    state.stats.likes += 1;
    // 点赞太密，不做反应，只统计
    return { ok: true };
  }

  return {
    config: cfg,
    handleDanmaku,
    handleGift,
    handleSuperChat,
    handleEnter,
    handleGuard,
    handleLike,
    stats() {
      return { ...state.stats, uptimeSec: Math.round((nowFn() - state.stats.startedAt) / 1000) };
    },
    stop() {
      if (gcTimer) clearInterval(gcTimer);
      gcTimer = null;
    },
    /**
     * 只给回归测试：可控时钟推进后手动跑一次 GC，并查看各 Map 的规模。
     * 生产路径用的是同一个 collectGarbage，定时器每 60 秒调它一次。
     */
    __test: {
      collectGarbage,
      mapSizes: () => ({
        userSayAt: state.userSayAt.size,
        textAt: state.textAt.size,
        giftAt: state.giftAt.size,
      }),
      hasTimer: () => gcTimer !== null,
    },
  };
}

module.exports = { createInteraction, normalize, DEFAULTS, DEFAULT_RULES };
