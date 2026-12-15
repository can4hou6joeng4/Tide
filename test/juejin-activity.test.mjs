import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  ARTICLE_SCROLL_TIMES,
  BUILTIN_COMMENT_TEMPLATES,
  BUILTIN_COMMENT_TEXTS,
  BUILTIN_PIN_TEXTS,
  buildCommentText,
  classifyArticleTopic,
  textHash,
  PIN_SCROLL_TIMES,
  beijingDateString,
  formatActivityLines,
  parseActivityConfig,
  planActivity,
  runActivityWithDriver
} from "../scripts/juejin-activity.mjs";

const noSleep = async () => {};
// 北京时间 2026-12-11 10:00。
const NOW = new Date("2026-12-11T02:00:00Z");

async function tempStateFile(t, initialState) {
  const dir = await mkdtemp(path.join(tmpdir(), "tide-activity-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(dir, { recursive: true, force: true });
  });
  const stateFile = path.join(dir, ".juejin-activity-state", "state.json");
  if (initialState !== undefined) {
    await mkdir(path.dirname(stateFile), { recursive: true });
    await writeFile(stateFile, JSON.stringify(initialState), "utf8");
  }
  return stateFile;
}

function fakeDriver(overrides = {}) {
  const calls = [];
  return {
    calls,
    // ID 数量须足够覆盖新默认上限：阅读 12 篇、沸点点赞 5 次。
    async listArticleIds() {
      calls.push(["listArticles"]);
      return Array.from({ length: 20 }, (_, i) => String(i + 1));
    },
    async readArticle(id) {
      calls.push(["read", id]);
      return { alreadyLiked: false, title: `文章标题${id}` };
    },
    async likeArticle(id) { calls.push(["like", id]); return { status: "liked" }; },
    async listPinIds() {
      calls.push(["listPins"]);
      return Array.from({ length: 10 }, (_, i) => String(101 + i));
    },
    async likePin(id) { calls.push(["likePin", id]); return { status: "liked" }; },
    async commentArticle(id, text) { calls.push(["comment", id, text]); },
    async publishPin(text) { calls.push(["publishPin", text]); },
    ...overrides
  };
}

test("新默认量：阅读8-12停留25-60s、点赞4-6、沸点点赞3-5、评论1-2默认开、沸点每2-3天默认开", () => {
  const config = parseActivityConfig({});
  // 高活总开关仍默认关闭；开启后评论/发沸点默认开启。
  assert.equal(config.enabled, false);
  assert.deepEqual(config.read, { min: 8, max: 12 });
  assert.deepEqual(config.dwellSeconds, { min: 25, max: 60 });
  assert.deepEqual(config.like, { min: 4, max: 6 });
  assert.deepEqual(config.pinLike, { min: 3, max: 5 });
  assert.equal(config.commentEnabled, true);
  assert.deepEqual(config.comment, { min: 1, max: 2 });
  assert.equal(config.pinPublishEnabled, true);
  assert.deepEqual(config.pinIntervalDays, { min: 2, max: 3 });
});

test("硬上限等于各最大值：阅读12、点赞6、沸点点赞5、评论2、沸点1/日、停留60s", () => {
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_READ_MIN: "100",
    JUEJIN_ACTIVITY_READ_MAX: "100",
    JUEJIN_ACTIVITY_LIKE_MIN: "50",
    JUEJIN_ACTIVITY_LIKE_MAX: "50",
    JUEJIN_ACTIVITY_PIN_LIKE_MIN: "50",
    JUEJIN_ACTIVITY_PIN_LIKE_MAX: "50",
    JUEJIN_ACTIVITY_COMMENT_MIN: "10",
    JUEJIN_ACTIVITY_COMMENT_MAX: "10",
    JUEJIN_ACTIVITY_DWELL_MIN_SECONDS: "3600",
    JUEJIN_ACTIVITY_DWELL_MAX_SECONDS: "3600"
  });
  assert.deepEqual(config.read, { min: 12, max: 12 });
  assert.deepEqual(config.like, { min: 6, max: 6 });
  assert.deepEqual(config.pinLike, { min: 5, max: 5 });
  assert.deepEqual(config.comment, { min: 2, max: 2 });
  assert.deepEqual(config.dwellSeconds, { min: 60, max: 60 });
  const planned = planActivity(config, () => 0.999);
  assert.deepEqual(planned, { read: 12, like: 6, pinLike: 5, comment: 2, pinPublish: 1 });
});

test("内置文案池：六类主题各9条观点+开头/提问，沸点15条", () => {
  assert.deepEqual(Object.keys(BUILTIN_COMMENT_TEMPLATES),
    ["frontend", "backend", "ai", "tools", "engineering", "general"]);
  for (const pool of Object.values(BUILTIN_COMMENT_TEMPLATES)) {
    assert.equal(pool.views.length, 9);
    assert.ok(pool.openings.length >= 4);
    assert.ok(pool.questions.length >= 4);
  }
  assert.equal(BUILTIN_COMMENT_TEXTS.length, 54);
  assert.equal(BUILTIN_PIN_TEXTS.length, 15);
  for (const text of BUILTIN_COMMENT_TEXTS) assert.ok(text.includes("{title}"), text);
  assert.equal(new Set(BUILTIN_COMMENT_TEXTS).size, BUILTIN_COMMENT_TEXTS.length);
  assert.equal(new Set(BUILTIN_PIN_TEXTS).size, BUILTIN_PIN_TEXTS.length);
  const config = parseActivityConfig({});
  assert.deepEqual(config.commentTexts, [...BUILTIN_COMMENT_TEXTS]);
  assert.deepEqual(config.pinTexts, [...BUILTIN_PIN_TEXTS]);
});

test("driver 滚动加载次数：文章6次、沸点3次", () => {
  assert.equal(ARTICLE_SCROLL_TIMES, 6);
  assert.equal(PIN_SCROLL_TIMES, 3);
});

test("北京时间日期换算跨 UTC 日期边界", () => {
  assert.equal(beijingDateString(new Date("2026-12-11T02:00:00Z")), "2026-12-11");
  assert.equal(beijingDateString(new Date("2026-12-11T16:30:00Z")), "2026-12-12");
});

test("未启用时不触碰驱动", async () => {
  const driver = fakeDriver();
  const result = await runActivityWithDriver(driver, parseActivityConfig({}), { sleep: noSleep });
  assert.equal(result.status, "disabled");
  assert.equal(driver.calls.length, 0);
});

test("dry-run 只出计划（含评论/沸点），不执行账号操作、不写状态文件", async (t) => {
  const driver = fakeDriver();
  const stateFile = await tempStateFile(t);
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_DRY_RUN: "true"
  });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile
  });
  assert.equal(result.status, "dry_run");
  assert.deepEqual(result.planned, { read: 8, like: 4, pinLike: 3, comment: 1, pinPublish: 1 });
  assert.match(result.message, /评论 1 条、发布沸点 1 条/);
  assert.equal(driver.calls.length, 0);
  await assert.rejects(readFile(stateFile, "utf8"), /ENOENT/);
});

test("启用后按新上限执行：评论结合标题且不同文章不同文案，发沸点后保存状态", async (t) => {
  const driver = fakeDriver();
  const stateFile = await tempStateFile(t);
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0.999, now: NOW, stateFile
  });
  assert.equal(result.status, "success");
  assert.deepEqual(result.counts, { read: 12, like: 6, pinLike: 5, comment: 2, pinPublish: 1 });
  assert.match(result.message, /评论 2\/2 条，发布沸点 1\/1 条/);

  const comments = driver.calls.filter(([name]) => name === "comment");
  assert.equal(comments.length, 2);
  assert.notEqual(comments[0][2], comments[1][2]);
  for (const [, id, text] of comments) {
    assert.ok(text.includes(`文章标题${id}`), text);
    assert.ok(!text.includes("{title}"), text);
  }
  const pin = driver.calls.find(([name]) => name === "publishPin");
  assert.ok(BUILTIN_PIN_TEXTS.includes(pin[1]));

  // random=0.999 时间隔取最大值 3 天：2026-12-11 发，下次 2026-12-14。
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.lastPinDate, "2026-12-11");
  assert.equal(state.nextPinDate, "2026-12-14");
  assert.equal(result.nextPinDate, "2026-12-14");
});

test("已赞文章跳过点赞，顺延到下一篇", async (t) => {
  let reads = 0;
  const driver = fakeDriver({
    async readArticle(id) {
      driver.calls.push(["read", id]);
      reads += 1;
      return { alreadyLiked: reads === 1, title: `文章标题${id}` };
    }
  });
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_READ_MIN: "8",
    JUEJIN_ACTIVITY_READ_MAX: "8",
    JUEJIN_ACTIVITY_LIKE_MIN: "6",
    JUEJIN_ACTIVITY_LIKE_MAX: "6",
    JUEJIN_ACTIVITY_PIN_LIKE_MAX: "0",
    JUEJIN_ACTIVITY_COMMENT_ENABLED: "false",
    JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED: "false"
  });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile: await tempStateFile(t)
  });
  assert.equal(result.counts.like, 6);
  const likedIds = driver.calls.filter(([name]) => name === "like").map(([, id]) => id);
  const readIds = driver.calls.filter(([name]) => name === "read").map(([, id]) => id);
  assert.ok(!likedIds.includes(readIds[0]));
});

test("单项失败只降级为 partial，不抛错，其余行为照常", async (t) => {
  const driver = fakeDriver({
    async likeArticle() { throw new Error("boom"); }
  });
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile: await tempStateFile(t)
  });
  assert.equal(result.status, "partial");
  assert.ok(result.counts.read > 0);
  assert.equal(result.counts.comment, 1);
  assert.equal(result.counts.pinPublish, 1);
  assert.match(result.message, /文章点赞失败/);
  assert.match(result.message, /评论 1\/1 条，发布沸点 1\/1 条/);
});

test("env 文案覆盖内置池，评论仍结合标题", async (t) => {
  const driver = fakeDriver();
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_COMMENT_MIN: "2",
    JUEJIN_ACTIVITY_COMMENT_MAX: "2",
    JUEJIN_ACTIVITY_COMMENT_TEXTS: "关于{title}，写得很清楚|{title}这篇受教了",
    JUEJIN_ACTIVITY_PIN_TEXTS: "今天读了篇不错的文章"
  });
  assert.equal(config.commentTextsCustom, true);
  assert.equal(config.pinTextsCustom, true);
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile: await tempStateFile(t)
  });
  assert.equal(result.counts.comment, 2);
  assert.equal(result.counts.pinPublish, 1);
  const comments = driver.calls.filter(([name]) => name === "comment");
  assert.notEqual(comments[0][2], comments[1][2]);
  for (const [, id, text] of comments) assert.ok(text.includes(`文章标题${id}`), text);
  assert.equal(driver.calls.find(([name]) => name === "publishPin")[1], "今天读了篇不错的文章");
});

test("env 可分别关闭评论与发沸点，message 显示 0/0", async (t) => {
  const driver = fakeDriver();
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_COMMENT_ENABLED: "false",
    JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED: "false"
  });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile: await tempStateFile(t)
  });
  assert.equal(result.counts.comment, 0);
  assert.equal(result.counts.pinPublish, 0);
  assert.equal(driver.calls.filter(([name]) => name === "comment").length, 0);
  assert.equal(driver.calls.filter(([name]) => name === "publishPin").length, 0);
  assert.match(result.message, /评论 0\/0 条，发布沸点 0\/0 条/);
});

test("沸点间隔未到不发，message 显示下次日期，状态不被改写", async (t) => {
  const driver = fakeDriver();
  const stateFile = await tempStateFile(t, {
    lastPinDate: "2026-12-10",
    nextPinDate: "2026-12-13",
    lastPinTextIndex: 0
  });
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile
  });
  assert.equal(result.planned.pinPublish, 0);
  assert.equal(result.counts.pinPublish, 0);
  assert.equal(driver.calls.filter(([name]) => name === "publishPin").length, 0);
  assert.match(result.message, /发布沸点 0\/0 条（下次 2026-12-13）/);
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.lastPinDate, "2026-12-10");
  assert.equal(state.nextPinDate, "2026-12-13");
  assert.equal(state.lastPinTextIndex, 0);
  assert.equal(state.usedTextHashes.length, 1);
  assert.equal(state.usedTextHashes[0].kind, "comment");
});

test("沸点到达间隔日发布，间隔取 2 天时下次日期正确保存", async (t) => {
  const driver = fakeDriver();
  const stateFile = await tempStateFile(t, {
    lastPinDate: "2026-12-09",
    nextPinDate: "2026-12-11",
    lastPinTextIndex: 0
  });
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile
  });
  assert.equal(result.counts.pinPublish, 1);
  // random=0 时间隔取最小值 2 天，且文案避开上次的第 0 条。
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.lastPinDate, "2026-12-11");
  assert.equal(state.nextPinDate, "2026-12-13");
  assert.notEqual(state.lastPinTextIndex, 0);
  const pin = driver.calls.find(([name]) => name === "publishPin");
  assert.equal(pin[1], BUILTIN_PIN_TEXTS[state.lastPinTextIndex]);
});

test("当天已发沸点时即使 nextPinDate 写错也不重复发", async (t) => {
  const driver = fakeDriver();
  const stateFile = await tempStateFile(t, {
    lastPinDate: "2026-12-11",
    nextPinDate: "2026-12-11"
  });
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile
  });
  assert.equal(result.counts.pinPublish, 0);
  assert.equal(driver.calls.filter(([name]) => name === "publishPin").length, 0);
});

test("按标题与标签分类主题，无法识别时归通用", () => {
  assert.equal(classifyArticleTopic({ title: "React 组件性能优化" }), "frontend");
  assert.equal(classifyArticleTopic({ title: "一次线上排查", tags: ["MySQL", "Redis"] }), "backend");
  assert.equal(classifyArticleTopic({ title: "RAG 检索质量提升" }), "ai");
  assert.equal(classifyArticleTopic({ title: "VSCode 调试技巧" }), "tools");
  assert.equal(classifyArticleTopic({ title: "Kubernetes 发布与回滚" }), "engineering");
  assert.equal(classifyArticleTopic({ title: "聊聊最近的学习方法" }), "general");
});

test("主题评论三段拼接且避开已用 hash", () => {
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const article = { title: "React 组件性能优化", tags: ["前端"] };
  const first = buildCommentText(article, config, () => 0, new Set());
  assert.ok(first.includes("React 组件性能优化"));
  assert.ok(first.endsWith("？"));
  let calls = 0;
  const second = buildCommentText(article, config, () => (calls++ === 0 ? 0 : 0.5),
    new Set([textHash(first)]));
  assert.notEqual(second, first);
});

test("跨次运行按状态 hash 去重：自定义池避开已用文案，沸点同理", async (t) => {
  const usedComment = "关于「React 组件性能优化」，写得很清楚";
  const stateFile = await tempStateFile(t, {
    usedTextHashes: [
      { hash: textHash(usedComment), kind: "comment", date: "2026-12-10" },
      { hash: textHash(BUILTIN_PIN_TEXTS[0]), kind: "pin", date: "2026-12-10" }
    ]
  });
  const driver = fakeDriver({
    async readArticle(id) {
      driver.calls.push(["read", id]);
      return { alreadyLiked: false, title: "React 组件性能优化", tags: ["前端"] };
    }
  });
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_COMMENT_MIN: "1",
    JUEJIN_ACTIVITY_COMMENT_MAX: "1",
    JUEJIN_ACTIVITY_COMMENT_TEXTS: "关于「{title}」，写得很清楚|「{title}」这个思路受教了"
  });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile
  });
  assert.equal(result.counts.comment, 1);
  assert.equal(driver.calls.find(([name]) => name === "comment")[2],
    "「React 组件性能优化」这个思路受教了");
  assert.notEqual(driver.calls.find(([name]) => name === "publishPin")[1], BUILTIN_PIN_TEXTS[0]);
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.usedTextHashes.length, 4);
  assert.deepEqual(state.usedTextHashes.map((e) => e.kind),
    ["comment", "pin", "comment", "pin"]);
});

test("formatActivityLines 转义 HTML", () => {
  const lines = formatActivityLines({ status: "success", message: "阅读 <b>8</b> 篇" });
  assert.deepEqual(lines, ["✅ 阅读 &lt;b&gt;8&lt;/b&gt; 篇"]);
});

import { buildTelegramMessage, runWorkflowWithDependencies, buildDefaultSummary } from "../scripts/juejin-checkin.mjs";

test("高活失败不影响签到成功与兑换执行", async () => {
  const notifications = [];
  let redeemRan = false;
  await runWorkflowWithDependencies({
    createBrowserContext: async () => ({ browser: { close: async () => {} }, context: { close: async () => {} } }),
    runCheckIn: async (_c, summary) => { summary.checkIn = { status: "success", message: "签到成功" }; },
    runLottery: async (_c, summary) => { summary.lottery = { status: "skipped", message: "无免费次数" }; },
    runActivity: async () => { throw new Error("activity boom"); },
    runRedeem: async (_c, summary) => { redeemRan = true; summary.redemption = { status: "disabled", message: "未启用福利兑换" }; },
    sendTelegramNotification: async (summary) => { notifications.push(structuredClone(summary)); },
    recordSummary: async () => {},
    markNotificationSent: async () => {},
    buildDefaultSummary
  });
  assert.equal(redeemRan, true);
  assert.equal(notifications[0].status, "success");
  assert.equal(notifications[0].activity.status, "failed");
});

test("Telegram 播报包含高活日常分区及评论/沸点实际与计划", () => {
  const message = buildTelegramMessage({
    status: "success",
    checkIn: { status: "success", message: "签到成功" },
    lottery: { status: "skipped", message: "无免费次数" },
    activity: {
      status: "success",
      message: "阅读 10/10 篇，点赞 5/5 篇，沸点点赞 4/4 次，评论 2/2 条，发布沸点 1/1 条"
    },
    redemption: { status: "disabled", message: "未启用福利兑换" },
    points: 100,
    errorMessage: ""
  });
  assert.match(message, /高活日常/);
  assert.match(message, /阅读 10\/10 篇/);
  assert.match(message, /评论 2\/2 条，发布沸点 1\/1 条/);
});

import { splitActivityPlan } from "../scripts/juejin-activity.mjs";
import { parseCommand } from "../scripts/juejin-checkin.mjs";

test("三段式拆分：两段之和等于全天总量，评论/沸点归晚间", () => {
  const daily = { read: 11, like: 5, pinLike: 4, comment: 2, pinPublish: 1 };
  const { midday, evening } = splitActivityPlan(daily);
  assert.deepEqual(midday, { read: 6, like: 3, pinLike: 2, comment: 0, pinPublish: 0 });
  assert.deepEqual(evening, { read: 5, like: 2, pinLike: 2, comment: 2, pinPublish: 1 });
  for (const key of Object.keys(daily)) assert.equal(midday[key] + evening[key], daily[key]);
});

test("三段式执行：午间+晚间总量不变、文章不重读、重复分段跳过", async (t) => {
  const stateFile = await tempStateFile(t);
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const midDriver = fakeDriver();
  const mid = await runActivityWithDriver(midDriver, config, {
    sleep: noSleep, random: () => 0.999, now: NOW, stateFile, segment: "midday"
  });
  assert.equal(mid.status, "success");
  assert.deepEqual(mid.dailyPlanned, { read: 12, like: 6, pinLike: 5, comment: 2, pinPublish: 1 });
  assert.deepEqual(mid.counts, { read: 6, like: 3, pinLike: 3, comment: 0, pinPublish: 0 });

  const eveDriver = fakeDriver();
  const eve = await runActivityWithDriver(eveDriver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile, segment: "evening"
  });
  assert.equal(eve.status, "success");
  assert.deepEqual(eve.counts, { read: 6, like: 3, pinLike: 2, comment: 2, pinPublish: 1 });
  const midRead = new Set(midDriver.calls.filter(([n]) => n === "read").map(([, id]) => id));
  for (const [, id] of eveDriver.calls.filter(([n]) => n === "read")) {
    assert.ok(!midRead.has(id), `文章 ${id} 被两段重复阅读`);
  }
  for (const key of Object.keys(mid.dailyPlanned)) {
    assert.equal(mid.counts[key] + eve.counts[key], mid.dailyPlanned[key], key);
  }

  const againDriver = fakeDriver();
  const again = await runActivityWithDriver(againDriver, config, {
    sleep: noSleep, random: () => 0, now: NOW, stateFile, segment: "evening"
  });
  assert.equal(again.status, "skipped");
  assert.equal(againDriver.calls.length, 0);
});

test("parseCommand 支持三段式模式", () => {
  assert.equal(parseCommand([]), "daily");
  assert.equal(parseCommand(["checkin"]), "checkin");
  assert.equal(parseCommand(["midday"]), "midday");
  assert.equal(parseCommand(["evening"]), "evening");
  assert.throws(() => parseCommand(["nope"]));
});
