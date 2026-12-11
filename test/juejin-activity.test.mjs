import assert from "node:assert/strict";
import test from "node:test";
import {
  formatActivityLines,
  parseActivityConfig,
  planActivity,
  runActivityWithDriver
} from "../scripts/juejin-activity.mjs";

const noSleep = async () => {};

function fakeDriver(overrides = {}) {
  const calls = [];
  return {
    calls,
    async listArticleIds() { calls.push(["listArticles"]); return ["1", "2", "3", "4", "5", "6"]; },
    async readArticle(id) { calls.push(["read", id]); return { alreadyLiked: false }; },
    async likeArticle(id) { calls.push(["like", id]); return { status: "liked" }; },
    async listPinIds() { calls.push(["listPins"]); return ["11", "12"]; },
    async likePin(id) { calls.push(["likePin", id]); return { status: "liked" }; },
    async commentArticle(id, text) { calls.push(["comment", id, text]); },
    async publishPin(text) { calls.push(["publishPin", text]); },
    ...overrides
  };
}

test("默认配置克制：阅读3-5、点赞1-2、沸点点赞0-1，评论与发沸点关闭", () => {
  const config = parseActivityConfig({});
  assert.equal(config.enabled, false);
  assert.deepEqual(config.read, { min: 3, max: 5 });
  assert.deepEqual(config.like, { min: 1, max: 2 });
  assert.deepEqual(config.pinLike, { min: 0, max: 1 });
  assert.equal(config.commentEnabled, false);
  assert.equal(config.pinPublishEnabled, false);
});

test("配置量被硬上限钳制，防刷量", () => {
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_READ_MAX: "100",
    JUEJIN_ACTIVITY_LIKE_MAX: "50",
    JUEJIN_ACTIVITY_PIN_LIKE_MAX: "50",
    JUEJIN_ACTIVITY_DWELL_MAX_SECONDS: "3600"
  });
  assert.equal(config.read.max, 5);
  assert.equal(config.like.max, 2);
  assert.equal(config.pinLike.max, 2);
  assert.equal(config.dwellSeconds.max, 90);
});

test("未启用时不触碰驱动", async () => {
  const driver = fakeDriver();
  const result = await runActivityWithDriver(driver, parseActivityConfig({}), { sleep: noSleep });
  assert.equal(result.status, "disabled");
  assert.equal(driver.calls.length, 0);
});

test("dry-run 只出计划，不执行任何账号操作", async () => {
  const driver = fakeDriver();
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_DRY_RUN: "true"
  });
  const result = await runActivityWithDriver(driver, config, { sleep: noSleep, random: () => 0 });
  assert.equal(result.status, "dry_run");
  assert.deepEqual(result.planned, { read: 3, like: 1, pinLike: 0, comment: 0, pinPublish: 0 });
  assert.equal(driver.calls.length, 0);
});

test("启用后按计划阅读并点赞，点赞不超过阅读", async () => {
  const driver = fakeDriver();
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, {
    sleep: noSleep,
    random: () => 0.999
  });
  assert.equal(result.status, "success");
  assert.equal(result.counts.read, 5);
  assert.equal(result.counts.like, 2);
  assert.equal(result.counts.pinLike, 1);
  assert.equal(result.counts.comment, 0);
  assert.equal(result.counts.pinPublish, 0);
});

test("已赞文章跳过点赞，顺延到下一篇", async () => {
  let reads = 0;
  const driver = fakeDriver({
    async readArticle(id) {
      driver.calls.push(["read", id]);
      reads += 1;
      return { alreadyLiked: reads === 1 };
    }
  });
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_READ_MIN: "3",
    JUEJIN_ACTIVITY_READ_MAX: "3",
    JUEJIN_ACTIVITY_LIKE_MIN: "2",
    JUEJIN_ACTIVITY_LIKE_MAX: "2",
    JUEJIN_ACTIVITY_PIN_LIKE_MAX: "0"
  });
  const result = await runActivityWithDriver(driver, config, { sleep: noSleep, random: () => 0 });
  assert.equal(result.counts.like, 2);
  const likedIds = driver.calls.filter(([name]) => name === "like").map(([, id]) => id);
  const readIds = driver.calls.filter(([name]) => name === "read").map(([, id]) => id);
  assert.ok(!likedIds.includes(readIds[0]));
});

test("单项失败只降级为 partial，不抛错", async () => {
  const driver = fakeDriver({
    async likeArticle() { throw new Error("boom"); }
  });
  const config = parseActivityConfig({ JUEJIN_ACTIVITY_ENABLED: "true" });
  const result = await runActivityWithDriver(driver, config, { sleep: noSleep, random: () => 0 });
  assert.equal(result.status, "partial");
  assert.ok(result.counts.read > 0);
  assert.match(result.message, /文章点赞失败/);
});

test("评论与发沸点需显式开启且提供自备文案", async () => {
  const driver = fakeDriver();
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_COMMENT_ENABLED: "true",
    JUEJIN_ACTIVITY_COMMENT_TEXTS: "写得很清楚，收藏了|这个思路受教了",
    JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED: "true",
    JUEJIN_ACTIVITY_PIN_TEXTS: "今天读了篇不错的文章"
  });
  const result = await runActivityWithDriver(driver, config, { sleep: noSleep, random: () => 0 });
  assert.equal(result.counts.comment, 1);
  assert.equal(result.counts.pinPublish, 1);
  const comment = driver.calls.find(([name]) => name === "comment");
  assert.ok(["写得很清楚，收藏了", "这个思路受教了"].includes(comment[2]));
});

test("开启评论但未提供文案时不评论", () => {
  const config = parseActivityConfig({
    JUEJIN_ACTIVITY_ENABLED: "true",
    JUEJIN_ACTIVITY_COMMENT_ENABLED: "true"
  });
  assert.equal(planActivity(config, () => 0).comment, 0);
});

test("formatActivityLines 转义 HTML", () => {
  const lines = formatActivityLines({ status: "success", message: "阅读 <b>3</b> 篇" });
  assert.deepEqual(lines, ["✅ 阅读 &lt;b&gt;3&lt;/b&gt; 篇"]);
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

test("Telegram 播报包含高活日常分区", () => {
  const message = buildTelegramMessage({
    status: "success",
    checkIn: { status: "success", message: "签到成功" },
    lottery: { status: "skipped", message: "无免费次数" },
    activity: { status: "success", message: "阅读 4/4 篇，点赞 2/2 篇，沸点点赞 1/1 次" },
    redemption: { status: "disabled", message: "未启用福利兑换" },
    points: 100,
    errorMessage: ""
  });
  assert.match(message, /高活日常/);
  assert.match(message, /阅读 4\/4 篇/);
});
