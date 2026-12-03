import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDefaultSummary,
  buildRunReport,
  buildTelegramMessage,
  ensurePageHealthy,
  parseCookieString,
  runFallbackNotification,
  runWorkflowWithDependencies
} from "../scripts/juejin-checkin.mjs";

const noopReport = async () => {};
const missingSnapshot = async () => ({ points: null, counts: null });

test("parseCookieString 接受裸 sessionid 值并自动补齐 cookie 名", () => {
  assert.deepEqual(parseCookieString("0123456789abcdef0123456789abcdef"), [
    {
      name: "sessionid",
      value: "0123456789abcdef0123456789abcdef",
      domain: ".juejin.cn",
      path: "/",
      httpOnly: true,
      secure: true,
      sameSite: "Lax"
    }
  ]);
});

test("parseCookieString 保留完整 Cookie 串的多个键值", () => {
  const cookies = parseCookieString("sessionid=abc; theme=dark");

  assert.deepEqual(
    cookies.map((item) => [item.name, item.value]),
    [
      ["sessionid", "abc"],
      ["theme", "dark"]
    ]
  );
});

test("runWorkflowWithDependencies sends failure notification when check-in fails", async () => {
  const notifications = [];
  const summaryRecords = [];
  let notificationSentMarked = false;

  await assert.rejects(
    runWorkflowWithDependencies({
      createBrowserContext: async () => ({
        browser: {
          close: async () => {}
        },
        context: {
          close: async () => {}
        }
      }),
      runCheckIn: async (_context, summary) => {
        summary.checkIn = {
          status: "failed",
          message: "签到未完成"
        };
        throw new Error("Missing required environment variable: JUEJIN_COOKIE");
      },
      runLottery: async () => {
        throw new Error("lottery should not run after check-in failure");
      },
      readAccountSnapshot: missingSnapshot,
      writeRunReport: noopReport,
      sendTelegramNotification: async (summary) => {
        notifications.push(structuredClone(summary));
      },
      recordSummary: async (summary) => {
        summaryRecords.push(structuredClone(summary));
      },
      markNotificationSent: async () => {
        notificationSentMarked = true;
      },
      buildDefaultSummary
    }),
    /Missing required environment variable: JUEJIN_COOKIE/
  );

  assert.equal(notifications.length, 1);
  assert.equal(summaryRecords.length, 1);
  assert.equal(notifications[0].status, "failed");
  assert.equal(notifications[0].checkIn.status, "failed");
  assert.equal(notifications[0].lottery.status, "skipped");
  assert.match(notifications[0].lottery.message, /未执行抽奖/);
  assert.match(notifications[0].errorMessage, /Missing required environment variable/);
  assert.equal(notifications[0].points, null);
  assert.match(notifications[0].warnings.join("\n"), /未能核实/);
  assert.equal(summaryRecords[0].status, "failed");
  assert.equal(notificationSentMarked, true);
});

test("runWorkflowWithDependencies keeps check-in success when only lottery fails", async () => {
  const notifications = [];
  const summaryRecords = [];
  let notificationSentMarked = false;

  await runWorkflowWithDependencies({
    createBrowserContext: async () => ({
      browser: {
        close: async () => {}
      },
      context: {
        close: async () => {}
      }
    }),
    runCheckIn: async (_context, summary) => {
      summary.checkIn = {
        status: "success",
        message: "签到成功：本次 +700 矿石",
        data: { incr_point: 700 },
        counts: { cont_count: 1254 }
      };
      summary.points = 370870;
    },
    runLottery: async () => {
      throw new Error("page.waitForResponse: Target page, context or browser has been closed");
    },
    readAccountSnapshot: async () => ({
      points: 371570,
      counts: { cont_count: 1254, sum_count: 3100 }
    }),
    writeRunReport: noopReport,
    sendTelegramNotification: async (summary) => {
      notifications.push(structuredClone(summary));
    },
    recordSummary: async (summary) => {
      summaryRecords.push(structuredClone(summary));
    },
    markNotificationSent: async () => {
      notificationSentMarked = true;
    },
    buildDefaultSummary
  });

  assert.equal(notifications.length, 1);
  assert.equal(summaryRecords.length, 1);
  assert.equal(notifications[0].status, "success");
  assert.equal(notifications[0].checkIn.status, "success");
  assert.equal(notifications[0].lottery.status, "failed");
  assert.match(notifications[0].lottery.message, /抽奖未完成/);
  assert.match(notifications[0].lottery.errorMessage, /Target page, context or browser has been closed/);
  // 所有操作结束后重新读取的余额必须覆盖签到时的旧余额。
  assert.equal(notifications[0].points, 371570);
  assert.ok(notifications[0].pointsCheckedAt);
  assert.deepEqual(notifications[0].counts, { cont_count: 1254, sum_count: 3100 });
  assert.deepEqual(notifications[0].warnings, []);
  assert.equal(summaryRecords[0].status, "success");
  assert.equal(notificationSentMarked, true);
});

test("buildTelegramMessage includes lottery failure details", () => {
  const message = buildTelegramMessage({
    status: "success",
    checkIn: {
      status: "success",
      message: "签到成功：本次 +700 矿石",
      data: { incr_point: 700 },
      counts: { cont_count: 1254 }
    },
    lottery: {
      status: "failed",
      message: "免费抽奖未完成，签到结果见上方",
      errorMessage: "page.waitForResponse: Target page, context or browser has been closed"
    },
    points: 370870,
    pointsCheckedAt: new Date().toISOString(),
    errorMessage: ""
  });

  assert.match(message, /免费抽奖未完成，签到结果见上方/);
  assert.match(message, /Target page, context or browser has been closed/);
  // 抽奖失败不应再用全绿的成功状态掩盖。
  assert.match(message, /部分完成 · 抽奖未完成/);
  assert.doesNotMatch(message, /执行成功/);
});

test("未核实的余额不能沿用签到时的旧数值", () => {
  const message = buildTelegramMessage({
    status: "success",
    mode: "daily",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checkIn: { status: "success", message: "签到成功", data: { incr_point: 1 } },
    lottery: { status: "skipped", message: "没有免费次数" },
    redemption: { status: "disabled", message: "自动兑换未启用" },
    points: null,
    warnings: ["最终矿石余额未能核实，未展示旧余额"],
    errorMessage: ""
  });

  assert.match(message, /最终矿石余额.*未能核实/s);
  assert.doesNotMatch(message, /🪙.*\d{2,}/);
  assert.match(message, /数据核实提示/);
  assert.match(message, /任务完成 · 福利兑换未启用/);
});

test("只检查模式与兑换状态使用明确文案", () => {
  const message = buildTelegramMessage({
    status: "success",
    mode: "redeem-check",
    trigger: "workflow_dispatch",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checkIn: { status: "skipped", message: "只检查兑换，未执行签到" },
    lottery: { status: "skipped", message: "只检查兑换，未执行抽奖" },
    redemption: { status: "dry_run", message: "检查通过，仅演练，未提交兑换", name: "目标", price: 400000, stock: 2 },
    points: 464736,
    pointsCheckedAt: new Date().toISOString(),
    warnings: [],
    errorMessage: ""
  });

  assert.match(message, /掘金兑换检查播报/);
  assert.match(message, /仅检查兑换（不签到、不抽奖、不提交兑换）/);
  assert.match(message, /手动触发/);
  assert.match(message, /检查完成 · 未提交兑换/);
  assert.match(message, /仅演练/);
});

test("兑换结果未知时顶部明确提示核对", () => {
  const message = buildTelegramMessage({
    status: "failed",
    mode: "daily",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checkIn: { status: "success", message: "签到成功" },
    lottery: { status: "success", message: "免费抽奖成功" },
    redemption: { status: "unknown", message: "兑换结果无法确认，今日不再自动重试，请核对掘金记录" },
    points: null,
    warnings: ["最终矿石余额未能核实，未展示旧余额"],
    errorMessage: "福利兑换未能完成，请查看兑换状态"
  });

  assert.match(message, /需要核对 · 兑换结果未知/);
  assert.doesNotMatch(message, /执行成功|执行失败/);
});

test("GitHub 运行摘要使用 Markdown，Telegram 使用 HTML，并转义异常文本", () => {
  const summary = {
    status: "failed",
    mode: "daily",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checkIn: { status: "failed", message: "<签到失败>" },
    lottery: { status: "skipped", message: "签到未完成，未执行抽奖" },
    redemption: null,
    points: null,
    warnings: [],
    errorMessage: "<script>alert('x')</script>"
  };
  const markdown = buildRunReport(summary, "markdown");
  const telegram = buildTelegramMessage(summary);

  assert.match(markdown, /\*\*任务异常 · 请查看分项结果\*\*/);
  assert.doesNotMatch(markdown, /<b>/);
  assert.match(markdown, /&lt;script&gt;/);
  assert.match(telegram, /<b>任务异常 · 请查看分项结果<\/b>/);
  assert.match(telegram, /<pre>&lt;script&gt;alert\('x'\)&lt;\/script&gt;<\/pre>/);
  // 原始标签不能以可执行 HTML 的形式出现在任何输出中。
  assert.doesNotMatch(telegram, /<script>/);
  assert.doesNotMatch(markdown, /<script>/);
});

test("GitHub 运行时播报附带可点击的运行详情链接", () => {
  const keys = ["GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GITHUB_RUN_ID"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  process.env.GITHUB_SERVER_URL = "https://github.com";
  process.env.GITHUB_REPOSITORY = "can4hou6joeng4/Tide";
  process.env.GITHUB_RUN_ID = "123456";
  try {
    const message = buildTelegramMessage({
      status: "success",
      mode: "daily",
      checkIn: { status: "success", message: "签到成功" },
      lottery: { status: "skipped", message: "没有免费次数" },
      redemption: null,
      points: 1,
      pointsCheckedAt: new Date().toISOString(),
      warnings: [],
      errorMessage: ""
    });
    assert.match(
      message,
      /<a href="https:\/\/github\.com\/can4hou6joeng4\/Tide\/actions\/runs\/123456">查看 GitHub Actions 运行详情<\/a>/
    );
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("主通知失败时保留业务结果并标记通知失败", async () => {
  const records = [];
  await assert.rejects(runWorkflowWithDependencies({
    createBrowserContext: async () => ({
      browser: { close: async () => {} },
      context: { close: async () => {} }
    }),
    runCheckIn: async (_context, summary) => {
      summary.checkIn = { status: "success", message: "签到成功", data: { incr_point: 1 } };
    },
    runLottery: async (_context, summary) => {
      summary.lottery = { status: "skipped", message: "没有免费次数" };
    },
    readAccountSnapshot: async () => ({ points: 100, counts: { cont_count: 2, sum_count: 10 } }),
    writeRunReport: noopReport,
    sendTelegramNotification: async () => {
      throw new Error("Telegram notification failed: bot token rejected");
    },
    recordSummary: async (summary) => {
      records.push(structuredClone(summary));
    },
    markNotificationSent: async () => {},
    buildDefaultSummary
  }), /Telegram 通知发送失败/);

  assert.equal(records.length, 1);
  // 业务结果保持成功，通知失败只记录在 notification 字段。
  assert.equal(records[0].status, "success");
  assert.equal(records[0].notification.status, "failed");
  assert.equal(records[0].checkIn.status, "success");
  assert.equal(records[0].points, 100);
  // 原始异常可能含敏感配置细节，不写入摘要与通知正文。
  assert.doesNotMatch(records[0].errorMessage, /bot token rejected/);
  assert.match(records[0].errorMessage, /任务已执行完毕/);

  const message = buildTelegramMessage(records[0]);
  assert.match(message, /任务完成 · 通知发送失败/);
  assert.match(message, /兜底步骤将补发/);
  assert.doesNotMatch(message, /任务异常 · 请查看分项结果/);
});

test("抽奖失败与通知失败同时出现时仍以业务结论为准", () => {
  const message = buildTelegramMessage({
    status: "success",
    mode: "daily",
    checkIn: { status: "success", message: "签到成功", data: { incr_point: 700 } },
    lottery: { status: "failed", message: "免费抽奖未完成，签到结果见上方", errorMessage: "网络中断" },
    redemption: { status: "ineligible", message: "暂无资格", stock: 0, errNo: 7013 },
    notification: { status: "failed", message: "Telegram 通知发送失败" },
    points: 100,
    pointsCheckedAt: new Date().toISOString(),
    warnings: [],
    errorMessage: ""
  });

  assert.match(message, /部分完成 · 抽奖未完成/);
  assert.doesNotMatch(message, /任务完成 · 通知发送失败/);
  assert.match(message, /通知：主 Telegram 通知发送失败，兜底步骤将补发/);
});

test("通知已送达但标记写入失败时不能误判为通知失败", async () => {
  const records = [];
  await runWorkflowWithDependencies({
    createBrowserContext: async () => ({
      browser: { close: async () => {} },
      context: { close: async () => {} }
    }),
    runCheckIn: async (_context, summary) => {
      summary.checkIn = { status: "success", message: "签到成功", data: { incr_point: 1 } };
    },
    runLottery: async (_context, summary) => {
      summary.lottery = { status: "skipped", message: "没有免费次数" };
    },
    readAccountSnapshot: async () => ({ points: 100, counts: { cont_count: 2, sum_count: 10 } }),
    writeRunReport: noopReport,
    sendTelegramNotification: async () => {},
    recordSummary: async (summary) => {
      records.push(structuredClone(summary));
    },
    markNotificationSent: async () => {
      throw new Error("disk full");
    },
    buildDefaultSummary
  });

  assert.equal(records.length, 1);
  assert.equal(records[0].status, "success");
  assert.equal(records[0].notification, undefined);
  assert.match(records[0].warnings.join("\n"), /发送标记未能写入/);
});

test("兜底通知明确标注来源，不复用主通知文案", () => {
  const message = buildTelegramMessage({
    status: "failed",
    mode: "daily",
    fallback: true,
    checkIn: null,
    lottery: { status: "skipped", message: "签到未完成，未执行抽奖" },
    redemption: null,
    points: null,
    warnings: [],
    errorMessage: "主任务未生成运行摘要"
  });

  assert.match(message, /本条为兜底通知/);
  assert.match(message, /主任务未生成运行摘要/);
});

test("非法时间字段显示未知时间而不是中断播报", () => {
  const message = buildTelegramMessage({
    status: "success",
    mode: "daily",
    startedAt: "not-a-date",
    finishedAt: "also-bad",
    checkIn: { status: "success", message: "签到成功" },
    lottery: { status: "skipped", message: "没有免费次数" },
    redemption: null,
    points: null,
    warnings: [],
    errorMessage: ""
  });

  assert.match(message, /任务开始（北京时间）<\/b>：未知时间/);
  assert.match(message, /任务操作结束（北京时间）<\/b>：未知时间/);
});

test("部分完成文案在三种输出中一致且保留本次签到奖励", () => {
  const summary = {
    status: "success",
    mode: "daily",
    trigger: "schedule",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    checkIn: { status: "success", message: "签到成功", data: { incr_point: 700 } },
    lottery: { status: "failed", message: "免费抽奖未完成，签到结果见上方", errorMessage: "网络中断" },
    redemption: { status: "sold_out", message: "目标奖品今日已售罄", price: 400000, stock: 0 },
    points: 1000,
    pointsCheckedAt: new Date().toISOString(),
    warnings: [],
    errorMessage: ""
  };

  for (const format of ["telegram", "markdown", "text"]) {
    const output = buildRunReport(summary, format);
    assert.match(output, /部分完成 · 抽奖未完成/);
    assert.match(output, /本次获得：700 矿石/);
    assert.doesNotMatch(output, /执行成功|执行失败/);
  }
});

test("已有签到不展示本次奖励", () => {
  const message = buildTelegramMessage({
    status: "success",
    mode: "daily",
    checkIn: { status: "already_checked_in", message: "今日已签到，本次未提交签到" },
    lottery: { status: "skipped", message: "没有免费次数" },
    redemption: null,
    points: 100,
    pointsCheckedAt: new Date().toISOString(),
    warnings: [],
    errorMessage: ""
  });

  assert.match(message, /今日已签到，本次未提交签到/);
  assert.doesNotMatch(message, /本次获得/);
});

test("最终余额读取失败时清空旧值并记录提示", async () => {
  const notifications = [];
  await runWorkflowWithDependencies({
    createBrowserContext: async () => ({
      browser: { close: async () => {} },
      context: { close: async () => {} }
    }),
    runCheckIn: async (_context, summary) => {
      summary.checkIn = { status: "success", message: "签到成功", data: { incr_point: 1 } };
      summary.points = 100;
    },
    runLottery: async (_context, summary) => {
      summary.lottery = { status: "skipped", message: "没有免费次数" };
    },
    readAccountSnapshot: async () => {
      throw new Error("page load failed");
    },
    writeRunReport: noopReport,
    sendTelegramNotification: async (summary) => {
      notifications.push(structuredClone(summary));
    },
    recordSummary: async () => {},
    markNotificationSent: async () => {},
    buildDefaultSummary
  });

  assert.equal(notifications[0].points, null);
  assert.equal(notifications[0].pointsCheckedAt, null);
  assert.match(notifications[0].warnings.join("\n"), /最终矿石余额未能核实/);
});

test("余额和签到统计在所有写操作完成后读取", async () => {
  const order = [];
  let snapshotCalls = 0;
  await runWorkflowWithDependencies({
    createBrowserContext: async () => ({
      browser: { close: async () => {} },
      context: { close: async () => {} }
    }),
    runCheckIn: async (_context, summary) => {
      order.push("checkin");
      summary.checkIn = { status: "success", message: "签到成功", data: { incr_point: 1 } };
    },
    runLottery: async (_context, summary) => {
      order.push("lottery");
      summary.lottery = { status: "success", message: "免费抽奖成功" };
    },
    runRedeem: async (_context, summary) => {
      order.push("redeem");
      summary.redemption = { status: "ineligible", message: "暂无资格" };
    },
    readAccountSnapshot: async () => {
      order.push("snapshot");
      snapshotCalls += 1;
      return { points: 555, counts: { cont_count: 3, sum_count: 10 } };
    },
    writeRunReport: noopReport,
    sendTelegramNotification: async () => {},
    recordSummary: async () => {},
    markNotificationSent: async () => {},
    buildDefaultSummary
  });

  assert.deepEqual(order, ["checkin", "lottery", "redeem", "snapshot"]);
  assert.equal(snapshotCalls, 1);
});

test("ensurePageHealthy reports empty pages before title mismatch", async () => {
  const page = {
    url: () => "https://juejin.cn/user/center/lottery",
    title: async () => "",
    evaluate: async () => ""
  };

  await assert.rejects(
    ensurePageHealthy(page, "幸运抽奖"),
    /Juejin page rendered empty: https:\/\/juejin\.cn\/user\/center\/lottery/
  );
});

function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  Object.assign(process.env, values);
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of Object.keys(values)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    });
}

function stubTelegram() {
  const original = globalThis.fetch;
  const sent = [];
  globalThis.fetch = async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, result: { message_id: 1 } })
    };
  };
  return {
    sent,
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

test("兜底通知拒绝上一轮摘要，不展示旧余额和旧统计", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tide-fallback-stale-"));
  const summaryPath = path.join(dir, "summary.json");
  const markerPath = path.join(dir, "marker");
  const reportPath = path.join(dir, "step-summary.md");
  writeFileSync(summaryPath, JSON.stringify({
    updatedAt: "2026-12-01T00:00:00.000Z",
    runId: "old-run",
    summary: {
      status: "success", mode: "daily", points: 999,
      counts: { cont_count: 99, sum_count: 999 },
      checkIn: { status: "success", message: "签到成功" },
      lottery: { status: "skipped", message: "没有免费次数" },
      redemption: null, warnings: [], errorMessage: ""
    }
  }));
  const telegram = stubTelegram();
  try {
    await withEnv({
      GITHUB_RUN_ID: "new-run",
      JUEJIN_SUMMARY_PATH: summaryPath,
      JUEJIN_NOTIFICATION_SENT_PATH: markerPath,
      GITHUB_STEP_SUMMARY: reportPath,
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "123"
    }, () => runFallbackNotification());
  } finally {
    telegram.restore();
  }

  assert.equal(telegram.sent.length, 1);
  const text = telegram.sent[0].text;
  assert.doesNotMatch(text, /999|99 天/);
  assert.match(text, /不属于本轮运行|本轮无运行摘要|未生成运行摘要/);
  assert.match(text, /本条为兜底通知/);
  assert.match(readFileSync(reportPath, "utf8"), /兜底通知/);
  assert.equal(JSON.parse(readFileSync(markerPath, "utf8")).runId, "new-run");
});

test("兜底通知对本轮摘要标注为上次记录，不冒充最终结果", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tide-fallback-current-"));
  const summaryPath = path.join(dir, "summary.json");
  const markerPath = path.join(dir, "marker");
  writeFileSync(summaryPath, JSON.stringify({
    updatedAt: "2026-12-03T00:00:00.000Z",
    runId: "current-run",
    summary: {
      status: "success", mode: "daily",
      checkIn: { status: "success", message: "签到成功", data: { incr_point: 1 } },
      lottery: { status: "skipped", message: "没有免费次数" },
      redemption: { status: "ineligible", message: "暂无资格", errNo: 7013, stock: 0 },
      points: 777, pointsCheckedAt: "2026-12-03T00:00:05.000Z",
      counts: { cont_count: 12, sum_count: 34 },
      warnings: [], errorMessage: ""
    }
  }));
  const telegram = stubTelegram();
  try {
    await withEnv({
      GITHUB_RUN_ID: "current-run",
      JUEJIN_SUMMARY_PATH: summaryPath,
      JUEJIN_NOTIFICATION_SENT_PATH: markerPath,
      TELEGRAM_BOT_TOKEN: "test-token",
      TELEGRAM_CHAT_ID: "123"
    }, () => runFallbackNotification());
  } finally {
    telegram.restore();
  }

  assert.equal(telegram.sent.length, 1);
  const text = telegram.sent[0].text;
  assert.match(text, /上次记录矿石余额/);
  assert.match(text, /777/);
  assert.match(text, /上次记录连续签到：12 天/);
  assert.doesNotMatch(text, /最终矿石余额/);
});
