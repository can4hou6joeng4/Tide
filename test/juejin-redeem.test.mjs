import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { formatRedemptionLines, runRedemption } from "../scripts/juejin-redeem.mjs";

const NAME = "富光吨杯桶-随机颜色";
const NOW = new Date("2026-12-02T01:00:00Z");
const ADDRESS = {
  receive_name: "测试收件人",
  receive_phone: "13800000000",
  receive_address: "仅用于测试的虚构地址"
};
const API = {
  points: "/growth_api/v1/get_cur_point",
  user: "/user_api/v1/user/get_info_pack",
  history: "/growth_api/v1/lottery_history/obj_by_page",
  benefits: "/growth_api/v1/get_benefit_page",
  eligibility: "/growth_api/v1/check_benefit_eligibility",
  detail: "/growth_api/v1/get_benefit",
  address: "/user_api/v1/data/get?key=welfare_shipping_address",
  purchase: "/growth_api/v1/publish_benefit_history"
};
const ok = (data, extra = {}) => ({ err_no: 0, data, ...extra });

function benefit(name = NAME, price = 400000, stock = 1) {
  return {
    benefit_config: { benefit_id: "10001", lottery_name: name, lottery_id: "20001", count: price },
    today_cap: stock
  };
}

function detail(price = 400000, overrides = {}) {
  return {
    benefit_id: "10001",
    benefit_config: { count: price, today_cap: 1 },
    lottery: {
      lottery_base: { lottery_name: NAME, lottery_id: "20001", lottery_type: 1, lottery_reality: 1 }
    },
    ...overrides
  };
}

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tide-redeem-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, "state.json");
  const calls = [];
  const responses = {
    [API.points]: ok(500000),
    [API.user]: ok({ user_basic: { user_id: "30001" } }),
    [API.history]: ok({ lottery_histories: [], count: 0 }),
    [API.benefits]: ok([benefit()], { count: 1 }),
    [API.eligibility]: ok({}),
    [API.detail]: ok(detail()),
    [API.address]: ok(null),
    [API.purchase]: ok({}),
    ...overrides
  };
  const callApi = async (apiPath, body, method) => {
    calls.push({ path: apiPath, body: structuredClone(body), method });
    assert.ok(Object.hasOwn(responses, apiPath), `不应请求未知接口 ${apiPath}`);
    const response = responses[apiPath];
    return structuredClone(typeof response === "function" ? await response(body, method) : response);
  };
  const run = (options = {}) => runRedemption({
    enabled: true, callApi, stateFile, address: ADDRESS, now: NOW, ...options
  });
  return {
    dir, stateFile, calls, responses, run,
    purchases: () => calls.filter((call) => call.path === API.purchase)
  };
}

async function absent(file) {
  await assert.rejects(access(file), { code: "ENOENT" });
}

function onlySafeFields(result) {
  const allowed = new Set(["status", "message", "name", "price", "stock", "errNo", "attempted"]);
  assert.ok(Object.keys(result).every((key) => allowed.has(key)));
  const serialized = JSON.stringify(result);
  for (const value of Object.values(ADDRESS)) assert.ok(!serialized.includes(value));
  assert.ok(!serialized.includes("私密错误内容"));
}

test("未启用时不调用接口也不读写状态", async (t) => {
  const f = await fixture(t);
  const result = await f.run({ enabled: false });
  assert.equal(result.status, "disabled");
  assert.equal(result.attempted, false);
  assert.equal(f.calls.length, 0);
  await absent(f.stateFile);
});

test("余额和身份接口按要求调用并兼容 user.user_id", async (t) => {
  const f = await fixture(t, { [API.user]: ok({ user: { user_id: "30002" } }) });
  const result = await f.run({ dryRun: true });
  assert.equal(result.status, "dry_run");
  assert.deepEqual(f.calls[0], { path: API.points, body: undefined, method: "GET" });
  assert.deepEqual(f.calls[1], {
    path: API.user, body: { pack_req: { user: true } }, method: "POST"
  });
});

for (const endpoint of [API.points, API.user]) {
  test(`${endpoint} 失败时停止且不回显异常消息`, async (t) => {
    const f = await fixture(t, {
      [endpoint]: { err_no: 1001, err_msg: `私密错误内容 ${ADDRESS.receive_phone}` }
    });
    const result = await f.run();
    assert.equal(result.status, "failed");
    assert.equal(result.errNo, 1001);
    assert.equal(f.purchases().length, 0);
    onlySafeFields(result);
    await absent(f.stateFile);
  });
}

test("身份未确认或余额格式无效时停止", async (t) => {
  const f = await fixture(t);
  for (const data of [{}, { user_basic: { user_id: "0" } }]) {
    f.responses[API.user] = ok(data);
    assert.equal((await f.run()).status, "failed");
  }
  f.responses[API.points] = ok(null);
  assert.equal((await f.run()).status, "failed");
  assert.equal(f.purchases().length, 0);
});

test("缺少资格时不兑换，售罄时仍查询资格并保留库存信息", async (t) => {
  const f = await fixture(t, {
    [API.benefits]: ok([benefit(NAME, 400000, 0)], { count: 1 }),
    [API.eligibility]: { err_no: 7013, err_msg: "私密错误内容" }
  });
  const result = await f.run();
  assert.equal(result.status, "ineligible");
  assert.equal(result.errNo, 7013);
  assert.equal(result.stock, 0);
  assert.equal(f.calls.filter((call) => call.path === API.eligibility).length, 1);
  assert.equal(f.purchases().length, 0);
  assert.equal(result.attempted, false);
  onlySafeFields(result);
});

test("资格通过但库存为零时售罄且不查详情和兑换", async (t) => {
  const f = await fixture(t, { [API.benefits]: ok([benefit(NAME, 400000, 0)]) });
  const result = await f.run();
  assert.equal(result.status, "sold_out");
  assert.equal(f.calls.filter((call) => call.path === API.eligibility).length, 1);
  assert.ok(!f.calls.some((call) => call.path === API.detail));
  assert.equal(f.purchases().length, 0);
  await absent(f.stateFile);
});

test("其他资格错误使用固定消息和整数错误码，不重试", async (t) => {
  const f = await fixture(t, {
    [API.eligibility]: { err_no: 4321, err_msg: "私密错误内容" }
  });
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.equal(result.errNo, 4321);
  assert.equal(f.calls.filter((call) => call.path === API.eligibility).length, 1);
  assert.equal(f.purchases().length, 0);
  onlySafeFields(result);
});

test("余额不足时不提交兑换或写入尝试", async (t) => {
  const f = await fixture(t, { [API.points]: ok(399999) });
  const result = await f.run();
  assert.equal(result.status, "insufficient_points");
  assert.equal(result.price, 400000);
  assert.equal(f.purchases().length, 0);
  await absent(f.stateFile);
});

test("价格超过配置上限时不兑换", async (t) => {
  const f = await fixture(t);
  const result = await f.run({ maxPoints: 399999 });
  assert.equal(result.status, "failed");
  assert.match(result.message, /超过矿石上限/);
  assert.equal(f.purchases().length, 0);
});

test("价格和库存必须明确为有效非负数", async (t) => {
  const f = await fixture(t);
  for (const [field, value] of [
    ["count", undefined], ["count", -1], ["count", ""], ["count", true],
    ["today_cap", undefined], ["today_cap", -1], ["today_cap", null]
  ]) {
    const item = benefit();
    if (field === "today_cap") item.today_cap = value;
    else item.benefit_config[field] = value;
    f.responses[API.benefits] = ok([item]);
    assert.equal((await f.run()).status, "failed", `${field}=${value} 应停止兑换`);
  }
  assert.equal(f.purchases().length, 0);
});

test("详情价格上涨即停止，即使仍在上限和余额以内", async (t) => {
  const f = await fixture(t, {
    [API.benefits]: ok([benefit(NAME, 390000)]),
    [API.detail]: ok(detail(395000))
  });
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.match(result.message, /价格已上涨/);
  assert.equal(result.price, 395000);
  assert.equal(f.purchases().length, 0);
  await absent(f.stateFile);
});

test("详情名称、奖品标识或最新价格配置不符时停止", async (t) => {
  const f = await fixture(t);
  const wrongName = detail();
  wrongName.lottery.lottery_base.lottery_name = `${NAME}其他`;
  const wrongId = detail();
  wrongId.lottery.lottery_base.lottery_id = "99999";
  const missingPrice = detail(400000, { benefit_config: {} });
  for (const data of [wrongName, wrongId, missingPrice]) {
    f.responses[API.detail] = ok(data);
    assert.equal((await f.run()).status, "failed");
  }
  assert.equal(f.purchases().length, 0);
});

test("发布时保留奖品基础字段，但不允许详情覆盖显式收件信息", async (t) => {
  const f = await fixture(t);
  const data = detail();
  data.lottery.lottery_base.lottery_image = "测试奖品图片";
  f.responses[API.detail] = ok(data);
  assert.equal((await f.run()).status, "success");
  assert.equal(f.purchases()[0].body.lottery_image, "测试奖品图片");
  const g = await fixture(t);
  data.lottery.lottery_base.receive_address = "不应使用的详情地址";
  g.responses[API.detail] = ok(data);
  assert.equal((await g.run()).status, "failed");
  assert.equal(g.purchases().length, 0);
});

test("详情最新库存降为零时不兑换", async (t) => {
  const f = await fixture(t, {
    [API.detail]: ok(detail(400000, { benefit_config: { count: 400000, today_cap: 0 } }))
  });
  const result = await f.run();
  assert.equal(result.status, "sold_out");
  assert.equal(result.stock, 0);
  assert.equal(f.purchases().length, 0);
});

test("显式地址缺少任一项时不兑换，也不拼接官方地址", async (t) => {
  const f = await fixture(t, { [API.address]: ok(ADDRESS) });
  for (const field of Object.keys(ADDRESS)) {
    const address = { ...ADDRESS, [field]: " " };
    const result = await f.run({ address });
    assert.equal(result.status, "address_required");
  }
  assert.ok(!f.calls.some((call) => call.path === API.address));
  assert.equal(f.purchases().length, 0);
  await absent(f.stateFile);
});

test("官方未保存完整地址时不兑换，不能复用旧历史中的地址", async (t) => {
  const f = await fixture(t, {
    [API.history]: ok({
      lottery_histories: [{ lottery_name: "其他已发货奖品", ...ADDRESS }], count: 1
    }),
    [API.address]: ok(null)
  });
  const result = await f.run({ address: undefined });
  assert.equal(result.status, "address_required");
  assert.equal(f.purchases().length, 0);
  assert.deepEqual(f.calls.find((call) => call.path === API.address), {
    path: API.address, body: undefined, method: "GET"
  });
  onlySafeFields(result);
});

test("官方地址只取所需字段并支持 JSON 保存值", async (t) => {
  const f = await fixture(t, {
    [API.address]: ok({ value: JSON.stringify({ ...ADDRESS, token: "禁止传递的额外字段" }) })
  });
  const result = await f.run({ address: undefined });
  assert.equal(result.status, "success");
  const body = f.purchases()[0].body;
  assert.equal(body.receive_name, ADDRESS.receive_name);
  assert.equal(body.receive_phone, ADDRESS.receive_phone);
  assert.equal(body.receive_address, ADDRESS.receive_address);
  assert.ok(!Object.hasOwn(body, "token"));
  onlySafeFields(result);
});

test("演练检查全部通过但不提交兑换，不新建或改写尝试记录", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run({ dryRun: true })).status, "dry_run");
  await absent(f.stateFile);
  const previous = { version: 1, name: NAME, completed: false, attemptDate: "2026-12-01" };
  await writeFile(f.stateFile, JSON.stringify(previous));
  const before = await readFile(f.stateFile, "utf8");
  const result = await f.run({ dryRun: true });
  assert.equal(result.status, "dry_run");
  assert.equal(result.attempted, false);
  assert.equal(await readFile(f.stateFile, "utf8"), before);
  assert.equal(f.purchases().length, 0);
  await absent(`${f.stateFile}.lock`);
});

test("成功恰好提交一次，兑换请求前已原子保存北京时间尝试记录", async (t) => {
  const f = await fixture(t);
  f.responses[API.purchase] = async () => {
    const state = JSON.parse(await readFile(f.stateFile, "utf8"));
    assert.deepEqual(state, { version: 1, name: NAME, completed: false, attemptDate: "2026-12-02" });
    return ok({ receive_address: ADDRESS.receive_address, token: "响应中不应外泄的字段" });
  };
  const result = await f.run();
  assert.equal(result.status, "success");
  assert.equal(result.attempted, true);
  assert.equal(f.purchases().length, 1);
  assert.deepEqual(f.purchases()[0], {
    path: API.purchase,
    method: "POST",
    body: {
      ...ADDRESS, lottery_name: NAME, lottery_id: "20001", lottery_type: 1,
      lottery_reality: 1, benefit_id: "10001", remark: "", user_id: "30001"
    }
  });
  const state = JSON.parse(await readFile(f.stateFile, "utf8"));
  assert.deepEqual(state, { version: 1, name: NAME, completed: true, attemptDate: "2026-12-02" });
  for (const value of Object.values(ADDRESS)) assert.ok(!JSON.stringify(state).includes(value));
  onlySafeFields(result);
  await absent(`${f.stateFile}.lock`);
});

test("成功后同日及次日都永久停止，服务端历史未更新也不再购买", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, "success");
  assert.equal((await f.run()).status, "already_redeemed");
  assert.equal((await f.run({ now: new Date("2026-12-03T01:00:00Z") })).status, "already_redeemed");
  assert.equal(f.purchases().length, 1);
});

test("成功后完成标记写入失败会保留安全锁，阻止隔日再次兑换", async (t) => {
  const f = await fixture(t);
  const attemptBackup = `${f.stateFile}.attempt`;
  f.responses[API.purchase] = async () => {
    await rename(f.stateFile, attemptBackup);
    await mkdir(f.stateFile);
    return ok({});
  };
  const result = await f.run();
  assert.equal(result.status, "success");
  assert.match(result.message, /成功标记未能保存/);
  await access(`${f.stateFile}.lock`);
  // 恢复兑换前已落盘的尝试记录，安全锁仍必须阻止隔日再买。
  await rm(f.stateFile, { recursive: true });
  await rename(attemptBackup, f.stateFile);
  assert.equal((await f.run({ now: new Date("2026-12-03T01:00:00Z") })).status, "failed");
  assert.equal(f.purchases().length, 1);
});

test("已有成功标记时不再访问远端，登录态过期也保持已完成", async (t) => {
  const f = await fixture(t, { [API.points]: { err_no: 9999 } });
  await writeFile(f.stateFile, JSON.stringify({
    version: 1, name: NAME, completed: true, attemptDate: "2026-12-01"
  }));
  assert.equal((await f.run()).status, "already_redeemed");
  assert.equal(f.calls.length, 0);
});

test("历史确认已获奖后保存停止标记，后续历史缺失也不再兑换", async (t) => {
  const f = await fixture(t, { [API.history]: ok({ lottery_histories: [{ lottery_name: NAME }], count: 1 }) });
  assert.equal((await f.run()).status, "already_redeemed");
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).completed, true);
  f.responses[API.history] = ok({ lottery_histories: [], count: 0 });
  assert.equal((await f.run({ now: new Date("2026-12-03T01:00:00Z") })).status, "already_redeemed");
  assert.equal(f.purchases().length, 0);
});

test("只检查模式从历史确认已获奖时仍不写入本地状态", async (t) => {
  const f = await fixture(t, { [API.history]: ok({ lottery_histories: [{ lottery_name: NAME }], count: 1 }) });
  assert.equal((await f.run({ dryRun: true })).status, "already_redeemed");
  await absent(f.stateFile);
  await absent(`${f.stateFile}.lock`);
});

test("检查执行过程中跨过北京时间零点，提交按新日期记账且当天不重试", async (t) => {
  const f = await fixture(t);
  let clock = new Date("2026-12-02T15:59:55Z");
  f.responses[API.detail] = () => {
    clock = new Date("2026-12-02T16:00:01Z");
    return ok(detail());
  };
  f.responses[API.purchase] = () => { throw new Error("模拟兑换响应丢失"); };
  assert.equal((await f.run({ now: () => clock })).status, "unknown");
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).attemptDate, "2026-12-03");
  assert.equal((await f.run({ now: () => clock })).status, "attempted_today");
  assert.equal(f.purchases().length, 1);
});

test("已有当天尝试不会再次调用兑换", async (t) => {
  const f = await fixture(t);
  await writeFile(f.stateFile, JSON.stringify({
    version: 1, name: NAME, completed: false, attemptDate: "2026-12-02"
  }));
  const result = await f.run();
  assert.equal(result.status, "attempted_today");
  assert.equal(result.attempted, false);
  assert.equal(f.purchases().length, 0);
});

test("北京时间换日与 UTC 不同，以北京时间记录和限制尝试", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.run({ now: new Date("2026-12-01T16:01:00Z") })).status, "success");
  const state = JSON.parse(await readFile(f.stateFile, "utf8"));
  assert.equal(state.attemptDate, "2026-12-02");
});

test("第二页历史中已发货的目标也阻止重复兑换", async (t) => {
  const f = await fixture(t, {
    [API.history]: ({ page_no: pageNo, page_size: pageSize }) => {
      assert.equal(pageSize, 50);
      return ok({
        lottery_histories: pageNo === 1
          ? Array.from({ length: 50 }, () => ({ lottery_name: "其他奖品" }))
          : [{ lottery_name: NAME, status: "已发货", ...ADDRESS }],
        count: 51
      });
    }
  });
  const result = await f.run();
  assert.equal(result.status, "already_redeemed");
  assert.deepEqual(f.calls.filter((call) => call.path === API.history).map((call) => call.body.page_no), [1, 2]);
  assert.equal(f.purchases().length, 0);
  assert.ok(!f.calls.some((call) => call.path === API.benefits));
  onlySafeFields(result);
});

test("历史超过一千条明确失败，不能忽略后面的记录", async (t) => {
  const f = await fixture(t, {
    [API.history]: ok({
      lottery_histories: Array.from({ length: 50 }, () => ({ lottery_name: "其他奖品" })), count: 1001
    })
  });
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.match(result.message, /超过 1000 条/);
  assert.equal(f.purchases().length, 0);
});

test("分页历史短缺或总数发生变化时停止", async (t) => {
  const f = await fixture(t, {
    [API.history]: ok({ lottery_histories: [{ lottery_name: "其他奖品" }], count: 51 })
  });
  assert.equal((await f.run()).status, "failed");
  f.responses[API.history] = ({ page_no: pageNo }) => ok({
    lottery_histories: pageNo === 1 ? Array.from({ length: 50 }, () => ({ lottery_name: "其他奖品" })) : [],
    count: pageNo === 1 ? 51 : 50
  });
  assert.equal((await f.run()).status, "failed");
  assert.equal(f.purchases().length, 0);
});

test("福利列表按总数分页，精确找到第二页目标", async (t) => {
  const f = await fixture(t, {
    [API.benefits]: ({ page_no: pageNo, page_size: pageSize, type, got_channel: channel }) => {
      assert.equal(pageSize, 50);
      assert.equal(type, 1);
      assert.equal(channel, 2);
      return ok(pageNo === 1
        ? Array.from({ length: 50 }, (_, index) => benefit(`其他奖品${index}`))
        : [benefit()], { count: 51 });
    }
  });
  assert.equal((await f.run({ dryRun: true })).status, "dry_run");
  assert.deepEqual(f.calls.filter((call) => call.path === API.benefits).map((call) => call.body.page_no), [1, 2]);
  assert.equal(f.purchases().length, 0);
});

test("福利列表第一页找到目标仍检查后续分页完整性", async (t) => {
  const f = await fixture(t, {
    [API.benefits]: ({ page_no: pageNo }) => ok(pageNo === 1
      ? [benefit(), ...Array.from({ length: 49 }, (_, index) => benefit(`其他奖品${index}`))]
      : [], { count: 51 })
  });
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.match(result.message, /福利列表不完整/);
  assert.equal(f.calls.filter((call) => call.path === API.benefits).length, 2);
  assert.equal(f.purchases().length, 0);
});

test("无福利总数且恰好满页时继续查询下一页", async (t) => {
  const f = await fixture(t, {
    [API.benefits]: ({ page_no: pageNo }) => ok(pageNo === 1
      ? [benefit(), ...Array.from({ length: 49 }, (_, index) => benefit(`其他奖品${index}`))]
      : [])
  });
  assert.equal((await f.run({ dryRun: true })).status, "dry_run");
  assert.equal(f.calls.filter((call) => call.path === API.benefits).length, 2);
});

test("完整列表没有精确同名奖品或有多个同名时停止", async (t) => {
  const f = await fixture(t);
  for (const items of [[benefit(`${NAME}加大版`)], [benefit(), benefit()]]) {
    f.responses[API.benefits] = ok(items);
    assert.equal((await f.run()).status, "failed");
  }
  assert.equal(f.purchases().length, 0);
});

test("兑换网络结果未知会保留当天尝试并阻止同日重试，次日才可再检查兑换", async (t) => {
  const f = await fixture(t, {
    [API.purchase]: () => { throw new Error(`私密错误内容 ${ADDRESS.receive_address}`); }
  });
  const first = await f.run();
  assert.equal(first.status, "unknown");
  assert.equal(first.attempted, true);
  assert.equal(JSON.parse(await readFile(f.stateFile, "utf8")).completed, false);
  assert.equal((await f.run()).status, "attempted_today");
  assert.equal(f.purchases().length, 1);
  f.responses[API.purchase] = ok({});
  assert.equal((await f.run({ now: new Date("2026-12-03T01:00:00Z") })).status, "success");
  assert.equal(f.purchases().length, 2);
  onlySafeFields(first);
});

test("兑换响应无法确认时为未知，不把字符串零当作成功", async (t) => {
  for (const payload of [null, {}, { err_no: "0" }, { err_no: 0.5 }]) {
    const f = await fixture(t, { [API.purchase]: payload });
    const result = await f.run();
    assert.equal(result.status, "unknown");
    assert.equal(result.attempted, true);
    assert.equal((await f.run()).status, "attempted_today");
    assert.equal(f.purchases().length, 1);
  }
});

test("兑换明确失败只返回固定消息和整数错误码，当日也不重试", async (t) => {
  const f = await fixture(t, {
    [API.purchase]: { err_no: 8765, err_msg: `私密错误内容 ${ADDRESS.receive_phone}`, data: ADDRESS }
  });
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.equal(result.errNo, 8765);
  assert.equal(result.attempted, true);
  assert.equal((await f.run()).status, "attempted_today");
  assert.equal(f.purchases().length, 1);
  onlySafeFields(result);
});

test("状态损坏或字段不符时停止，绝不覆盖旧状态", async (t) => {
  const f = await fixture(t);
  const invalidStates = [
    "不是 JSON", "{}", "null",
    JSON.stringify({ version: 1, name: NAME, completed: false, attemptDate: "2026-02-30" }),
    JSON.stringify({ version: 1, name: "其他奖品", completed: false, attemptDate: null })
  ];
  for (const content of invalidStates) {
    await writeFile(f.stateFile, content);
    assert.equal((await f.run()).status, "failed");
    assert.equal(await readFile(f.stateFile, "utf8"), content);
  }
  assert.equal(f.purchases().length, 0);
});

test("原子写入尝试状态失败时绝不发出兑换请求", async (t) => {
  const f = await fixture(t);
  // 目标文件名可创建，原子临时文件名超过系统单组件上限，精确触发写入失败。
  const stateFile = path.join(f.dir, `${"s".repeat(230)}.json`);
  const result = await f.run({ stateFile });
  assert.equal(result.status, "failed");
  assert.match(result.message, /无法保存兑换尝试记录/);
  assert.equal(result.attempted, false);
  assert.equal(f.purchases().length, 0);
  await absent(stateFile);
  await absent(`${stateFile}.lock`);
});

test("状态目录无法创建时停止，不提交兑换", async (t) => {
  const f = await fixture(t);
  const blocker = path.join(f.dir, "blocker");
  await writeFile(blocker, "不是目录");
  const result = await f.run({ stateFile: path.join(blocker, "state.json") });
  assert.equal(result.status, "failed");
  assert.equal(f.purchases().length, 0);
});

test("本机已有安全锁时停止且不删除其他进程的锁", async (t) => {
  const f = await fixture(t);
  await writeFile(`${f.stateFile}.lock`, "其他进程持有");
  const result = await f.run();
  assert.equal(result.status, "failed");
  assert.equal(f.purchases().length, 0);
  assert.equal(await readFile(`${f.stateFile}.lock`, "utf8"), "其他进程持有");
});

test("共享状态的并行运行最多只有一次真实兑换请求", async (t) => {
  const f = await fixture(t);
  const results = await Promise.all([f.run(), f.run()]);
  assert.equal(f.purchases().length, 1);
  assert.equal(results.filter((item) => item.status === "success").length, 1);
  assert.ok(results.some((item) => ["failed", "attempted_today", "already_redeemed"].includes(item.status)));
});

test("通知只格式化白名单字段，转义 HTML 且不泄露地址或原始响应", () => {
  const result = {
    status: "ineligible", message: `资格不足 <检查> & \"确认\" '测试'`,
    name: "杯子 <红色> & \"蓝色\" '绿色'", price: 400000, stock: 0, errNo: 7013,
    attempted: false, ...ADDRESS,
    data: { ...ADDRESS, token: "不能显示的令牌" },
    rawResponse: { err_msg: "私密错误内容" }
  };
  const lines = formatRedemptionLines(result);
  assert.ok(Array.isArray(lines));
  const text = lines.join("\n");
  assert.match(text, /资格不足 &lt;检查&gt; &amp; &quot;确认&quot; &#39;测试&#39;/);
  assert.match(text, /杯子 &lt;红色&gt; &amp; &quot;蓝色&quot; &#39;绿色&#39;/);
  assert.match(text, /今日库存：0/);
  assert.match(text, /错误码：7013/);
  for (const value of [...Object.values(ADDRESS), "不能显示的令牌", "私密错误内容"]) {
    assert.ok(!text.includes(value));
  }
  assert.ok(!text.includes("<红色>"));
});

test("未知结果的通知不会把原始字段或无效数字序列化", () => {
  const text = formatRedemptionLines({
    status: "未定义状态", price: ADDRESS, stock: NaN, errNo: "<script>",
    address: ADDRESS, rawResponse: ADDRESS
  }).join("\n");
  assert.match(text, /兑换检查失败/);
  assert.ok(!text.includes("script"));
  for (const value of Object.values(ADDRESS)) assert.ok(!text.includes(value));
});
