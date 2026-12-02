import assert from "node:assert/strict";
import test from "node:test";
import { buildDefaultSummary, runRedeem } from "../scripts/juejin-checkin.mjs";

// 模拟网页执行环境，验证适配层实际发送的 URL、Cookie 选项和真实接口结构。
// 不启动浏览器、不发送外部请求，也不使用用户凭据。
test("页面适配层通过网页 fetch 携带登录态，并读取真实嵌套的商品字段", async () => {
  const calls = [];
  const prizeId = "7403296250621067273";
  const lotteryId = "7403278226938265610";
  const expected = {
    "/growth_api/v1/get_cur_point": { err_no: 0, data: 474162 },
    "/user_api/v1/user/get_info_pack": { err_no: 0, data: { user_basic: { user_id: "test-user" } } },
    "/growth_api/v1/lottery_history/obj_by_page": { err_no: 0, data: { lottery_histories: [], count: 0 } },
    "/growth_api/v1/get_benefit_page": {
      err_no: 0, count: 1, data: [{
        benefit_config: { benefit_id: prizeId, lottery_id: lotteryId, lottery_name: "富光吨杯桶-随机颜色", count: 400000 },
        lottery: { lottery_base: { lottery_id: lotteryId } },
        today_cap: 0
      }]
    },
    "/growth_api/v1/check_benefit_eligibility": { err_no: 7013, err_msg: "上月高活用户专属" }
  };
  let requestHandler;
  let closed = false;
  const page = {
    on: (event, handler) => { assert.equal(event, "request"); requestHandler = handler; },
    waitForResponse: async () => ({}),
    goto: async () => { requestHandler({ url: () => "https://api.juejin.cn/growth_api/v1/get_benefit_page?uuid=sample-device" }); },
    title: async () => "福利兑换 - 掘金",
    evaluate: async (fn, args) => {
      if (args === undefined) return "福利兑换";
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (urlString, options) => {
        const url = new URL(urlString);
        assert.equal(url.origin, "https://api.juejin.cn");
        assert.equal(url.searchParams.get("aid"), "2608");
        assert.equal(url.searchParams.get("uuid"), "sample-device");
        assert.equal(options.credentials, "include");
        calls.push({ path: url.pathname, method: options.method, body: options.body });
        assert.ok(expected[url.pathname], `意外接口：${url.pathname}`);
        return { ok: true, json: async () => structuredClone(expected[url.pathname]) };
      };
      try {
        return await fn(args);
      } finally {
        globalThis.fetch = originalFetch;
      }
    },
    close: async () => { closed = true; }
  };
  const oldEnabled = process.env.JUEJIN_REDEEM_ENABLED;
  const oldAddress = process.env.JUEJIN_REDEEM_ADDRESS;
  process.env.JUEJIN_REDEEM_ENABLED = "true";
  delete process.env.JUEJIN_REDEEM_ADDRESS;
  try {
    const summary = buildDefaultSummary();
    await runRedeem({ newPage: async () => page }, summary);
    assert.equal(summary.redemption.status, "ineligible");
    assert.equal(summary.redemption.errNo, 7013);
    assert.equal(summary.redemption.stock, 0);
    assert.equal(summary.redemption.price, 400000);
    assert.equal(summary.redemption.attempted, false);
    assert.equal(calls.find((call) => call.path.endsWith("get_cur_point")).method, "GET");
    const eligibility = calls.find((call) => call.path.endsWith("check_benefit_eligibility"));
    assert.equal(eligibility.method, "POST");
    assert.equal(JSON.parse(eligibility.body).benefit_id, prizeId);
    assert.equal(closed, true);
  } finally {
    if (oldEnabled === undefined) delete process.env.JUEJIN_REDEEM_ENABLED;
    else process.env.JUEJIN_REDEEM_ENABLED = oldEnabled;
    if (oldAddress === undefined) delete process.env.JUEJIN_REDEEM_ADDRESS;
    else process.env.JUEJIN_REDEEM_ADDRESS = oldAddress;
  }
});
