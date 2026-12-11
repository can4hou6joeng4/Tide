// 掘金「高活跃」日常行为模块。
//
// 依据掘金官方公告：活跃度综合参考阅读、点赞、评论、发布沸点、发布文章，
// 具体算法与分值不公开，目的是避免刷量；上月活跃情况决定本月部分商品的
// 兑换资格。因此这里刻意采用克制、拟人的低量节奏（每日个位数阅读、
// 1–2 个点赞、沸点互动至多 1 次），并对所有可配置量设置硬上限，
// 配置写得再大也会被钳制，避免把账号推向刷量判定。
// 评论与发布沸点默认关闭，且只使用用户自己提供的文案，不生成垃圾内容。
// 本模块任何失败都只反映在自身结果里，不影响签到 / 抽奖 / 兑换主流程。

const CAPS = {
  read: 5,
  like: 2,
  pinLike: 2,
  comment: 1,
  pinPublish: 1,
  dwellSeconds: 90,
  gapSeconds: 60
};

function parseBoolean(value, defaultValue = false) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

function parseCount(value, defaultValue, cap) {
  const text = String(value ?? "").trim();
  if (!text) return defaultValue;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(cap, Math.max(0, Math.trunc(parsed)));
}

function range(env, minName, maxName, defaultMin, defaultMax, cap) {
  let min = parseCount(env[minName], defaultMin, cap);
  let max = parseCount(env[maxName], defaultMax, cap);
  if (min > max) [min, max] = [max, min];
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
  return {
    enabled: parseBoolean(env.JUEJIN_ACTIVITY_ENABLED),
    dryRun: parseBoolean(env.JUEJIN_ACTIVITY_DRY_RUN),
    read: range(env, "JUEJIN_ACTIVITY_READ_MIN", "JUEJIN_ACTIVITY_READ_MAX", 3, 5, CAPS.read),
    like: range(env, "JUEJIN_ACTIVITY_LIKE_MIN", "JUEJIN_ACTIVITY_LIKE_MAX", 1, 2, CAPS.like),
    pinLike: range(env, "JUEJIN_ACTIVITY_PIN_LIKE_MIN", "JUEJIN_ACTIVITY_PIN_LIKE_MAX", 0, 1, CAPS.pinLike),
    commentEnabled: parseBoolean(env.JUEJIN_ACTIVITY_COMMENT_ENABLED),
    commentTexts: parseTexts(env.JUEJIN_ACTIVITY_COMMENT_TEXTS),
    pinPublishEnabled: parseBoolean(env.JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED),
    pinTexts: parseTexts(env.JUEJIN_ACTIVITY_PIN_TEXTS),
    dwellSeconds: range(env, "JUEJIN_ACTIVITY_DWELL_MIN_SECONDS", "JUEJIN_ACTIVITY_DWELL_MAX_SECONDS", 20, 45, CAPS.dwellSeconds),
    gapSeconds: range(env, "JUEJIN_ACTIVITY_GAP_MIN_SECONDS", "JUEJIN_ACTIVITY_GAP_MAX_SECONDS", 8, 25, CAPS.gapSeconds)
  };
}

function randomInt({ min, max }, random) {
  if (max <= min) return min;
  return min + Math.floor(random() * (max - min + 1));
}

export function planActivity(config, random = Math.random) {
  const read = randomInt(config.read, random);
  return {
    read,
    // 点赞数不超过计划阅读数，只赞真正打开读过的内容。
    like: Math.min(read, randomInt(config.like, random)),
    pinLike: randomInt(config.pinLike, random),
    comment: config.commentEnabled && config.commentTexts.length > 0 && read > 0 ? 1 : 0,
    pinPublish: config.pinPublishEnabled && config.pinTexts.length > 0 ? 1 : 0
  };
}

function shuffled(items, random) {
  const copy = [...new Set(items)];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runActivityWithDriver(driver, config, {
  random = Math.random,
  sleep = defaultSleep,
  log = console.log
} = {}) {
  if (!config.enabled) {
    return { status: "disabled", message: "未启用高活日常", counts: null, planned: null };
  }
  const planned = planActivity(config, random);
  if (config.dryRun) {
    return {
      status: "dry_run",
      message: `演练模式：计划阅读 ${planned.read} 篇、点赞 ${planned.like} 篇、沸点点赞 ${planned.pinLike} 次，未执行任何账号操作`,
      counts: { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 },
      planned
    };
  }

  const counts = { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 };
  const failures = [];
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
      readArticles.push({ id, alreadyLiked: Boolean(result?.alreadyLiked) });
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

  if (planned.comment > 0 && readArticles.length > 0) {
    const text = config.commentTexts[Math.floor(random() * config.commentTexts.length)];
    try {
      await driver.commentArticle(readArticles[0].id, text);
      counts.comment += 1;
    } catch {
      failures.push("评论失败");
    }
    await gap();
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

  if (planned.pinPublish > 0) {
    const text = config.pinTexts[Math.floor(random() * config.pinTexts.length)];
    try {
      await driver.publishPin(text);
      counts.pinPublish += 1;
    } catch {
      failures.push("发布沸点失败");
    }
  }

  const done = counts.read + counts.like + counts.pinLike + counts.comment + counts.pinPublish;
  const status = failures.length === 0 ? "success" : done > 0 ? "partial" : "failed";
  const message =
    `阅读 ${counts.read}/${planned.read} 篇，点赞 ${counts.like}/${planned.like} 篇，` +
    `沸点点赞 ${counts.pinLike}/${planned.pinLike} 次` +
    (planned.comment > 0 ? `，评论 ${counts.comment}/1 条` : "") +
    (planned.pinPublish > 0 ? `，发布沸点 ${counts.pinPublish}/1 条` : "") +
    (failures.length > 0 ? `；${[...new Set(failures)].join("、")}` : "");
  log(`高活日常：${message}`);
  return { status, message, counts, planned };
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

  async function collectIds(url, pattern) {
    const page = await getPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    if (ensurePageHealthy) await ensurePageHealthy(page);
    return page.evaluate((source) => {
      const regex = new RegExp(source);
      const ids = [];
      for (const anchor of document.querySelectorAll("a[href]")) {
        const match = anchor.getAttribute("href")?.match(regex);
        if (match) ids.push(match[1]);
      }
      return [...new Set(ids)];
    }, pattern);
  }

  return {
    async listArticleIds() {
      return collectIds("https://juejin.cn/", "/post/(\\d+)");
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
      const bodyText = await page.evaluate(() => document.body?.innerText || "");
      return { alreadyLiked: bodyText.includes("已赞") };
    },
    likeArticle: (id) => digg(id, 2),
    async listPinIds({ dwellMs }) {
      const ids = await collectIds("https://juejin.cn/pins", "/pin/(\\d+)");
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
  log
} = {}) {
  const config = parseActivityConfig(env);
  if (!config.enabled || config.dryRun) {
    return runActivityWithDriver(null, config, { random, sleep, log });
  }
  const driver = createActivityDriver(context, { ensurePageHealthy });
  try {
    return await runActivityWithDriver(driver, config, { random, sleep, log });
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
