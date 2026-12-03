import assert from "node:assert/strict";
import test from "node:test";
import { buildDefaultSummary, buildTelegramMessage, parseCommand, runWorkflowWithDependencies } from "../scripts/juejin-checkin.mjs";

test("命令行参数必须明确识别，拼写错误或帮助参数不能进入真实每日任务", () => {
  assert.equal(parseCommand([]), "daily");
  assert.equal(parseCommand(["redeem:check"]), "redeem:check");
  assert.equal(parseCommand(["redeem-check"]), "redeem:check");
  assert.equal(parseCommand(["notify:fallback"]), "notify:fallback");
  assert.throws(() => parseCommand(["--help"]), /未知命令/);
  assert.throws(() => parseCommand(["reedem-check"]), /未知命令/);
  assert.throws(() => parseCommand(["redeem:check", "daily"]), /未知命令/);
});

function dependencies(overrides = {}) {
  return {
    createBrowserContext: async () => ({ browser: { close: async () => {} }, context: { close: async () => {} } }),
    runCheckIn: async (_context, summary) => { summary.checkIn = { status: "success", message: "已签到" }; },
    runLottery: async (_context, summary) => { summary.lottery = { status: "skipped", message: "免费次数已用完" }; },
    runRedeem: async (_context, summary) => { summary.redemption = { status: "ineligible", message: "尚未解锁高活资格", name: "富光吨杯桶-随机颜色", errNo: 7013, stock: 0, price: 400000 }; },
    readAccountSnapshot: async () => ({ points: 474217, counts: { cont_count: 2, sum_count: 1445 } }),
    writeRunReport: async () => {},
    sendTelegramNotification: async () => {},
    recordSummary: async () => {},
    markNotificationSent: async () => {},
    buildDefaultSummary,
    ...overrides
  };
}

test("签到失败仍独立检查兑换，并在同一条通知中返回两项结果", async () => {
  let notified;
  let checked = false;
  await assert.rejects(runWorkflowWithDependencies(dependencies({
    runCheckIn: async () => { throw new Error("签到暂时不可用"); },
    runRedeem: async (_context, summary) => { checked = true; summary.redemption = { status: "sold_out", message: "今日已抢光" }; },
    sendTelegramNotification: async (summary) => { notified = structuredClone(summary); }
  })), /签到暂时不可用/);
  assert.equal(checked, true);
  assert.equal(notified.redemption.status, "sold_out");
  assert.equal(notified.status, "failed");
});

test("资格不满足是明确跳过，通知保留错误码和库存", async () => {
  let notified;
  await runWorkflowWithDependencies(dependencies({
    sendTelegramNotification: async (summary) => { notified = structuredClone(summary); }
  }));
  assert.equal(notified.status, "success");
  const message = buildTelegramMessage(notified);
  assert.match(message, /福利兑换/);
  assert.match(message, /7013/);
  assert.match(message, /400000|400,000/);
  assert.match(message, /富光吨杯桶/);
  assert.match(message, /任务完成 · 暂无兑换资格，本次未提交/);
  assert.equal(notified.points, 474217);
});

test("兑换结果未知不能被总体成功掩盖，也不能丢失通知", async () => {
  let notified;
  await assert.rejects(runWorkflowWithDependencies(dependencies({
    runRedeem: async (_context, summary) => { summary.redemption = { status: "unknown", message: "结果未知，请核对我的收获", attempted: true }; },
    sendTelegramNotification: async (summary) => { notified = structuredClone(summary); }
  })), /福利兑换未能完成/);
  assert.equal(notified.status, "failed");
  assert.equal(notified.redemption.status, "unknown");
});

test("兑换异常不将异常中的个人信息放入通知", async () => {
  let notified;
  await assert.rejects(runWorkflowWithDependencies(dependencies({
    runRedeem: async () => { throw new Error("receive_phone=13800000000&sessionid=secret-value"); },
    sendTelegramNotification: async (summary) => { notified = structuredClone(summary); }
  })), /福利兑换检查失败/);
  const message = buildTelegramMessage(notified);
  assert.doesNotMatch(message, /13800000000|secret-value|sessionid/);
  assert.equal(notified.redemption.status, "failed");
});
