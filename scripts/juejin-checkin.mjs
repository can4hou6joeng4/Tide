import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runRedemption, formatRedemptionLines } from "./juejin-redeem.mjs";

const TELEGRAM_BASE_URL = "https://api.telegram.org";
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, "..");
const LOCAL_ENV_PATH = path.join(PROJECT_ROOT, ".env.local");
const DEBUG_DIR = path.join(PROJECT_ROOT, "debug");

function stripQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

function loadEnvFile(filePath) {
  if (!existsSync(filePath)) {
    return;
  }

  const content = readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const normalizedLine = line.startsWith("export ") ? line.slice(7).trim() : line;
    const separatorIndex = normalizedLine.indexOf("=");

    if (separatorIndex <= 0) {
      continue;
    }

    const key = normalizedLine.slice(0, separatorIndex).trim();

    if (!key || process.env[key]) {
      continue;
    }

    const value = normalizedLine.slice(separatorIndex + 1).trim();
    process.env[key] = stripQuotes(value);
  }
}

loadEnvFile(LOCAL_ENV_PATH);

function getEnv(name) {
  return process.env[name]?.trim() || "";
}

function getRequiredEnv(name) {
  const value = getEnv(name);

  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }

  return value;
}

function getSummaryPath() {
  return getEnv("JUEJIN_SUMMARY_PATH") || path.join(PROJECT_ROOT, "juejin-run-summary.json");
}

function getNotificationMarkerPath() {
  return getEnv("JUEJIN_NOTIFICATION_SENT_PATH") || path.join(PROJECT_ROOT, ".telegram-notification-sent");
}

async function recordSummary(summary) {
  const payload = {
    updatedAt: new Date().toISOString(),
    // 运行身份用于兜底通知拒绝上一轮遗留的摘要。
    runId: getEnv("GITHUB_RUN_ID") || null,
    runAttempt: getEnv("GITHUB_RUN_ATTEMPT") || null,
    summary
  };

  writeFileSync(getSummaryPath(), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function markNotificationSent() {
  writeFileSync(
    getNotificationMarkerPath(),
    `${JSON.stringify({ runId: getEnv("GITHUB_RUN_ID") || null, sentAt: new Date().toISOString() })}\n`,
    "utf8"
  );
}

function hasNotificationSent() {
  const markerPath = getNotificationMarkerPath();
  if (!existsSync(markerPath)) return false;
  const runId = getEnv("GITHUB_RUN_ID");
  if (!runId) return true;
  try {
    const marker = JSON.parse(readFileSync(markerPath, "utf8"));
    // 旧格式或上一轮的标记不能抑制本轮兜底通知。
    return marker?.runId === runId;
  } catch {
    return false;
  }
}

function toNumber(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }

  return null;
}

function parseBooleanEnv(name, defaultValue = false) {
  const value = getEnv(name).toLowerCase();

  if (!value) {
    return defaultValue;
  }

  if (["1", "true", "yes", "on"].includes(value)) {
    return true;
  }

  if (["0", "false", "no", "off"].includes(value)) {
    return false;
  }

  return defaultValue;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function truncateText(value, maxLength = 600) {
  const text = String(value ?? "").trim();

  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength - 1)}…`;
}

function parseCookieString(cookieString) {
  // 允许只填裸 sessionid 值（例如 ~/.env 里存的就是纯值），自动补上 cookie 名。
  const normalized = cookieString.includes("=")
    ? cookieString
    : `sessionid=${cookieString}`;

  return normalized
    .split(";")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      const separatorIndex = item.indexOf("=");

      if (separatorIndex <= 0) {
        return null;
      }

      return {
        name: item.slice(0, separatorIndex),
        value: item.slice(separatorIndex + 1),
        domain: ".juejin.cn",
        path: "/",
        httpOnly: true,
        secure: true,
        sameSite: "Lax"
      };
    })
    .filter(Boolean);
}

async function parseJsonResponse(response, label) {
  const text = await response.text();

  if (!text) {
    throw new Error(`${label} returned an empty response body`);
  }

  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} returned invalid JSON: ${text.slice(0, 200)}`);
  }
}

function ensureJuejinSuccess(payload, label) {
  if (payload?.err_no === 0) {
    return payload.data;
  }

  throw new Error(`${label} failed: ${payload?.err_msg || "Unknown Juejin API error"}`);
}

function formatCheckInSummary(data, counts, points) {
  if (!data || typeof data !== "object") {
    return "签到成功";
  }

  const parts = [];
  const incrPoint = toNumber(data.incr_point);
  const sumPoint = toNumber(points);
  const contCount = toNumber(counts?.cont_count);

  if (incrPoint !== null) {
    parts.push(`本次 +${incrPoint} 矿石`);
  }

  if (sumPoint !== null) {
    parts.push(`总矿石 ${sumPoint}`);
  }

  if (contCount !== null) {
    parts.push(`连续签到 ${contCount} 天`);
  }

  return parts.length > 0 ? `签到成功：${parts.join("，")}` : "签到成功";
}

function formatLotterySummary(data, freeCountAfter) {
  if (!data || typeof data !== "object") {
    return "免费抽奖成功";
  }

  const parts = [];
  const lotteryName = data.lottery_name || data.lottery_type_name || "";
  const drawLuckyValue = toNumber(data.draw_lucky_value);
  const totalLuckyValue = toNumber(data.total_lucky_value);

  if (lotteryName) {
    parts.push(`奖品 ${lotteryName}`);
  }

  if (drawLuckyValue !== null) {
    parts.push(`幸运值 +${drawLuckyValue}`);
  }

  if (totalLuckyValue !== null) {
    parts.push(`总幸运值 ${totalLuckyValue}`);
  }

  if (typeof freeCountAfter === "number") {
    parts.push(`剩余免费次数 ${freeCountAfter}`);
  }

  return parts.length > 0 ? `免费抽奖成功：${parts.join("，")}` : "免费抽奖成功";
}

function buildDefaultSummary() {
  return {
    status: "success",
    mode: getEnv("TASK_MODE") === "redeem-check" ? "redeem-check" : "daily",
    trigger: getEnv("GITHUB_EVENT_NAME") || "local",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    checkIn: null,
    lottery: null,
    redemption: null,
    points: null,
    pointsCheckedAt: null,
    counts: null,
    warnings: [],
    errorMessage: ""
  };
}

function capturePromise(promise) {
  return promise.then(
    (value) => ({ status: "fulfilled", value }),
    (reason) => ({ status: "rejected", reason })
  );
}

function unwrapCaptured(result) {
  if (result.status === "fulfilled") {
    return result.value;
  }

  throw result.reason;
}

async function waitForJuejinResponse(page, { pathname, method = "GET", timeout = 45000 }) {
  const response = await page.waitForResponse(
    (candidate) => {
      try {
        const url = new URL(candidate.url());
        return (
          url.hostname === "api.juejin.cn" &&
          url.pathname === pathname &&
          candidate.request().method() === method
        );
      } catch {
        return false;
      }
    },
    { timeout }
  );

  const payload = await parseJsonResponse(response, pathname);
  return ensureJuejinSuccess(payload, pathname);
}

async function ensurePageHealthy(page, expectedTitle) {
  const title = await page.title();
  const bodyText = await page.evaluate(() => document.body?.innerText || "");

  if (!title.trim() && !bodyText.trim()) {
    throw new Error(`Juejin page rendered empty: ${page.url()}`);
  }

  if (expectedTitle && !title.includes(expectedTitle)) {
    throw new Error(`Unexpected Juejin page title: ${title}`);
  }

  if (/访问异常，请稍后再试|前往申诉|与稀土掘金运营同学联系/i.test(bodyText)) {
    throw new Error(`Juejin blocked the browser session: ${bodyText.slice(0, 120)}`);
  }
}

async function captureDiagnostics(page, label) {
  if (!page) {
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const base = path.join(DEBUG_DIR, `${label}-${stamp}`);
  await mkdir(DEBUG_DIR, { recursive: true }).catch(() => {});

  let url = "";
  try {
    url = page.url();
  } catch {}
  await writeFile(`${base}.url.txt`, url || "(unavailable)").catch(() => {});

  if (typeof page.isClosed === "function" && page.isClosed()) {
    return;
  }

  await page
    .screenshot({ path: `${base}.png`, fullPage: true })
    .catch(() => {});
  await page
    .content()
    .then((html) => writeFile(`${base}.html`, html))
    .catch(() => {});
}

async function createBrowserContext() {
  // 延迟加载 Playwright：依赖安装失败时，notify:fallback 仍能发出兜底通知。
  const { chromium } = await import("playwright");
  const cookie = getRequiredEnv("JUEJIN_COOKIE");
  const headless = parseBooleanEnv("JUEJIN_HEADLESS", false);
  const browser = await chromium.launch({
    headless,
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-dev-shm-usage",
      "--no-sandbox"
    ]
  });

  const context = await browser.newContext({
    locale: "zh-CN",
    timezoneId: "Asia/Shanghai",
    userAgent: getEnv("JUEJIN_USER_AGENT") || DEFAULT_USER_AGENT,
    viewport: { width: 1440, height: 960 }
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", {
      get: () => undefined
    });
    Object.defineProperty(navigator, "languages", {
      get: () => ["zh-CN", "zh", "en-US", "en"]
    });
    Object.defineProperty(navigator, "plugins", {
      get: () => [1, 2, 3, 4, 5]
    });

    window.chrome = window.chrome || { runtime: {} };
  });

  await context.setExtraHTTPHeaders({
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"
  });

  await context.addCookies(parseCookieString(cookie));

  return { browser, context };
}

async function runCheckIn(context, summary) {
  const page = await context.newPage();

  try {
    const todayStatusPromise = capturePromise(
      waitForJuejinResponse(page, {
        pathname: "/growth_api/v2/get_today_status"
      })
    );
    const countsPromise = waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/get_counts"
    }).catch(() => null);
    const pointPromise = waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/get_cur_point"
    }).catch(() => null);

    await page.goto("https://juejin.cn/user/center/signin", {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await ensurePageHealthy(page, "每日签到");

    const button = page.getByRole("button", { name: /立即签到|今日已签到/ }).first();
    await button.waitFor({ state: "visible", timeout: 30000 });

    const todayStatus = unwrapCaptured(await todayStatusPromise);
    const initialCounts = await countsPromise;
    const initialPoint = await pointPromise;

    if (toNumber(initialPoint) !== null) {
      summary.points = toNumber(initialPoint);
    }

    const buttonText = ((await button.textContent()) || "").trim();
    if (todayStatus === true || buttonText.includes("今日已签到")) {
      summary.checkIn = {
        status: "already_checked_in",
        message: "今日已签到，本次未提交签到",
        counts: initialCounts
      };
      console.log(summary.checkIn.message);
      return;
    }

    const checkInResponsePromise = capturePromise(
      waitForJuejinResponse(page, {
        pathname: "/growth_api/v1/check_in",
        method: "POST"
      })
    );
    const countsAfterPromise = waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/get_counts"
    }).catch(() => null);
    const pointAfterPromise = waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/get_cur_point"
    }).catch(() => null);

    await button.click();

    const [checkInResult, countsAfter, pointAfter] = await Promise.all([
      checkInResponsePromise,
      countsAfterPromise,
      pointAfterPromise
    ]);
    const checkInData = unwrapCaptured(checkInResult);

    const nextPoint = toNumber(pointAfter);
    if (nextPoint !== null) {
      summary.points = nextPoint;
    }

    summary.checkIn = {
      status: "success",
      message: formatCheckInSummary(checkInData, countsAfter, pointAfter),
      data: checkInData,
      counts: countsAfter
    };
    console.log(summary.checkIn.message);
  } catch (error) {
    await captureDiagnostics(page, "checkin");
    throw error;
  } finally {
    await page.close().catch(() => {});
  }
}

async function runLottery(context, summary) {
  const page = await context.newPage();

  try {
    const configPromise = capturePromise(
      waitForJuejinResponse(page, {
        pathname: "/growth_api/v1/lottery_config/get"
      })
    );

    await page.goto("https://juejin.cn/user/center/lottery", {
      waitUntil: "domcontentloaded",
      timeout: 60000
    });
    await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
    await ensurePageHealthy(page, "幸运抽奖");

    const config = unwrapCaptured(await configPromise);
    const freeCount = toNumber(config?.free_count) ?? 0;
    const pointCost = toNumber(config?.point_cost);

    if (freeCount <= 0) {
      summary.lottery = {
        status: "skipped",
        message: pointCost
          ? `当前没有免费抽奖次数，单次抽奖需 ${pointCost} 矿石`
          : "当前没有免费抽奖次数"
      };
      console.log(summary.lottery.message);
      return;
    }

    const drawResponsePromise = capturePromise(
      waitForJuejinResponse(page, {
        pathname: "/growth_api/v1/lottery/draw",
        method: "POST"
      })
    );
    const configAfterPromise = waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/lottery_config/get"
    }).catch(() => null);

    await page.evaluate(() => {
      const target = document.querySelectorAll(".turntable-item.lottery")[0];

      if (!target) {
        throw new Error("Cannot find the free lottery trigger");
      }

      target.click();
    });

    const [drawResult, nextConfig] = await Promise.all([drawResponsePromise, configAfterPromise]);
    const drawData = unwrapCaptured(drawResult);
    const freeCountAfter = toNumber(nextConfig?.free_count);

    summary.lottery = {
      status: "success",
      message: formatLotterySummary(drawData, freeCountAfter),
      data: drawData,
      freeCountAfter
    };
    console.log(summary.lottery.message);
  } catch (error) {
    await captureDiagnostics(page, "lottery");
    throw error;
  } finally {
    await page.close().catch(() => {});
  }
}

async function runRedeem(context, summary) {
  if (!parseBooleanEnv("JUEJIN_REDEEM_ENABLED")) {
    summary.redemption = { status: "disabled", message: "未启用福利兑换" };
    return;
  }

  let address;
  const configuredAddress = getEnv("JUEJIN_REDEEM_ADDRESS");
  if (configuredAddress) {
    try {
      address = JSON.parse(configuredAddress);
      if (!address || typeof address !== "object" || Array.isArray(address)) throw new Error();
    } catch {
      throw new Error("收货地址配置无效，请检查 JUEJIN_REDEEM_ADDRESS Secret");
    }
  }
  const maxPoints = Number(getEnv("JUEJIN_REDEEM_MAX_POINTS") || "400000");
  if (!Number.isSafeInteger(maxPoints) || maxPoints <= 0) {
    throw new Error("JUEJIN_REDEEM_MAX_POINTS 必须是正整数");
  }

  const page = await context.newPage();
  const query = { aid: "2608", spider: "0" };
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== "https://api.juejin.cn") return;
    // 只复用网页已生成的设备标识，不读取 Cookie 或持久化签名参数。
    const uuid = url.searchParams.get("uuid");
    if (uuid) query.uuid = uuid;
  });
  try {
    const listReady = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === "https://api.juejin.cn" &&
        url.pathname === "/growth_api/v1/get_benefit_page";
    }, { timeout: 25000 }).catch(() => null);
    await page.goto("https://juejin.cn/user/center/welfare?type=1", {
      waitUntil: "domcontentloaded", timeout: 45000
    });
    await listReady;
    await ensurePageHealthy(page, "福利兑换");

    const callApi = (pathname, body, method = body === undefined ? "GET" : "POST") => page.evaluate(
      async ({ pathname, body, method, query }) => {
        const url = new URL(pathname, "https://api.juejin.cn");
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch(url.href, {
            method, credentials: "include", signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) })
          });
          if (!response.ok) throw new Error();
          const result = await response.json();
          if (!result || typeof result.err_no !== "number") throw new Error();
          return result;
        } catch {
          // 不让请求 URL、响应正文、地址或 Cookie 进入日志。
          throw new Error("掘金接口请求未能完成或响应无效");
        } finally {
          clearTimeout(timer);
        }
      }, { pathname, body, method, query }
    );

    summary.redemption = await runRedemption({
      callApi,
      enabled: true,
      dryRun: parseBooleanEnv("JUEJIN_REDEEM_DRY_RUN"),
      targetName: getEnv("JUEJIN_REDEEM_TARGET") || "富光吨杯桶-随机颜色",
      maxPoints,
      address,
      stateFile: getEnv("JUEJIN_REDEEM_STATE_PATH") ||
        path.join(PROJECT_ROOT, ".juejin-redeem-state", "state.json")
    });
    console.log(`福利兑换阶段结果：${summary.redemption.message}`);
  } catch {
    throw new Error("福利兑换检查失败，请检查登录态、地址配置或站点访问状态");
  } finally {
    // 兑换页不生成截图或 HTML artifact，避免收货信息随公开仓库日志泄露。
    await page.close().catch(() => {});
  }
}

async function readAccountSnapshot(context) {
  const page = await context.newPage();
  try {
    // 所有写操作结束后，通过新页面的正常请求读取余额和签到统计。
    const pointsPromise = capturePromise(waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/get_cur_point", timeout: 20000
    }));
    const countsPromise = capturePromise(waitForJuejinResponse(page, {
      pathname: "/growth_api/v1/get_counts", timeout: 20000
    }));
    await page.goto("https://juejin.cn/user/center/signin", {
      waitUntil: "domcontentloaded", timeout: 45000
    });
    await ensurePageHealthy(page, "每日签到");
    const [points, counts] = await Promise.all([pointsPromise, countsPromise]);
    return {
      points: points.status === "fulfilled" ? points.value : null,
      counts: counts.status === "fulfilled" ? counts.value : null
    };
  } finally {
    // 只采集统计数据，不保存可能含个人信息的页面快照。
    await page.close().catch(() => {});
  }
}

function nonnegativeInteger(value) {
  const number = toNumber(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : null;
}

async function refreshAccountSummary(context, summary, readAccount) {
  // 即使刷新失败，也不能将签到时的余额继续标为当前余额。
  summary.points = null;
  summary.pointsCheckedAt = null;
  summary.counts = null;
  let snapshot;
  try {
    if (context) snapshot = await readAccount(context);
  } catch {
    // 使用固定提示，避免把页面、URL 或接口异常正文传入通知。
  }
  const points = nonnegativeInteger(snapshot?.points);
  if (points !== null) {
    summary.points = points;
    summary.pointsCheckedAt = new Date().toISOString();
  } else {
    summary.warnings.push("最终矿石余额未能核实，未展示旧余额");
  }
  const contCount = nonnegativeInteger(snapshot?.counts?.cont_count);
  const sumCount = nonnegativeInteger(snapshot?.counts?.sum_count);
  const counts = {};
  if (contCount !== null) counts.cont_count = contCount;
  if (sumCount !== null) counts.sum_count = sumCount;
  if (Object.keys(counts).length > 0) {
    summary.counts = counts;
  } else {
    summary.warnings.push("最终签到统计未能核实");
  }
}

function getRunUrl() {
  const serverUrl = getEnv("GITHUB_SERVER_URL");
  const repository = getEnv("GITHUB_REPOSITORY");
  const runId = getEnv("GITHUB_RUN_ID");

  if (!serverUrl || !repository || !runId) {
    return "";
  }

  return `${serverUrl}/${repository}/actions/runs/${runId}`;
}

function formatRunTime(timestamp) {
  const date = new Date(timestamp);
  if (!Number.isFinite(date.getTime())) return "未知时间";
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(date);
}

function getTaskStatusIcon(status) {
  switch (status) {
    case "success":
      return "✅";
    case "already_checked_in":
      return "☑️";
    case "skipped":
      return "⏭️";
    case "failed":
      return "❌";
    default:
      return "⚪";
  }
}

function buildCheckInLines(summary, escape = escapeHtml) {
  const checkIn = summary.checkIn;

  if (!checkIn) {
    return ["⚪ 未执行"];
  }

  const title = checkIn.status === "success" ? "签到成功" : checkIn.message || "未执行";
  const lines = [`${getTaskStatusIcon(checkIn.status)} ${escape(title)}`];
  const incrPoint = toNumber(checkIn.data?.incr_point);
  // 只展示收尾核实的统计，避免把签到前的旧值当成最终数据。
  const counts = summary.counts;
  const contCount = toNumber(counts?.cont_count);
  const sumCount = toNumber(counts?.sum_count);

  if (checkIn.status === "success" && incrPoint !== null) {
    lines.push(`• 本次获得：${incrPoint} 矿石`);
  }

  const countPrefix = summary.fallback ? "上次记录" : "";
  if (contCount !== null) {
    lines.push(`• ${countPrefix}连续签到：${contCount} 天`);
  }
  if (sumCount !== null) {
    lines.push(`• ${countPrefix}累计签到：${sumCount} 天`);
  }

  return lines;
}

function buildLotteryLines(summary, escape = escapeHtml) {
  const lottery = summary.lottery;

  if (!lottery) {
    return ["⚪ 未执行"];
  }

  const title = lottery.status === "success" ? "免费抽奖成功" : lottery.message || "未执行";
  const lines = [`${getTaskStatusIcon(lottery.status)} ${escape(title)}`];
  const lotteryName = lottery.data?.lottery_name || lottery.data?.lottery_type_name || "";
  const drawLuckyValue = toNumber(lottery.data?.draw_lucky_value);
  const totalLuckyValue = toNumber(lottery.data?.total_lucky_value);
  const freeCountAfter = toNumber(lottery.freeCountAfter);

  if (lottery.status === "success" && lotteryName) {
    lines.push(`• 奖品：${escape(lotteryName)}`);
  }

  if (lottery.status === "success" && drawLuckyValue !== null) {
    lines.push(`• 幸运值：+${drawLuckyValue}`);
  }

  if (lottery.status === "success" && totalLuckyValue !== null) {
    lines.push(`• 累计幸运值：${totalLuckyValue}`);
  }

  if (lottery.status === "success" && freeCountAfter !== null) {
    lines.push(`• 剩余免费次数：${freeCountAfter}`);
  }

  if (lottery.status === "failed" && lottery.errorMessage) {
    lines.push(`• 异常：${escape(truncateText(lottery.errorMessage, 180))}`);
  }

  return lines;
}

function getRunOutcome(summary) {
  if (summary.redemption?.status === "unknown") {
    return { icon: "🔴", label: "需要核对 · 兑换结果未知" };
  }
  // 先判断业务结果，通知状态只能作为附加信息，不能覆盖业务结论。
  if (summary.checkIn?.status === "failed" || summary.redemption?.status === "failed") {
    return { icon: "🔴", label: "任务异常 · 请查看分项结果" };
  }
  if (summary.lottery?.status === "failed") {
    return { icon: "🟡", label: "部分完成 · 抽奖未完成" };
  }
  if (summary.notification?.status === "failed") {
    return { icon: "🟡", label: "任务完成 · 通知发送失败" };
  }
  if (summary.mode === "redeem-check") {
    return { icon: summary.warnings?.length ? "🟡" : "🟢", label: "检查完成 · 未提交兑换" };
  }
  // 明确区分“流程正常结束”和“奖品已兑换”，避免把跳过状态读成成功。
  const redemptionOutcome = {
    success: ["🟢", "任务完成 · 兑换成功"],
    already_redeemed: ["🟢", "任务完成 · 已有获得记录，本次未提交"],
    disabled: ["🟢", "任务完成 · 福利兑换未启用"],
    sold_out: ["🟡", "任务完成 · 今日已售罄，本次未提交"],
    ineligible: ["🟡", "任务完成 · 暂无兑换资格，本次未提交"],
    insufficient_points: ["🟡", "任务完成 · 矿石不足，本次未提交"],
    address_required: ["🟡", "任务完成 · 缺少收货地址，本次未提交"],
    attempted_today: ["🟡", "任务完成 · 今日已尝试，本次未重复提交"],
    dry_run: ["🟡", "任务完成 · 仅演练未兑换"]
  }[summary.redemption?.status];
  if (redemptionOutcome) {
    const [icon, label] = redemptionOutcome;
    return { icon: icon === "🟢" && summary.warnings?.length ? "🟡" : icon, label };
  }
  if (summary.redemption) return { icon: "🟡", label: "任务完成 · 本次未兑换" };
  // 兜底：状态机出现了未识别为失败的异常，但不能向用户报成功。
  if (summary.status === "failed") return { icon: "🔴", label: "任务异常 · 请查看分项结果" };
  return { icon: summary.warnings?.length ? "🟡" : "🟢", label: "任务完成" };
}

function escapeMarkdown(value) {
  return escapeHtml(value).replace(/[\\`*_{}\[\]()#+.!|\-]/g, "\\$&");
}

function buildRunReport(summary, format = "telegram") {
  const markdown = format === "markdown";
  const plain = format === "text";
  const escape = plain ? String : markdown ? escapeMarkdown : escapeHtml;
  const bold = (text) => plain ? text : markdown ? `**${text}**` : `<b>${text}</b>`;
  const code = (text) => plain ? text : markdown ? `\`${text}\`` : `<code>${text}</code>`;
  const lines = [];
  const outcome = getRunOutcome(summary);
  const checkOnly = summary.mode === "redeem-check";
  const title = checkOnly ? "掘金兑换检查播报" : "掘金每日任务播报";
  const trigger = { schedule: "定时调度", workflow_dispatch: "手动触发", local: "本地运行" }[summary.trigger] || "其他触发";

  lines.push(bold(title));
  lines.push(`${outcome.icon} ${bold(outcome.label)}`);
  if (summary.fallback) {
    lines.push("本条为兜底通知：主任务或主通知未正常完成，以下保留最后一次记录的结果。");
  } else if (summary.notification?.status === "failed") {
    lines.push("通知：主 Telegram 通知发送失败，兜底步骤将补发。");
  }
  lines.push(`运行模式：${checkOnly ? "仅检查兑换（不签到、不抽奖、不提交兑换）" : "每日任务"}`);
  lines.push(`触发方式：${trigger}`);
  if (summary.startedAt) lines.push(`🕒 ${bold("任务开始（北京时间）")}：${formatRunTime(summary.startedAt)}`);
  if (summary.finishedAt) lines.push(`🕒 ${bold("任务操作结束（北京时间）")}：${formatRunTime(summary.finishedAt)}`);
  if (!summary.startedAt && !summary.finishedAt) {
    lines.push(`🕒 ${bold("通知生成（北京时间）")}：${formatRunTime(new Date().toISOString())}`);
  }
  lines.push("");
  lines.push(`📅 ${bold("签到")}`);
  lines.push(...buildCheckInLines(summary, escape));
  lines.push("");
  lines.push(`🎰 ${bold("抽奖")}`);
  lines.push(...buildLotteryLines(summary, escape));
  if (summary.redemption) {
    lines.push("");
    lines.push(`🎁 ${bold("福利兑换")}`);
    lines.push(...formatRedemptionLines(summary.redemption, escape));
  }

  lines.push("");
  if (nonnegativeInteger(summary.points) !== null && summary.pointsCheckedAt) {
    const balanceLabel = summary.fallback ? "上次记录矿石余额" : "最终矿石余额";
    const checkedLabel = summary.fallback ? "上次记录核实时间" : "余额核实（北京时间）";
    lines.push(`🪙 ${bold(balanceLabel)}：${code(String(summary.points))}`);
    lines.push(`${checkedLabel}：${formatRunTime(summary.pointsCheckedAt)}`);
  } else {
    lines.push(`🪙 ${bold(summary.fallback ? "上次记录矿石余额" : "最终矿石余额")}：未能核实`);
  }
  const warnings = Array.isArray(summary.warnings) ? summary.warnings : [];
  if (warnings.length) {
    lines.push("");
    lines.push(`⚠️ ${bold("数据核实提示")}`);
    lines.push(...warnings.map((warning) => `• ${escape(warning)}`));
  }
  if (summary.errorMessage) {
    lines.push("");
    lines.push(`⚠️ ${bold("异常信息")}`);
    const error = truncateText(summary.errorMessage);
    lines.push(plain ? error : `<pre>${escapeHtml(error)}</pre>`);
  }

  const runUrl = getRunUrl();
  if (runUrl) {
    lines.push("");
    lines.push(plain ? `GitHub Actions 运行详情：${runUrl}` : `🔗 <a href="${escapeHtml(runUrl)}">查看 GitHub Actions 运行详情</a>`);
  }
  return lines.join(markdown ? "  \n" : "\n");
}

function buildTelegramMessage(summary) {
  return buildRunReport(summary);
}

function buildActionsSummary(summary) {
  return buildRunReport(summary, "markdown");
}

function writeRunReport(summary) {
  // 展示报告失败不能反过来影响任务结果，因此日志与摘要写入各自容错。
  try {
    console.log(buildRunReport(summary, "text"));
  } catch {
    console.warn("运行报告生成失败，已跳过日志输出。");
  }
  const summaryPath = getEnv("GITHUB_STEP_SUMMARY");
  if (summaryPath) {
    try {
      appendFileSync(summaryPath, `${buildActionsSummary(summary)}\n\n`, "utf8");
    } catch {
      console.warn("无法写入 GitHub Actions Job Summary，已跳过。");
    }
  }
}

async function sendTelegramNotification(summary) {
  const token = getEnv("TELEGRAM_BOT_TOKEN");
  const chatId = getEnv("TELEGRAM_CHAT_ID");

  if (!token && !chatId) {
    console.log("未配置 Telegram，跳过通知。");
    return;
  }

  if (!token || !chatId) {
    throw new Error("Telegram 配置不完整，请同时提供 TELEGRAM_BOT_TOKEN 和 TELEGRAM_CHAT_ID。");
  }

  const payload = {
    chat_id: chatId,
    text: buildTelegramMessage(summary),
    parse_mode: "HTML",
    disable_web_page_preview: true
  };

  const messageThreadId = getEnv("TELEGRAM_MESSAGE_THREAD_ID");
  if (messageThreadId) {
    const threadId = toNumber(messageThreadId);

    if (threadId === null) {
      throw new Error("TELEGRAM_MESSAGE_THREAD_ID 必须是数字。");
    }

    payload.message_thread_id = threadId;
  }

  const response = await fetch(`${TELEGRAM_BASE_URL}/bot${token}/sendMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });

  const result = await parseJsonResponse(response, "Telegram Bot API");

  if (!response.ok || result?.ok !== true) {
    throw new Error(`Telegram notification failed: ${result?.description ?? `HTTP ${response.status}`}`);
  }

  console.log("Telegram 通知发送成功。");
}

function missingSummary() {
  return {
    ...buildDefaultSummary(),
    status: "failed",
    startedAt: null,
    errorMessage: "主任务未生成运行摘要，可能在依赖安装或浏览器初始化前失败；签到、抽奖和兑换结果均未确认。"
  };
}

function readRecordedSummary() {
  const summaryPath = getSummaryPath();

  if (!existsSync(summaryPath)) return missingSummary();

  try {
    const payload = JSON.parse(readFileSync(summaryPath, "utf8"));
    // CI 中只接受本轮运行的摘要，避免把上一轮遗留结果当成这次执行。
    const runId = getEnv("GITHUB_RUN_ID");
    if (runId && payload?.runId !== runId) {
      return { ...missingSummary(), errorMessage: "运行摘要不属于本轮运行，已忽略旧结果；请查看 Actions 日志。" };
    }
    const summary = payload.summary ?? payload;
    return summary && typeof summary === "object" ? summary : missingSummary();
  } catch {
    // 摘要损坏时仍要发出兜底通知，不能静默跳过。
    return { ...missingSummary(), errorMessage: "运行摘要文件损坏，无法恢复本次结果；请查看 Actions 日志。" };
  }
}

async function runFallbackNotification() {
  if (hasNotificationSent()) {
    console.log("Telegram 通知已由主任务发送，跳过兜底通知。");
    return;
  }

  const summary = readRecordedSummary();
  summary.fallback = true;

  // 业务本身成功、只是主通知失败的记录，不能在这里被改写成业务失败。
  if (summary.status !== "failed" && summary.notification?.status !== "failed") {
    summary.status = "failed";
    summary.errorMessage ||= "GitHub Actions 主任务失败，触发 workflow 级兜底通知。";
  }

  await sendTelegramNotification(summary);
  await markNotificationSent();
  writeRunReport(summary);
}

async function runWorkflowWithDependencies({
  createBrowserContext: createContext,
  runCheckIn: runCheckInTask,
  runLottery: runLotteryTask,
  runRedeem: runRedeemTask,
  readAccountSnapshot: readAccount = readAccountSnapshot,
  sendTelegramNotification: sendNotification,
  recordSummary: recordRunSummary = recordSummary,
  markNotificationSent: markSent = markNotificationSent,
  writeRunReport: writeReport = writeRunReport,
  buildDefaultSummary: buildSummary = buildDefaultSummary,
  mode = "daily"
}) {
  const summary = buildSummary();
  summary.mode = mode;
  summary.warnings ??= [];
  let browser;
  let context;

  try {
    ({ browser, context } = await createContext());
    await runCheckInTask(context, summary);
  } catch (error) {
    summary.status = "failed";
    summary.errorMessage = error instanceof Error ? error.message : String(error);
    summary.checkIn ??= { status: "failed", message: "签到未能确认完成" };
    summary.lottery ??= {
      status: "skipped",
      message: "签到未完成，未执行抽奖"
    };
  }

  if (summary.status === "success") {
    try {
      await runLotteryTask(context, summary);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      summary.lottery = {
        status: "failed",
        message: "免费抽奖未完成，签到结果见上方",
        errorMessage
      };
      console.warn(`抽奖失败，签到已完成：${errorMessage}`);
    }
  }

  // 签到或免费抽奖失败，不妨碍独立检查福利兑换。
  if (context && runRedeemTask) {
    try {
      await runRedeemTask(context, summary);
      if (["failed", "unknown"].includes(summary.redemption?.status)) {
        summary.status = "failed";
        summary.errorMessage ||= "福利兑换未能完成，请查看兑换状态";
      }
    } catch {
      summary.redemption = { status: "failed", message: "兑换检查失败，请检查登录态或配置" };
      summary.status = "failed";
      summary.errorMessage ||= "福利兑换检查失败";
    }
  } else if (!context && runRedeemTask) {
    summary.redemption = { status: "failed", message: "浏览器未能启动，未执行兑换" };
  }

  if (context) {
    await refreshAccountSummary(context, summary, readAccount);
  } else {
    summary.points = null;
    summary.warnings.push("浏览器未能启动，最终矿石余额未能核实");
  }
  summary.finishedAt = new Date().toISOString();
  await context?.close().catch(() => {});
  await browser?.close().catch(() => {});

  let notificationSent = false;
  try {
    await sendNotification(summary);
    notificationSent = true;
  } catch (notificationError) {
    console.error(
      `Telegram 通知失败：${notificationError instanceof Error ? notificationError.message : String(notificationError)}`
    );
    // 业务结果保持原样，只记录通知状态；退出码仍为失败，交给兜底步骤补发。
    summary.notification = { status: "failed", message: "Telegram 通知发送失败" };
    summary.errorMessage ||= "任务已执行完毕，但 Telegram 通知发送失败；兜底步骤将重试通知。";
  }
  if (notificationSent) {
    try {
      await markSent();
    } catch {
      // 通知已经送达；标记写入失败只可能导致兜底重复发送一次，不能反过来判为通知失败。
      summary.warnings.push("通知已发送，但发送标记未能写入，兜底步骤可能重复发送一次");
    }
  }
  writeReport(summary);
  await recordRunSummary(summary);

  if (summary.status !== "success") {
    throw new Error(summary.errorMessage || "任务执行失败");
  }
  if (summary.notification?.status === "failed") {
    throw new Error(summary.errorMessage || "Telegram 通知发送失败");
  }
}

async function runWorkflow() {
  return runWorkflowWithDependencies({
    createBrowserContext,
    runCheckIn,
    runLottery,
    runRedeem,
    readAccountSnapshot,
    sendTelegramNotification,
    recordSummary,
    markNotificationSent,
    writeRunReport,
    buildDefaultSummary,
    mode: "daily"
  });
}

function parseCommand(args) {
  if (args.length === 0) return "daily";
  if (args.length === 1 && ["notify:fallback", "redeem:check", "redeem-check"].includes(args[0])) {
    return args[0] === "redeem-check" ? "redeem:check" : args[0];
  }
  throw new Error("未知命令；仅支持无参数、redeem:check 或 notify:fallback");
}

async function runCli() {
  const command = parseCommand(process.argv.slice(2));
  if (command === "notify:fallback") {
    return runFallbackNotification();
  }
  if (command === "redeem:check") {
    process.env.JUEJIN_REDEEM_ENABLED = "true";
    process.env.JUEJIN_REDEEM_DRY_RUN = "true";
    return runWorkflowWithDependencies({
      createBrowserContext,
      runCheckIn: async (_context, summary) => {
        summary.checkIn = { status: "skipped", message: "只检查兑换，未执行签到" };
      },
      runLottery: async (_context, summary) => {
        summary.lottery = { status: "skipped", message: "只检查兑换，未执行抽奖" };
      },
      runRedeem,
      readAccountSnapshot,
      sendTelegramNotification,
      recordSummary,
      markNotificationSent,
      writeRunReport,
      buildDefaultSummary,
      mode: "redeem-check"
    });
  }

  return runWorkflow();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli().catch((error) => {
    console.error(`任务失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

export {
  buildDefaultSummary,
  buildRunReport,
  buildTelegramMessage,
  ensurePageHealthy,
  parseCookieString,
  parseCommand,
  runRedeem,
  runFallbackNotification,
  runWorkflow,
  runWorkflowWithDependencies
};
