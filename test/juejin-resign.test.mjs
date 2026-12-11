import assert from "node:assert/strict";
import test from "node:test";
import { findMissedDates, pickResignCard, runResign } from "../scripts/juejin-resign.mjs";

const NOW = new Date("2026-12-11T12:00:00+08:00");
const day = (label) => Date.parse(`${label}T00:00:00+08:00`) / 1000;

test("findMissedDates 只取近30天内今天之前的漏签", () => {
  const calendar = [
    { date: day("2026-11-01"), status: 2 },
    { date: day("2026-12-08"), status: 2 },
    { date: day("2026-12-11"), status: 2 },
    { date: day("2026-12-10"), status: 3 },
    { date: day("2026-12-12"), status: 4 }
  ];
  assert.deepEqual(findMissedDates([calendar], NOW), [day("2026-12-08")]);
});

test("pickResignCard 优先常规条目", () => {
  const weekend = { benefit_config: { lottery_name: "补签卡", redeem_type: 2 } };
  const regular = { benefit_config: { lottery_name: "补签卡", redeem_type: 1 } };
  assert.equal(pickResignCard([weekend, regular]), regular);
  assert.equal(pickResignCard([]), null);
});

function fakeApi({ cards = 0, price = 500 } = {}) {
  const calls = [];
  let cardCount = cards;
  const callApi = async (path, body) => {
    calls.push(path);
    switch (path) {
      case "/growth_api/v1/get_by_month":
        return { err_no: 0, data: [
          { date: day("2026-12-08"), status: 2 },
          { date: day("2026-12-11"), status: 1 }
        ] };
      case "/growth_api/v1/get_by_near":
        return { err_no: 0, data: [] };
      case "/growth_api/v1/get_cur_supp":
        return { err_no: 0, data: cardCount };
      case "/growth_api/v1/get_benefit_page":
        return { err_no: 0, data: [{
          benefit_config: { benefit_id: "111", lottery_id: "222", lottery_name: "补签卡", count: price, redeem_type: 1 },
          lottery: { lottery_base: { lottery_id: "222", lottery_name: "补签卡" } },
          today_cap: 100
        }] };
      case "/growth_api/v1/get_cur_point":
        return { err_no: 0, data: 464502 };
      case "/user_api/v1/user/get_info_pack":
        return { err_no: 0, data: { user_basic: { user_id: "333" } } };
      case "/growth_api/v1/publish_benefit_history":
        cardCount += 1;
        return { err_no: 0, data: {} };
      case "/growth_api/v1/get_by_supp":
        return cardCount > 0 ? { err_no: 0, data: { continuous_count: 11 } } : { err_no: 7006 };
      case "/growth_api/v1/check_in_supp":
        cardCount -= 1;
        return { err_no: 0, data: {} };
      default:
        throw new Error(`unexpected ${path}`);
    }
  };
  return { callApi, calls };
}

test("无卡时先兑换再补签", async () => {
  const { callApi, calls } = fakeApi({ cards: 0 });
  const result = await runResign({ callApi, now: NOW });
  assert.equal(result.status, "success");
  assert.deepEqual(result.resignedDates, ["2026-12-08"]);
  assert.equal(result.cardsBought, 1);
  assert.equal(result.pointsSpent, 500);
  assert.ok(calls.indexOf("/growth_api/v1/publish_benefit_history") <
    calls.indexOf("/growth_api/v1/check_in_supp"));
});

test("有卡直接补签不兑换", async () => {
  const { callApi, calls } = fakeApi({ cards: 2 });
  const result = await runResign({ callApi, now: NOW });
  assert.equal(result.status, "success");
  assert.equal(result.cardsBought, 0);
  assert.ok(!calls.includes("/growth_api/v1/publish_benefit_history"));
});

test("dry-run 不兑换不补签", async () => {
  const { callApi, calls } = fakeApi({ cards: 0 });
  const result = await runResign({ callApi, dryRun: true, now: NOW });
  assert.equal(result.status, "dry_run");
  assert.ok(!calls.includes("/growth_api/v1/publish_benefit_history"));
  assert.ok(!calls.includes("/growth_api/v1/check_in_supp"));
});

test("价格超过上限不兑换", async () => {
  const { callApi, calls } = fakeApi({ cards: 0, price: 5000 });
  const result = await runResign({ callApi, maxPointsPerCard: 1000, now: NOW });
  assert.equal(result.status, "failed");
  assert.ok(!calls.includes("/growth_api/v1/publish_benefit_history"));
});

test("无漏签跳过", async () => {
  const callApi = async (path) => {
    if (path.includes("get_by_")) return { err_no: 0, data: [{ date: day("2026-12-10"), status: 3 }] };
    throw new Error("unexpected");
  };
  const result = await runResign({ callApi, now: NOW });
  assert.equal(result.status, "none");
});
