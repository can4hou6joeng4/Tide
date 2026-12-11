// 补签：检测近 30 天漏签日期，补签卡不足时先以矿石兑换补签卡，再逐日补签。
// 接口均为掘金网页正常请求（2026-12-11 实测）：
//   GET  /growth_api/v1/get_by_month / get_by_near  签到日历（status: 1=今日已签 2=漏签 3=已签 4=未来）
//   GET  /growth_api/v1/get_cur_supp                当前补签卡张数
//   POST /growth_api/v1/get_by_supp {date}          补签预检（7006=补签卡为 0）
//   POST /growth_api/v1/check_in_supp {date}        提交补签（消耗 1 张补签卡）
//   POST /growth_api/v1/get_benefit_page type=2     社区道具列表（含补签卡，常规价 500 矿石）
//   POST /growth_api/v1/publish_benefit_history     兑换补签卡

const CARD_NAME = "补签卡";
const LACK_OF_SUPP = 7006;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonnegativeNumber(value) {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value)) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER
    ? number
    : null;
}

function validId(value) {
  return (typeof value === "string" && value.trim() === value && value.length > 0 &&
    value.length <= 200 && !["0", "null", "undefined"].includes(value) &&
    /^[A-Za-z0-9_-]+$/.test(value) && !value.startsWith("-")) ||
    (Number.isSafeInteger(value) && value > 0);
}

function dateLabel(unixSeconds) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(new Date(unixSeconds * 1000));
}

function shanghaiTodayStart(now) {
  const label = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
  }).format(now);
  return Date.parse(`${label}T00:00:00+08:00`) / 1000;
}

class ResignFailure extends Error {}

async function checkedApi(callApi, apiPath, body, label) {
  let response;
  try {
    response = await callApi(apiPath, body, body === undefined ? "GET" : "POST");
  } catch {
    throw new ResignFailure(`${label}请求失败，已停止补签`);
  }
  if (!isObject(response) || response.err_no !== 0) {
    throw new ResignFailure(`${label}未通过（err_no=${response?.err_no ?? "未知"}），已停止补签`);
  }
  return response;
}

/** 从日历数据中挑出近 30 天内、今天之前的漏签日期（status=2）。 */
export function findMissedDates(calendars, now = new Date()) {
  const todayStart = shanghaiTodayStart(now);
  const earliest = todayStart - 30 * 86400;
  const missed = new Map();
  for (const calendar of calendars) {
    if (!Array.isArray(calendar)) continue;
    for (const item of calendar) {
      if (!isObject(item)) continue;
      const date = nonnegativeNumber(item.date);
      if (date === null || item.status !== 2) continue;
      if (date >= earliest && date < todayStart) missed.set(date, date);
    }
  }
  return [...missed.values()].sort((a, b) => a - b);
}

/** 在社区道具列表中选常规补签卡（redeem_type=1），避开周末限时条目。 */
export function pickResignCard(items) {
  const cards = (Array.isArray(items) ? items : []).filter(
    (item) => isObject(item) && isObject(item.benefit_config) &&
      item.benefit_config.lottery_name === CARD_NAME
  );
  if (cards.length === 0) return null;
  return cards.find((item) => item.benefit_config.redeem_type === 1) ?? cards[0];
}

export async function runResign(options = {}) {
  const {
    callApi, enabled = true, dryRun = false,
    maxPointsPerCard = 1000, maxDays = 31, now = () => new Date()
  } = options;
  const result = {
    status: "skipped", message: "", missedDates: [], resignedDates: [],
    cardsBefore: null, cardsBought: 0, cardPrice: null, pointsSpent: 0
  };
  try {
    if (enabled === false) {
      result.status = "disabled";
      result.message = "补签未启用";
      return result;
    }
    if (enabled !== true || typeof callApi !== "function" ||
        nonnegativeNumber(maxPointsPerCard) === null ||
        !Number.isSafeInteger(maxDays) || maxDays <= 0) {
      throw new ResignFailure("补签参数无效，已停止补签");
    }
    const currentTime = typeof now === "function" ? now() : now;

    const [month, near] = await Promise.all([
      checkedApi(callApi, "/growth_api/v1/get_by_month", undefined, "签到日历查询"),
      checkedApi(callApi, "/growth_api/v1/get_by_near", undefined, "上月签到日历查询")
    ]);
    const missed = findMissedDates([month.data, near.data], currentTime).slice(0, maxDays);
    result.missedDates = missed.map(dateLabel);
    if (missed.length === 0) {
      result.status = "none";
      result.message = "近 30 天无漏签";
      return result;
    }

    const supp = await checkedApi(callApi, "/growth_api/v1/get_cur_supp", undefined, "补签卡查询");
    let cards = nonnegativeNumber(supp.data);
    if (cards === null || !Number.isSafeInteger(cards)) {
      throw new ResignFailure("补签卡数量无效，已停止补签");
    }
    result.cardsBefore = cards;

    const need = Math.max(0, missed.length - cards);
    if (need > 0) {
      const list = await checkedApi(callApi, "/growth_api/v1/get_benefit_page", {
        page_no: 1, page_size: 50, type: 2, got_channel: 2
      }, "补签卡列表查询");
      const card = pickResignCard(list.data);
      if (!card) throw new ResignFailure("福利列表中未找到补签卡，已停止补签");
      const config = card.benefit_config;
      const price = nonnegativeNumber(config.count);
      const stock = nonnegativeNumber(card.today_cap);
      if (!validId(config.benefit_id) || !validId(config.lottery_id) ||
          price === null || stock === null) {
        throw new ResignFailure("补签卡信息无效，已停止补签");
      }
      result.cardPrice = price;
      if (price > Number(maxPointsPerCard)) {
        throw new ResignFailure(
          `补签卡价格 ${price} 矿石超过上限 ${maxPointsPerCard}，未兑换`);
      }
      if (stock < need) {
        throw new ResignFailure(`补签卡今日库存 ${stock} 不足 ${need} 张，未兑换`);
      }
      const pointsResponse = await checkedApi(
        callApi, "/growth_api/v1/get_cur_point", undefined, "余额查询");
      const points = nonnegativeNumber(pointsResponse.data);
      if (points === null) throw new ResignFailure("矿石余额无效，已停止补签");
      if (points < price * need) {
        result.status = "insufficient_points";
        result.message = `矿石不足兑换 ${need} 张补签卡（需 ${price * need}，现有 ${points}）`;
        return result;
      }
      if (dryRun) {
        result.status = "dry_run";
        result.message = `演练：将兑换 ${need} 张补签卡（${price} 矿石/张）并补签 ${result.missedDates.join("、")}`;
        return result;
      }
      const userResponse = await checkedApi(callApi, "/user_api/v1/user/get_info_pack", {
        pack_req: { user: true }
      }, "用户身份查询");
      const userId = userResponse.data?.user_basic?.user_id ?? userResponse.data?.user?.user_id;
      if (!validId(userId)) throw new ResignFailure("未确认有效登录用户，已停止补签");
      const base = card.lottery?.lottery_base;
      if (!isObject(base) || base.lottery_name !== CARD_NAME) {
        throw new ResignFailure("补签卡详情不符，已停止补签");
      }
      for (let i = 0; i < need; i += 1) {
        let purchase;
        try {
          purchase = await callApi("/growth_api/v1/publish_benefit_history", {
            receive_name: "", receive_phone: "", receive_address: "",
            ...base, benefit_id: config.benefit_id, remark: "", user_id: userId
          }, "POST");
        } catch {
          throw new ResignFailure(
            `兑换第 ${i + 1} 张补签卡结果未知，已停止，请核对补签卡数量`);
        }
        if (!isObject(purchase) || purchase.err_no !== 0) {
          throw new ResignFailure(
            `兑换补签卡失败（err_no=${purchase?.err_no ?? "未知"}），已停止补签`);
        }
        result.cardsBought += 1;
        result.pointsSpent += price;
      }
      const after = await checkedApi(callApi, "/growth_api/v1/get_cur_supp", undefined, "补签卡复查");
      cards = nonnegativeNumber(after.data) ?? cards;
      if (cards < missed.length) {
        throw new ResignFailure(
          `兑换后补签卡 ${cards} 张仍不足 ${missed.length} 张，已停止补签`);
      }
    } else if (dryRun) {
      result.status = "dry_run";
      result.message = `演练：已有 ${cards} 张补签卡，将补签 ${result.missedDates.join("、")}`;
      return result;
    }

    for (const date of missed) {
      const check = await callApi("/growth_api/v1/get_by_supp", { date }, "POST")
        .catch(() => null);
      if (!isObject(check) || check.err_no !== 0) {
        throw new ResignFailure(
          `${dateLabel(date)} 补签预检未通过（err_no=${check?.err_no ?? "未知"}），已停止`);
      }
      const submit = await callApi("/growth_api/v1/check_in_supp", { date }, "POST")
        .catch(() => null);
      if (!isObject(submit) || submit.err_no !== 0) {
        throw new ResignFailure(
          `${dateLabel(date)} 补签提交失败（err_no=${submit?.err_no ?? "未知"}），已停止`);
      }
      result.resignedDates.push(dateLabel(date));
    }
    result.status = "success";
    result.message = `补签成功 ${result.resignedDates.length} 天：${result.resignedDates.join("、")}` +
      (result.cardsBought > 0
        ? `（兑换补签卡 ${result.cardsBought} 张，花费 ${result.pointsSpent} 矿石）`
        : "");
    return result;
  } catch (error) {
    result.status = "failed";
    result.message = error instanceof ResignFailure
      ? error.message
      : "补签检查发生异常，已停止补签";
    return result;
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function formatResignLines(result) {
  if (!isObject(result)) return ["补签：结果无效"];
  const icon = result.status === "success" ? "✅"
    : result.status === "failed" ? "❌"
    : result.status === "none" ? "☑️" : "⏭️";
  const lines = [`${icon} ${escapeHtml(result.message || "未执行")}`];
  if (Array.isArray(result.missedDates) && result.missedDates.length > 0 &&
      result.status !== "success") {
    lines.push(`• 漏签日期：${escapeHtml(result.missedDates.join("、"))}`);
  }
  if (typeof result.cardsBefore === "number") {
    lines.push(`• 补签卡：原有 ${result.cardsBefore} 张` +
      (result.cardsBought > 0 ? `，新兑换 ${result.cardsBought} 张` : ""));
  }
  return lines;
}
