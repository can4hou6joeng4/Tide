import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";

const DEFAULT_NAME = "富光吨杯桶-随机颜色";
const PAGE_SIZE = 50;
const MAX_RECORDS = 1000;
const MESSAGES = Object.freeze({
  disabled: "自动兑换未启用",
  sold_out: "目标奖品今日已售罄",
  ineligible: "账号暂不具备目标奖品的兑换资格",
  insufficient_points: "当前矿石不足，未提交兑换",
  address_required: "缺少完整收件信息，请明确提供或在掘金保存收货地址",
  already_redeemed: "已有目标奖品的兑换或中奖记录，永久停止自动兑换",
  attempted_today: "北京时间今日已提交过兑换尝试，今天不再重试",
  dry_run: "检查通过，仅演练，未提交兑换",
  success: "目标奖品兑换成功，永久停止自动兑换",
  unknown: "兑换结果无法确认，今日不再自动重试，请核对掘金记录",
  failed: "兑换检查失败，未提交兑换"
});

class CheckFailure extends Error {
  constructor(message, errNo) {
    super(message);
    this.errNo = Number.isSafeInteger(errNo) ? errNo : undefined;
  }
}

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

function sameId(left, right) {
  return validId(left) && validId(right) && String(left) === String(right);
}

function dateInShanghai(date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(date);
  const part = (type) => parts.find((item) => item.type === type).value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function validDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

function freshState(name) {
  return { version: 1, name, completed: false, attemptDate: null };
}

async function loadState(stateFile, name) {
  let content;
  try {
    content = await readFile(stateFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return freshState(name);
    throw new CheckFailure("无法读取兑换状态，已停止兑换");
  }
  let state;
  try {
    state = JSON.parse(content);
  } catch {
    throw new CheckFailure("兑换状态文件损坏，已停止兑换");
  }
  const keys = ["version", "name", "completed", "attemptDate"];
  if (!isObject(state) || Object.keys(state).length !== keys.length ||
      !keys.every((key) => Object.hasOwn(state, key)) ||
      state.version !== 1 || state.name !== name || typeof state.completed !== "boolean" ||
      (state.attemptDate !== null && !validDate(state.attemptDate)) ||
      (state.completed && state.attemptDate === null)) {
    throw new CheckFailure("兑换状态文件无效或目标不符，已停止兑换");
  }
  return state;
}

async function saveState(stateFile, state) {
  const temporary = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporary, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(state)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temporary, stateFile);
  } finally {
    if (handle) await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
  }
}

async function checkedApi(callApi, apiPath, body, label) {
  let response;
  try {
    response = await callApi(apiPath, body, body === undefined ? "GET" : "POST");
  } catch {
    throw new CheckFailure(`${label}请求失败，已停止兑换`);
  }
  if (!isObject(response) || response.err_no !== 0) {
    throw new CheckFailure(`${label}未通过，已停止兑换`, response?.err_no);
  }
  return response;
}

function recordCount(value, label) {
  const count = nonnegativeNumber(value);
  if (!Number.isSafeInteger(count)) throw new CheckFailure(`${label}数量无效，已停止兑换`);
  if (count > MAX_RECORDS) throw new CheckFailure(`${label}超过 1000 条，无法完整确认，已停止兑换`);
  return count;
}

async function hasPreviousPrize(callApi, name) {
  let total;
  let seen = 0;
  for (let pageNo = 1; ; pageNo += 1) {
    const response = await checkedApi(callApi, "/growth_api/v1/lottery_history/obj_by_page", {
      page_no: pageNo, page_size: PAGE_SIZE
    }, "历史记录查询");
    const histories = response.data?.lottery_histories;
    const count = recordCount(response.data?.count, "历史记录");
    if (!Array.isArray(histories) || (total !== undefined && total !== count) ||
        histories.length !== Math.min(PAGE_SIZE, count - seen) ||
        histories.some((item) => !isObject(item) || typeof item.lottery_name !== "string")) {
      throw new CheckFailure("历史记录不完整或发生变化，已停止兑换");
    }
    total = count;
    // 已发货记录同样算已获得；历史中的收件信息绝不用于本次兑换。
    if (histories.some((item) => item.lottery_name === name)) return true;
    seen += histories.length;
    if (seen === total) return false;
  }
}

async function findBenefit(callApi, name) {
  let total;
  let seen = 0;
  let found;
  for (let pageNo = 1; ; pageNo += 1) {
    const response = await checkedApi(callApi, "/growth_api/v1/get_benefit_page", {
      page_no: pageNo, page_size: PAGE_SIZE, type: 1, got_channel: 2
    }, "福利列表查询");
    const items = response.data;
    if (!Array.isArray(items) || items.length > PAGE_SIZE) {
      throw new CheckFailure("福利列表格式无效，已停止兑换");
    }
    if (Object.hasOwn(response, "count")) {
      const count = recordCount(response.count, "福利列表");
      if ((total !== undefined && total !== count) || seen > count) {
        throw new CheckFailure("福利列表数量发生变化，已停止兑换");
      }
      total = count;
    }
    if (total !== undefined && items.length !== Math.min(PAGE_SIZE, total - seen)) {
      throw new CheckFailure("福利列表不完整，已停止兑换");
    }
    if (items.some((item) => !isObject(item) || !isObject(item.benefit_config) ||
        typeof item.benefit_config.lottery_name !== "string")) {
      throw new CheckFailure("福利列表奖品信息无效，已停止兑换");
    }
    for (const item of items) {
      if (item.benefit_config.lottery_name !== name) continue;
      if (found) throw new CheckFailure("福利列表含多个同名目标，已停止兑换");
      found = item;
    }
    seen += items.length;
    if ((total !== undefined && seen === total) ||
        (total === undefined && items.length < PAGE_SIZE)) break;
    // 没有总数时必须继续读下一页；上限处明确失败，绝不默认列表已读完。
    if (seen >= MAX_RECORDS) {
      throw new CheckFailure("福利列表达到安全检查上限且未确认完整，已停止兑换");
    }
  }
  if (!found) throw new CheckFailure("完整福利列表中未找到目标奖品，已停止兑换");
  return found;
}

function shippingAddress(value) {
  // 官方保存值可能是对象、JSON 字符串或 value 包装；不接受历史记录地址。
  try {
    if (typeof value === "string") value = JSON.parse(value);
    if (isObject(value) && Object.hasOwn(value, "value")) {
      value = typeof value.value === "string" ? JSON.parse(value.value) : value.value;
    }
  } catch {
    return null;
  }
  const fields = ["receive_name", "receive_phone", "receive_address"];
  if (!isObject(value) || fields.some((key) => typeof value[key] !== "string" || !value[key].trim())) {
    return null;
  }
  return Object.fromEntries(fields.map((key) => [key, value[key].trim()]));
}

/** 独立兑换核心：调用者负责登录上下文，状态只保存目标、日期和成功标记。 */
export async function runRedemption(options = {}) {
  const context = { name: DEFAULT_NAME, attempted: false };
  const result = (status, message = MESSAGES[status], errNo) => {
    const output = { status, message, ...context };
    if (Number.isSafeInteger(errNo)) output.errNo = errNo;
    return output;
  };
  let lock;
  let lockFile;
  let keepLock = false;
  try {
    if (!isObject(options)) throw new CheckFailure("兑换参数无效，已停止兑换");
    const {
      callApi, stateFile, enabled = false, dryRun = false, targetName = DEFAULT_NAME,
      maxPoints = 400000, address, now = () => new Date()
    } = options;
    if (typeof targetName === "string" && targetName.trim() && targetName.length <= 200) {
      context.name = targetName;
    }
    if (enabled === false) return result("disabled");
    if (enabled !== true || typeof dryRun !== "boolean" || typeof callApi !== "function" ||
        typeof stateFile !== "string" || !stateFile.trim() || context.name !== targetName ||
        nonnegativeNumber(maxPoints) === null || (!(now instanceof Date) && typeof now !== "function")) {
      throw new CheckFailure("兑换参数无效，已停止兑换");
    }
    const readDay = () => {
      const date = typeof now === "function" ? now() : now;
      if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
        throw new CheckFailure("兑换时钟无效，已停止兑换");
      }
      return dateInShanghai(date);
    };
    const file = path.resolve(stateFile);
    const today = readDay();
    const state = await loadState(file, targetName);
    // 已有停止事实时无需继续访问远端，Cookie 过期也不会造成虚假的失败通知。
    if (state.completed) return result("already_redeemed");
    if (state.attemptDate !== null && state.attemptDate >= today) return result("attempted_today");
    const acquireLock = async () => {
      try {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        lockFile = `${file}.lock`;
        lock = await open(lockFile, "wx", 0o600);
      } catch {
        throw new CheckFailure("无法独占写入兑换状态，已停止兑换");
      }
    };
    const pointsResponse = await checkedApi(callApi, "/growth_api/v1/get_cur_point", undefined, "余额查询");
    const points = nonnegativeNumber(pointsResponse.data);
    if (points === null) throw new CheckFailure("矿石余额无效，已停止兑换");
    const userResponse = await checkedApi(callApi, "/user_api/v1/user/get_info_pack", {
      pack_req: { user: true }
    }, "用户身份查询");
    const userId = userResponse.data?.user_basic?.user_id ?? userResponse.data?.user?.user_id;
    if (!validId(userId)) throw new CheckFailure("未确认有效登录用户，已停止兑换");
    if (await hasPreviousPrize(callApi, targetName)) {
      if (!dryRun) {
        await acquireLock();
        const current = await loadState(file, targetName);
        try {
          await saveState(file, { ...current, completed: true, attemptDate: current.attemptDate ?? readDay() });
        } catch {
          throw new CheckFailure("已确认获得奖品，但无法保存停止标记，请核对本地状态");
        }
      }
      return result("already_redeemed");
    }

    const benefit = await findBenefit(callApi, targetName);
    const config = benefit.benefit_config;
    if (!validId(config.benefit_id) || !validId(config.lottery_id)) {
      throw new CheckFailure("目标奖品标识无效，已停止兑换");
    }
    const price = nonnegativeNumber(config.count);
    const stock = nonnegativeNumber(benefit.today_cap);
    if (price === null || stock === null) throw new CheckFailure("奖品价格或今日库存无效，已停止兑换");
    context.price = price;
    context.stock = stock;
    // 即使库存为零，也查询资格，通知可同时呈现库存与资格状态。
    let eligibility;
    try {
      eligibility = await callApi("/growth_api/v1/check_benefit_eligibility", {
        benefit_id: config.benefit_id
      }, "POST");
    } catch {
      throw new CheckFailure("兑换资格请求失败，已停止兑换");
    }
    if (eligibility?.err_no === 7013) return result("ineligible", MESSAGES.ineligible, 7013);
    if (!isObject(eligibility) || eligibility.err_no !== 0) {
      throw new CheckFailure("兑换资格未通过，已停止兑换", eligibility?.err_no);
    }
    if (stock === 0) return result("sold_out");
    if (price > Number(maxPoints)) throw new CheckFailure("奖品价格超过矿石上限，未提交兑换");
    if (price > points) return result("insufficient_points");

    const detailResponse = await checkedApi(callApi, "/growth_api/v1/get_benefit", {
      benefit_id: config.benefit_id
    }, "奖品详情查询");
    const detail = detailResponse.data;
    const base = detail?.lottery?.lottery_base;
    const latestConfig = detail?.benefit_config;
    if (!isObject(base) || base.lottery_name !== targetName || !sameId(base.lottery_id, config.lottery_id) ||
        !Number.isSafeInteger(nonnegativeNumber(base.lottery_type)) ||
        !Number.isSafeInteger(nonnegativeNumber(base.lottery_reality)) ||
        (detail.benefit_id !== undefined && !sameId(detail.benefit_id, config.benefit_id)) ||
        !isObject(latestConfig) ||
        (latestConfig.lottery_name !== undefined && latestConfig.lottery_name !== targetName) ||
        (latestConfig.lottery_id !== undefined && !sameId(latestConfig.lottery_id, config.lottery_id))) {
      throw new CheckFailure("奖品详情与目标不符或配置缺失，已停止兑换");
    }
    const latestPrice = nonnegativeNumber(latestConfig.count);
    if (latestPrice === null) throw new CheckFailure("奖品最新价格无效，已停止兑换");
    context.price = latestPrice;
    if (latestPrice > price) throw new CheckFailure("奖品价格已上涨，未提交兑换");
    if (latestPrice > Number(maxPoints)) throw new CheckFailure("奖品最新价格超过矿石上限，未提交兑换");
    if (latestPrice > points) return result("insufficient_points");
    if (Object.hasOwn(latestConfig, "today_cap")) {
      const latestStock = nonnegativeNumber(latestConfig.today_cap);
      if (latestStock === null) throw new CheckFailure("奖品最新库存无效，已停止兑换");
      context.stock = latestStock;
      if (latestStock === 0) return result("sold_out");
    }

    let receiving;
    if (address !== undefined) {
      receiving = shippingAddress(address);
    } else {
      const saved = await checkedApi(callApi, "/user_api/v1/data/get?key=welfare_shipping_address", undefined, "官方收货地址查询");
      receiving = shippingAddress(saved.data);
    }
    if (!receiving) return result("address_required");
    // 响应中的基础奖品信息不能覆盖已经明确确认的收件信息。
    if (Object.keys(receiving).some((key) => Object.hasOwn(base, key))) {
      throw new CheckFailure("奖品详情包含异常收件字段，已停止兑换");
    }
    if (dryRun) return result("dry_run");

    // 本机锁防止两个进程同时越过检查。锁遗留时停止，由维护者核对后处理。
    // Actions cache 只负责跨运行保留状态，并不提供分布式事务保证。
    await acquireLock();
    const current = await loadState(file, targetName);
    if (current.completed) return result("already_redeemed");
    // 网页检查可能跨过北京时间零点，提交前按锁内的新日期重新判断。
    const submitDay = readDay();
    if (current.attemptDate !== null && current.attemptDate >= submitDay) return result("attempted_today");
    const attemptedState = { ...current, attemptDate: submitDay };
    try {
      await saveState(file, attemptedState);
    } catch {
      throw new CheckFailure("无法保存兑换尝试记录，未提交兑换");
    }
    context.attempted = true;
    let purchase;
    try {
      purchase = await callApi("/growth_api/v1/publish_benefit_history", {
        ...receiving,
        ...base,
        benefit_id: config.benefit_id,
        remark: "",
        user_id: userId
      }, "POST");
    } catch {
      return result("unknown");
    }
    if (!isObject(purchase) || !Number.isSafeInteger(purchase.err_no)) return result("unknown");
    if (purchase.err_no !== 0) return result("failed", "兑换接口返回失败，今日不再自动重试", purchase.err_no);
    try {
      await saveState(file, { ...attemptedState, completed: true });
    } catch {
      // 服务端已明确成功。保留本机锁，防止成功标记写入失败后隔日再买。
      keepLock = true;
      return result("success", "兑换成功，但成功标记未能保存；已保留安全锁，请核对本地状态");
    }
    return result("success");
  } catch (error) {
    if (error instanceof CheckFailure) return result("failed", error.message, error.errNo);
    return result("failed", "兑换检查发生异常，已停止兑换");
  } finally {
    if (lock) {
      await lock.close().catch(() => {});
      if (!keepLock) await unlink(lockFile).catch(() => {});
    }
  }
}

function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

/** 只格式化白名单信息；忽略任意原始响应、异常对象及收件信息。 */
export function formatRedemptionLines(result, escape = escapeHtml) {
  if (!isObject(result)) return ["兑换：兑换结果无效"];
  const status = Object.hasOwn(MESSAGES, result.status) ? result.status : "failed";
  // 核心结果的 message 已采用固定分类文案，仍需转义 Telegram HTML。
  const message = typeof result.message === "string" ? result.message : MESSAGES[status];
  const lines = [`兑换：${escape(message)}`];
  if (typeof result.name === "string") lines.push(`目标奖品：${escape(result.name)}`);
  if (typeof result.price === "number" && nonnegativeNumber(result.price) !== null) {
    lines.push(`兑换价格：${escape(result.price)} 矿石`);
  }
  if (typeof result.stock === "number" && nonnegativeNumber(result.stock) !== null) {
    lines.push(`今日库存：${escape(result.stock)}`);
  }
  if (Number.isSafeInteger(result.errNo)) lines.push(`错误码：${result.errNo}`);
  if (result.attempted === true) lines.push("今日已提交兑换尝试");
  return lines;
}
