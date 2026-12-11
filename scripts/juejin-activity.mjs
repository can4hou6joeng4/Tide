// 掘金「高活跃」日常行为模块。
//
// 依据掘金官方公告：活跃度综合参考阅读、点赞、评论、发布沸点、发布文章，
// 具体算法与分值不公开，目的是避免刷量；上月活跃情况决定本月部分商品的
// 兑换资格。本模块按拟人节奏执行：每日阅读 8–12 篇（停留 25–60 秒）、
// 文章点赞 4–6 篇、沸点点赞 3–5 次、评论 1–2 条（默认开启），
// 发布沸点每 2–3 天 1 条（默认开启）。所有可配置量都有硬上限
// （等于各默认值最大值，评论至多 2 条、沸点至多 1 条/日），
// 配置写得再大也会被钳制，避免把账号推向刷量判定。
// 评论/沸点内置技术向文案池轮换使用，评论结合文章标题；
// env 提供文案时覆盖内置池，env 也可分别关闭评论/发沸点。
// 沸点间隔状态保存在 .juejin-activity-state/state.json（北京时间日期），
// GitHub Actions 用 cache 跨次运行保存。
// 本模块任何失败都只反映在自身结果里，不影响签到 / 抽奖 / 兑换主流程。

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CAPS = {
  read: 12,
  like: 6,
  pinLike: 5,
  comment: 2,
  pinPublish: 1,
  dwellSeconds: 60,
  // 间隔越长越克制，不按量上限钳制，只防异常大值。
  gapSeconds: 60,
  pinIntervalDays: 30
};

// 收集 ID 时的滚动次数：首页文章需滚够才凑满 12 篇，沸点页滚 3 次凑满 5 个。
export const ARTICLE_SCROLL_TIMES = 6;
export const PIN_SCROLL_TIMES = 3;

const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_ACTIVITY_STATE_FILE = path.join(
  PROJECT_ROOT,
  ".juejin-activity-state",
  "state.json"
);

// 内置评论池：每条都含 {title} 占位，渲染时替换为所评文章标题；
// 同一次运行内不同文章抽到不同文案，避免复制粘贴感。
export const BUILTIN_COMMENT_TEXTS = Object.freeze([
  "「{title}」里拆解问题的顺序很清楚，先定位再动手这点很受用，收藏了。",
  "读完「{title}」，感觉把原理和落地细节都讲到了，例子选得也贴切。",
  "「{title}」这篇的思路对我很有启发，尤其是取舍部分的分析，值得反复看。",
  "「{title}」写得很扎实，之前踩过的坑这里正好给了对照，受教了。",
  "「{title}」的结论部分总结得干净利落，准备按这个思路在项目里试一试。",
  "「{title}」把容易忽略的边界情况也提到了，这点在实际开发里太重要了。",
  "看完「{title}」对这个主题的理解又完整了一层，感谢分享，点赞收藏。",
  "「{title}」的表达很克制，没有堆概念，读起来顺畅，干货密度也高。",
  "「{title}」里提到的排查方法很实用，下次遇到类似问题就照这个顺序来。",
  "「{title}」这篇适合当速查手册留着，关键步骤都标注得很清楚。"
]);

// 内置沸点池：技术向日常笔记，轮换发布且不与上次重复。
export const BUILTIN_PIN_TEXTS = Object.freeze([
  "今日技术笔记：缓存失效比缓存命中更值得设计，过期策略和回源保护要一起考虑。",
  "复盘一个线上问题：日志里少了关键字段，排查多花了一倍时间。可观测性要在写代码时就埋好。",
  "小提醒：接口做幂等不只是加个唯一键，还要想清楚重复请求返回什么、状态如何收敛。",
  "读到一个观点：数据库索引不是越多越好，写入放大和维护成本同样要算进账里。",
  "今天把一段回调改成了 async/await，错误处理路径一下子清晰了，可读性也是性能的一部分。",
  "构建速度优化心得：先量测再动手，瓶颈经常不在以为的那个环节。",
  "接口契约先行真的省事：字段、错误码、分页语义谈清楚，前后端联调少一半返工。",
  "上线清单又添一条：回滚方案要在发布前验证，而不是出事时现想。",
  "代码评审时多问一句「失败了会怎样」，能提前拦住不少边界问题。",
  "监控告警的原则：宁可少而准。告警疲劳一旦形成，真正的故障也会被忽略。"
]);

function parseBoolean(value, defaultValue = false) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

function parseCount(value, defaultValue, cap, floor = 0) {
  const text = String(value ?? "").trim();
  if (!text) return defaultValue;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(cap, Math.max(floor, Math.trunc(parsed)));
}

function isSet(value) {
  return String(value ?? "").trim() !== "";
}

function range(env, minName, maxName, defaultMin, defaultMax, cap, floor = 0) {
  let min = parseCount(env[minName], defaultMin, cap, floor);
  let max = parseCount(env[maxName], defaultMax, cap, floor);
  if (min > max) {
    if (isSet(env[maxName]) && !isSet(env[minName])) {
      // 只改了上限且低于默认下限时，下限随上限收紧（如 MAX=0 表示关闭该量）。
      min = max;
    } else if (isSet(env[minName]) && !isSet(env[maxName])) {
      max = min;
    } else {
      [min, max] = [max, min];
    }
  }
  return { min, max };
}

function parseTexts(value) {
  return String(value ?? "")
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.slice(0, 500));
}

export function parseActivityConfig(env = process.env) {
  const commentTexts = parseTexts(env.JUEJIN_ACTIVITY_COMMENT_TEXTS);
  const pinTexts = parseTexts(env.JUEJIN_ACTIVITY_PIN_TEXTS);
  return {
    enabled: parseBoolean(env.JUEJIN_ACTIVITY_ENABLED),
    dryRun: parseBoolean(env.JUEJIN_ACTIVITY_DRY_RUN),
    read: range(env, "JUEJIN_ACTIVITY_READ_MIN", "JUEJIN_ACTIVITY_READ_MAX", 8, 12, CAPS.read),
    like: range(env, "JUEJIN_ACTIVITY_LIKE_MIN", "JUEJIN_ACTIVITY_LIKE_MAX", 4, 6, CAPS.like),
    pinLike: range(env, "JUEJIN_ACTIVITY_PIN_LIKE_MIN", "JUEJIN_ACTIVITY_PIN_LIKE_MAX", 3, 5, CAPS.pinLike),
    // 评论与发沸点默认开启，env 设 false 可关闭；env 文案覆盖内置池。
    commentEnabled: parseBoolean(env.JUEJIN_ACTIVITY_COMMENT_ENABLED, true),
    comment: range(env, "JUEJIN_ACTIVITY_COMMENT_MIN", "JUEJIN_ACTIVITY_COMMENT_MAX", 1, 2, CAPS.comment),
    commentTexts: commentTexts.length > 0 ? commentTexts : [...BUILTIN_COMMENT_TEXTS],
    commentTextsCustom: commentTexts.length > 0,
    pinPublishEnabled: parseBoolean(env.JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED, true),
    pinIntervalDays: range(
      env,
      "JUEJIN_ACTIVITY_PIN_INTERVAL_MIN_DAYS",
      "JUEJIN_ACTIVITY_PIN_INTERVAL_MAX_DAYS",
      2,
      3,
      CAPS.pinIntervalDays,
      1
    ),
    pinTexts: pinTexts.length > 0 ? pinTexts : [...BUILTIN_PIN_TEXTS],
    pinTextsCustom: pinTexts.length > 0,
    dwellSeconds: range(env, "JUEJIN_ACTIVITY_DWELL_MIN_SECONDS", "JUEJIN_ACTIVITY_DWELL_MAX_SECONDS", 25, 60, CAPS.dwellSeconds),
    gapSeconds: range(env, "JUEJIN_ACTIVITY_GAP_MIN_SECONDS", "JUEJIN_ACTIVITY_GAP_MAX_SECONDS", 8, 25, CAPS.gapSeconds),
    stateFile: String(env.JUEJIN_ACTIVITY_STATE_PATH ?? "").trim() || DEFAULT_ACTIVITY_STATE_FILE
  };
}

function randomInt({ min, max }, random) {
  if (max <= min) return min;
  return min + Math.floor(random() * (max - min + 1));
}

export function planActivity(config, random = Math.random, { pinDue = true } = {}) {
  const read = randomInt(config.read, random);
  return {
    read,
    // 点赞/评论数不超过计划阅读数，只互动真正打开读过的内容。
    like: Math.min(read, randomInt(config.like, random)),
    pinLike: randomInt(config.pinLike, random),
    comment: config.commentEnabled && config.commentTexts.length > 0
      ? Math.min(read, CAPS.comment, randomInt(config.comment, random))
      : 0,
    // 沸点至多 1 条/日，且须到达间隔日期（pinDue 由状态文件判定）。
    pinPublish: config.pinPublishEnabled && config.pinTexts.length > 0 && pinDue
      ? CAPS.pinPublish
      : 0
  };
}

// ---- 沸点间隔状态（北京时间） ----

export function beijingDateString(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  // 北京时间无夏令时，UTC+8 偏移即可。
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isDateString(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function addDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function isPinDue(state, today, pinIntervalDays) {
  if (!state || (!state.lastPinDate && !state.nextPinDate)) return true;
  // 当天已发过绝不再发，即使状态里的 nextPinDate 写错。
  if (state.lastPinDate === today) return false;
  if (isDateString(state.nextPinDate)) return today >= state.nextPinDate;
  if (isDateString(state.lastPinDate)) {
    return today >= addDays(state.lastPinDate, pinIntervalDays.min);
  }
  return true;
}

async function loadPinState(stateFile) {
  let raw;
  try {
    raw = await readFile(stateFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: {}, corrupt: false };
    return { state: {}, corrupt: true };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: {}, corrupt: true };
    }
    const state = {};
    if (isDateString(parsed.lastPinDate)) state.lastPinDate = parsed.lastPinDate;
    if (isDateString(parsed.nextPinDate)) state.nextPinDate = parsed.nextPinDate;
    if (Number.isInteger(parsed.lastPinTextIndex) && parsed.lastPinTextIndex >= 0) {
      state.lastPinTextIndex = parsed.lastPinTextIndex;
    }
    // 有内容却解析不出任何有效日期，视为损坏：跳过发布而非冒重复发布风险。
    if (Object.keys(parsed).length > 0 && !state.lastPinDate && !state.nextPinDate) {
      return { state: {}, corrupt: true };
    }
    return { state, corrupt: false };
  } catch {
    return { state: {}, corrupt: true };
  }
}

async function savePinState(stateFile, state) {
  await mkdir(path.dirname(stateFile), { recursive: true });
  const tmpFile = `${stateFile}.tmp`;
  await writeFile(tmpFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmpFile, stateFile);
}

// ---- 文案渲染 ----

function renderCommentText(template, title) {
  const cleanTitle = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return template.replaceAll("{title}", cleanTitle || "这篇文章").slice(0, 500);
}

function shuffled(items, random) {
  const copy = [...new Set(items)];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pickPinText(texts, random, lastPinTextIndex) {
  const indexes = texts.map((_, index) => index);
  const candidates = texts.length > 1 && Number.isInteger(lastPinTextIndex)
    ? indexes.filter((index) => index !== lastPinTextIndex)
    : indexes;
  const index = candidates[Math.floor(random() * candidates.length)] ?? 0;
  return { text: texts[index], index };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runActivityWithDriver(driver, config, {
  random = Math.random,
  sleep = defaultSleep,
  log = console.log,
  now = new Date(),
  stateFile = config.stateFile || DEFAULT_ACTIVITY_STATE_FILE
} = {}) {
  if (!config.enabled) {
    return { status: "disabled", message: "未启用高活日常", counts: null, planned: null };
  }

  const today = beijingDateString(now);
  // 发沸点开启时先读间隔状态；状态损坏则本日跳过发布（不冒重复发布风险），
  // 其余行为照常，失败只体现在高活分区。
  let pinState = {};
  let pinStateCorrupt = false;
  if (config.pinPublishEnabled) {
    ({ state: pinState, corrupt: pinStateCorrupt } = await loadPinState(stateFile));
  }
  const pinDue = config.pinPublishEnabled && !pinStateCorrupt &&
    isPinDue(pinState, today, config.pinIntervalDays);
  const planned = planActivity(config, random, { pinDue });
  const nextPinDate = isDateString(pinState.nextPinDate) ? pinState.nextPinDate : null;

  if (config.dryRun) {
    return {
      status: "dry_run",
      message:
        `演练模式：计划阅读 ${planned.read} 篇、点赞 ${planned.like} 篇、沸点点赞 ${planned.pinLike} 次、` +
        `评论 ${planned.comment} 条、发布沸点 ${planned.pinPublish} 条` +
        (config.pinPublishEnabled && !pinDue && nextPinDate ? `（沸点下次 ${nextPinDate}）` : "") +
        (pinStateCorrupt ? "（沸点状态文件损坏，将跳过发布）" : "") +
        "，未执行任何账号操作",
      counts: { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 },
      planned,
      nextPinDate
    };
  }

  const counts = { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 };
  const failures = [];
  if (pinStateCorrupt) failures.push("沸点状态文件损坏，已跳过发布沸点");
  const gap = async () => {
    const seconds = randomInt(config.gapSeconds, random);
    if (seconds > 0) await sleep(seconds * 1000);
  };
  const dwellMs = () => randomInt(config.dwellSeconds, random) * 1000;

  let articleIds = [];
  try {
    articleIds = shuffled(await driver.listArticleIds(), random).slice(0, planned.read);
  } catch {
    failures.push("文章列表获取失败");
  }

  const readArticles = [];
  for (const id of articleIds) {
    try {
      const result = await driver.readArticle(id, { dwellMs: dwellMs() });
      counts.read += 1;
      readArticles.push({
        id,
        alreadyLiked: Boolean(result?.alreadyLiked),
        title: typeof result?.title === "string" ? result.title : ""
      });
    } catch {
      failures.push("文章阅读失败");
    }
    await gap();
  }

  for (const article of readArticles) {
    if (counts.like >= planned.like) break;
    if (article.alreadyLiked) continue;
    try {
      await driver.likeArticle(article.id);
      // 接口返回“已赞”同样计入今日量，避免为凑数再多赞。
      counts.like += 1;
    } catch {
      failures.push("文章点赞失败");
    }
    await gap();
  }

  if (planned.comment > 0) {
    if (readArticles.length === 0) {
      failures.push("无可评论文章");
    } else {
      // 不同文章抽不同文案（池子不够时才轮回），文案结合各自标题渲染。
      const templates = shuffled(config.commentTexts, random);
      const targets = readArticles.slice(0, planned.comment);
      for (let i = 0; i < targets.length; i += 1) {
        const text = renderCommentText(templates[i % templates.length], targets[i].title);
        try {
          await driver.commentArticle(targets[i].id, text);
          counts.comment += 1;
        } catch {
          failures.push("评论失败");
        }
        await gap();
      }
    }
  }

  if (planned.pinLike > 0) {
    try {
      const pinIds = shuffled(await driver.listPinIds({ dwellMs: dwellMs() }), random);
      for (const id of pinIds) {
        if (counts.pinLike >= planned.pinLike) break;
        try {
          await driver.likePin(id);
          counts.pinLike += 1;
        } catch {
          failures.push("沸点点赞失败");
        }
        await gap();
      }
    } catch {
      failures.push("沸点列表获取失败");
    }
  }

  let savedNextPinDate = nextPinDate;
  if (planned.pinPublish > 0) {
    const { text, index } = pickPinText(config.pinTexts, random, pinState.lastPinTextIndex);
    try {
      await driver.publishPin(text);
      counts.pinPublish += 1;
      const intervalDays = randomInt(config.pinIntervalDays, random);
      savedNextPinDate = addDays(today, intervalDays);
      try {
        await savePinState(stateFile, {
          lastPinDate: today,
          nextPinDate: savedNextPinDate,
          lastPinTextIndex: index
        });
      } catch {
        failures.push("沸点状态保存失败");
      }
    } catch {
      failures.push("发布沸点失败");
    }
  }

  const done = counts.read + counts.like + counts.pinLike + counts.comment + counts.pinPublish;
  const status = failures.length === 0 ? "success" : done > 0 ? "partial" : "failed";
  const message =
    `阅读 ${counts.read}/${planned.read} 篇，点赞 ${counts.like}/${planned.like} 篇，` +
    `沸点点赞 ${counts.pinLike}/${planned.pinLike} 次，` +
    `评论 ${counts.comment}/${planned.comment} 条，` +
    `发布沸点 ${counts.pinPublish}/${planned.pinPublish} 条` +
    (config.pinPublishEnabled && planned.pinPublish === 0 && savedNextPinDate
      ? `（下次 ${savedNextPinDate}）`
      : "") +
    (failures.length > 0 ? `；${[...new Set(failures)].join("、")}` : "");
  log(`高活日常：${message}`);
  return { status, message, counts, planned, nextPinDate: savedNextPinDate };
}

// 浏览器驱动：复用每日任务已登录的 Playwright context。
// 阅读走真实页面打开 + 停留滚动；点赞/评论/发沸点走网页内 fetch
// （与兑换模块同一模式，复用页面生成的设备标识，不读取 Cookie）。
export function createActivityDriver(context, { ensurePageHealthy } = {}) {
  let pagePromise = null;
  const query = { aid: "2608", spider: "0" };

  async function getPage() {
    if (!pagePromise) {
      pagePromise = (async () => {
        const page = await context.newPage();
        page.on("request", (request) => {
          try {
            const url = new URL(request.url());
            if (url.origin !== "https://api.juejin.cn") return;
            const uuid = url.searchParams.get("uuid");
            if (uuid) query.uuid = uuid;
          } catch {}
        });
        return page;
      })();
    }
    return pagePromise;
  }

  async function callApi(pathname, body) {
    const page = await getPage();
    const result = await page.evaluate(
      async ({ pathname, body, query }) => {
        const url = new URL(pathname, "https://api.juejin.cn");
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch(url.href, {
            method: "POST",
            credentials: "include",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body ?? {})
          });
          if (!response.ok) throw new Error();
          const payload = await response.json();
          if (!payload || typeof payload.err_no !== "number") throw new Error();
          return { errNo: payload.err_no, errMsg: String(payload.err_msg ?? "") };
        } catch {
          // 不让请求 URL、响应正文或 Cookie 进入日志。
          throw new Error("掘金接口请求未能完成或响应无效");
        } finally {
          clearTimeout(timer);
        }
      },
      { pathname, body, query }
    );
    return result;
  }

  async function digg(itemId, itemType) {
    const result = await callApi("/interact_api/v1/digg/save", {
      item_id: itemId,
      item_type: itemType
    });
    if (result.errNo === 0) return { status: "liked" };
    if (/已.*(赞|点赞)|重复/.test(result.errMsg)) return { status: "already" };
    throw new Error("点赞未能完成");
  }

  async function dwellAndScroll(page, dwellMs) {
    const steps = 4;
    const stepMs = Math.max(500, Math.floor(dwellMs / steps));
    for (let i = 0; i < steps; i += 1) {
      await page.mouse.wheel(0, 500 + Math.floor(Math.random() * 500)).catch(() => {});
      await page.waitForTimeout(stepMs);
    }
  }

  // 滚动加载并累积 ID：信息流是无限滚动/虚拟列表，只抓首屏凑不够每日量。
  async function collectIds(url, pattern, scrollTimes) {
    const page = await getPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    if (ensurePageHealthy) await ensurePageHealthy(page);
    const ids = new Set();
    const collect = async () => {
      const found = await page.evaluate((source) => {
        const regex = new RegExp(source);
        const collected = [];
        for (const anchor of document.querySelectorAll("a[href]")) {
          const match = anchor.getAttribute("href")?.match(regex);
          if (match) collected.push(match[1]);
        }
        return collected;
      }, pattern);
      for (const id of found) ids.add(id);
    };
    await collect();
    for (let i = 0; i < scrollTimes; i += 1) {
      await page.mouse.wheel(0, 1400).catch(() => {});
      await page.waitForTimeout(900);
      await collect();
    }
    return [...ids];
  }

  return {
    async listArticleIds() {
      return collectIds("https://juejin.cn/", "/post/(\\d+)", ARTICLE_SCROLL_TIMES);
    },
    async readArticle(id, { dwellMs }) {
      const page = await getPage();
      await page.goto(`https://juejin.cn/post/${id}`, {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });
      await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
      if (ensurePageHealthy) await ensurePageHealthy(page);
      await dwellAndScroll(page, dwellMs);
      const { bodyText, title } = await page.evaluate(() => {
        const heading = document.querySelector("h1")?.innerText || "";
        const fallback = (document.title || "").replace(/\s*[-|]\s*掘金.*$/, "");
        return {
          bodyText: document.body?.innerText || "",
          title: (heading || fallback).replace(/\s+/g, " ").trim().slice(0, 80)
        };
      });
      return { alreadyLiked: bodyText.includes("已赞"), title };
    },
    likeArticle: (id) => digg(id, 2),
    async listPinIds({ dwellMs }) {
      const ids = await collectIds("https://juejin.cn/pins", "/pin/(\\d+)", PIN_SCROLL_TIMES);
      const page = await getPage();
      await dwellAndScroll(page, Math.min(dwellMs, 20000));
      return ids;
    },
    likePin: (id) => digg(id, 4),
    async commentArticle(id, text) {
      const result = await callApi("/interact_api/v1/comment/publish", {
        item_id: id,
        item_type: 2,
        comment_content: text,
        comment_pics: [],
        client_type: 2608
      });
      if (result.errNo !== 0) throw new Error("评论未能完成");
      return { status: "commented" };
    },
    async publishPin(text) {
      const result = await callApi("/content_api/v1/short_msg/publish", {
        content: text,
        pic_list: [],
        url: "",
        url_title: "",
        theme_ids: [],
        sync_to_org: false
      });
      if (result.errNo !== 0) throw new Error("发布沸点未能完成");
      return { status: "published" };
    },
    async close() {
      if (!pagePromise) return;
      const page = await pagePromise.catch(() => null);
      await page?.close().catch(() => {});
      pagePromise = null;
    }
  };
}

export async function runActivity(context, {
  env = process.env,
  ensurePageHealthy,
  random,
  sleep,
  log,
  now,
  stateFile
} = {}) {
  const config = parseActivityConfig(env);
  if (!config.enabled || config.dryRun) {
    return runActivityWithDriver(null, config, { random, sleep, log, now, stateFile });
  }
  const driver = createActivityDriver(context, { ensurePageHealthy });
  try {
    return await runActivityWithDriver(driver, config, { random, sleep, log, now, stateFile });
  } finally {
    await driver.close();
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STATUS_ICONS = {
  success: "✅",
  partial: "⚠️",
  failed: "❌",
  disabled: "⏭️",
  dry_run: "🧪"
};

export function formatActivityLines(result) {
  if (!result || typeof result !== "object") return ["❌ 高活日常结果无效"];
  const icon = STATUS_ICONS[result.status] ?? "⚪";
  const message = typeof result.message === "string" ? result.message : "高活日常未执行";
  return [`${icon} ${escapeHtml(message)}`];
}
