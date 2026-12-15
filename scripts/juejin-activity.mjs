// 掘金「高活跃」日常行为模块。
//
// 依据掘金官方公告：活跃度综合参考阅读、点赞、评论、发布沸点、发布文章，
// 具体算法与分值不公开，目的是避免刷量；上月活跃情况决定本月部分商品的
// 兑换资格。本模块按拟人节奏执行：每日阅读 8–12 篇（停留 25–60 秒）、
// 文章点赞 4–6 篇、沸点点赞 3–5 次、评论 1–2 条（默认开启），
// 发布沸点每 2–3 天 1 条（默认开启）。所有可配置量都有硬上限
// （等于各默认值最大值，评论至多 2 条、沸点至多 1 条/日），
// 配置写得再大也会被钳制，避免把账号推向刷量判定。
// 评论按文章标题/标签分前端、后端、AI、工具、工程化、通用六类，
// 每类以原创开头、观点模板、提问三段随机拼接并结合文章标题；
// 沸点使用 15 条原创文案。env 提供文案时覆盖内置池，也可分别关闭。
// 沸点间隔与已用文案 hash 保存在 .juejin-activity-state/state.json，
// GitHub Actions 用 cache 跨次运行保存，短期内避免重复文案。
// 本模块任何失败都只反映在自身结果里，不影响签到 / 抽奖 / 兑换主流程。
// 三段式：全天总量计划在首个分段生成并落状态文件，午间/晚间各执行一半
// （评论与发沸点归晚间），已完成分段与已读文章 ID 同日去重，总量不变。

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CAPS = {
  read: 12,
  like: 6,
  pinLike: 5,
  comment: 2,
  pinPublish: 1,
  dwellSeconds: 60,
  // 间隔越长越克制，不按量上限钳制，只防异常大值。
  gapSeconds: 60,
  pinIntervalDays: 30
};

// 收集 ID 时的滚动次数：首页文章需滚够才凑满 12 篇，沸点页滚 3 次凑满 5 个。
export const ARTICLE_SCROLL_TIMES = 6;
export const PIN_SCROLL_TIMES = 3;

const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_ACTIVITY_STATE_FILE = path.join(
  PROJECT_ROOT,
  ".juejin-activity-state",
  "state.json"
);

// 内置评论池按主题组织：每类 9 条原创观点模板（均含 {title}），
// 再与该类 4 个开头、4 个提问随机拼接，单类即有 144 种组合。
// 分类只依据文章标题与页面标签，不采集或复用其他用户的评论。
export const BUILTIN_COMMENT_TEMPLATES = Object.freeze({
  frontend: Object.freeze({
    openings: Object.freeze(["这篇前端视角很实在，", "刚好在复盘页面体验，", "组件这块最近正纠结，", "从用户感知出发看，"]),
    views: Object.freeze([
      "「{title}」把渲染时机和状态更新的关系讲得很具体，之前只看 API 很容易忽略这一层。",
      "「{title}」里对组件边界的拆法很实用，状态放哪一层一下子清楚了。",
      "读「{title}」最大的收获是先量测再优化，首屏和交互卡顿确实不能靠猜。",
      "「{title}」把样式隔离和复用之间的取舍说透了，项目里正好能对照检查。",
      "「{title}」对浏览器渲染流程的解释很顺，布局、绘制、合成这几步不再混在一起。",
      "「{title}」里提到的表单状态处理很贴近真实业务，校验和提交状态确实要分开管。",
      "「{title}」把路由与数据预取的时机讲明白了，页面切换的等待感能少很多。",
      "「{title}」对可访问性的提醒很及时，焦点管理和语义标签平时确实容易被赶工挤掉。",
      "「{title}」里缓存策略的例子选得好，静态资源和接口数据本来就不该用同一套规则。"
    ]),
    questions: Object.freeze(["你们项目里更倾向把这类状态放在组件内还是统一管理？", "线上量测时一般先看哪个指标？", "兼容旧浏览器时这套方案需要做哪些降级？", "团队里有没有把这类约定写进组件规范？"])
  }),
  backend: Object.freeze({
    openings: Object.freeze(["服务端这块写得很扎实，", "刚处理完类似的接口问题，", "从稳定性角度看，", "这篇的边界意识很好，"]),
    views: Object.freeze([
      "「{title}」把并发冲突和幂等处理放在一起讲，顺序很对，单独看哪一个都容易漏。",
      "「{title}」里对索引失效场景的列举很实用，慢查询排查时可以直接对照。",
      "读「{title}」后更认同先定数据模型再写接口，字段语义含糊后面全是返工。",
      "「{title}」把缓存穿透、击穿、雪崩分开讨论很清楚，三者的防护手段确实不同。",
      "「{title}」对事务边界的提醒很关键，跨服务调用塞进本地事务是常见隐患。",
      "「{title}」里限流与降级的取舍讲得克制，核心链路和非核心功能本就该分级。",
      "「{title}」把消息重复消费的处理说透了，幂等键和状态收敛缺一不可。",
      "「{title}」对连接池参数的解释很接地气，池子开太大反而会把数据库拖垮。",
      "「{title}」里错误码分层的思路值得借鉴，调用方能据此决定重试还是直接提示用户。"
    ]),
    questions: Object.freeze(["你们线上更常用哪种幂等实现？", "压测时瓶颈一般先出现在应用层还是数据库？", "这类方案在多实例部署下需要额外注意什么？", "故障演练时会专门覆盖这个场景吗？"])
  }),
  ai: Object.freeze({
    openings: Object.freeze(["AI 应用这块最近变化太快，", "刚好在评估类似方案，", "从落地成本看，", "这篇没有只谈概念，"]),
    views: Object.freeze([
      "「{title}」把提示词、上下文和工具调用分开讲很清楚，混在一起调优确实无从下手。",
      "「{title}」里对检索质量的讨论很实在，向量召回之外重排和切分策略同样关键。",
      "读「{title}」最大的提醒是先建评测集，没有量化基线，换模型全靠感觉。",
      "「{title}」把延迟和成本一起算进方案里，这点在真实产品里绕不开。",
      "「{title}」对幻觉兜底的处理很克制，引用来源和拒答边界都该提前设计。",
      "「{title}」里结构化输出的约束方法很实用，下游解析稳定性会好很多。",
      "「{title}」把智能体的状态管理讲明白了，长任务里上下文膨胀是真问题。",
      "「{title}」对微调与提示工程的取舍分析客观，不是所有问题都值得训练模型。",
      "「{title}」里数据清洗占的篇幅很合理，语料质量决定上限这句话不夸张。"
    ]),
    questions: Object.freeze(["你们评测时更看重准确率还是响应延迟？", "线上日志里会保留完整的提示词链路吗？", "模型切换时回归测试一般覆盖多少用例？", "成本超预期时通常先压缩上下文还是换小模型？"])
  }),
  tools: Object.freeze({
    openings: Object.freeze(["工具选对了确实省时间，", "这类效率话题我很感兴趣，", "刚好想整理自己的工作流，", "小工具大作用，"]),
    views: Object.freeze([
      "「{title}」把快捷键和工作流结合起来讲，比单纯罗列功能更容易真正用起来。",
      "「{title}」里对调试顺序的总结很实用，先缩小范围再深入细节能少走弯路。",
      "读「{title}」后想把常用命令再梳理一遍，重复操作确实值得脚本化。",
      "「{title}」对插件取舍的提醒很及时，装得多不等于效率高，冲突也更难排查。",
      "「{title}」把版本管理里的协作约定讲清楚了，分支策略先统一能省很多沟通。",
      "「{title}」里本地环境一致性的做法值得借鉴，新人入职配置最怕口口相传。",
      "「{title}」对日志检索技巧的介绍很具体，线上排查时分秒必争。",
      "「{title}」把编辑器配置和团队规范联系起来，这个角度比个人偏好更重要。",
      "「{title}」里自动化检查的例子选得好，能机器判断的就别靠人工记忆。"
    ]),
    questions: Object.freeze(["你们团队会把这类配置统一进仓库吗？", "上手成本大概需要多久？", "和同类工具相比最明显的短板是什么？", "有没有遇到过升级后配置失效的情况？"])
  }),
  engineering: Object.freeze({
    openings: Object.freeze(["工程化这块越做越觉得重要，", "从交付稳定性看，", "刚复盘完一次发布，", "这篇的清单意识很好，"]),
    views: Object.freeze([
      "「{title}」把流水线分阶段校验的理由讲透了，越早失败修复成本越低。",
      "「{title}」里对可观测性的拆解很完整，日志、指标、链路追踪确实缺一不可。",
      "读「{title}」后更认同回滚方案要提前演练，发布当天现想基本来不及。",
      "「{title}」把测试分层和投入产出联系起来很客观，不是覆盖率数字越高越好。",
      "「{title}」对配置管理的提醒很关键，环境差异是线上问题的高发来源。",
      "「{title}」里容量评估的方法很实在，留余量和算成本要同时考虑。",
      "「{title}」把代码评审的关注点排序讲清楚了，先看正确性再谈风格。",
      "「{title}」对依赖升级节奏的建议很稳，小步跟进比攒一年大升级安全得多。",
      "「{title}」里故障复盘只谈系统不谈个人，这一点对团队氛围很重要。"
    ]),
    questions: Object.freeze(["你们发布前有固定的检查清单吗？", "告警阈值一般多久复审一次？", "这类改造推进时最大的阻力是什么？", "回滚演练的频率大概是怎样的？"])
  }),
  general: Object.freeze({
    openings: Object.freeze(["这篇读得很顺，", "刚好对这个主题感兴趣，", "作者的拆解顺序很好，", "先收藏再慢慢消化，"]),
    views: Object.freeze([
      "「{title}」先定位问题再给方案，这个顺序很受用，排查类文章都该这么写。",
      "「{title}」把原理和落地细节都讲到了，例子选得也贴切，不悬空。",
      "「{title}」这篇的思路很有启发，尤其是取舍部分的分析，值得反复看。",
      "「{title}」写得很扎实，之前踩过的坑这里正好给了对照，受教了。",
      "「{title}」的结论总结得干净利落，准备按这个思路在项目里试一试。",
      "「{title}」把容易忽略的边界情况也提到了，这点在实际开发里太重要了。",
      "看完「{title}」对这个主题的理解又完整了一层，感谢分享。",
      "「{title}」的表达很克制，没有堆概念，干货密度也高。",
      "「{title}」适合当速查手册留着，关键步骤都标注得很清楚。"
    ]),
    questions: Object.freeze(["实际项目里落地时有没有遇到计划外的问题？", "后续会再写一篇进阶版吗？", "有没有推荐的延伸阅读？", "这个方案在小团队里推广成本高吗？"])
  })
});

// 兼容既有导出：扁平化全部观点模板（6 类 × 9 条）。
export const BUILTIN_COMMENT_TEXTS = Object.freeze(
  Object.values(BUILTIN_COMMENT_TEMPLATES).flatMap((pool) => pool.views)
);

// 内置沸点池：15 条原创技术向日常笔记，轮换发布并按 hash 去重。
export const BUILTIN_PIN_TEXTS = Object.freeze([
  "今日技术笔记：缓存失效比缓存命中更值得设计，过期策略和回源保护要一起考虑。",
  "复盘一个线上问题：日志里少了关键字段，排查多花了一倍时间。可观测性要在写代码时就埋好。",
  "小提醒：接口做幂等不只是加个唯一键，还要想清楚重复请求返回什么、状态如何收敛。",
  "读到一个观点：数据库索引不是越多越好，写入放大和维护成本同样要算进账里。",
  "今天把一段回调改成了 async/await，错误处理路径一下子清晰了，可读性也是性能的一部分。",
  "构建速度优化心得：先量测再动手，瓶颈经常不在以为的那个环节。",
  "接口契约先行真的省事：字段、错误码、分页语义谈清楚，前后端联调少一半返工。",
  "上线清单又添一条：回滚方案要在发布前验证，而不是出事时现想。",
  "代码评审时多问一句「失败了会怎样」，能提前拦住不少边界问题。",
  "监控告警的原则：宁可少而准。告警疲劳一旦形成，真正的故障也会被忽略。",
  "今天整理了一遍常用命令别名，重复三次以上的操作就值得脚本化，省下的都是专注力。",
  "性能优化的顺序：先确认瓶颈在哪一层，再决定改代码还是改架构，顺序反了全是白忙。",
  "写文档时把「为什么」放在「怎么做」前面，后来者改动时才知道哪些约束不能碰。",
  "接口超时要分级：核心链路宁可快速失败给兜底，非核心功能慢慢重试也没关系。",
  "复盘习惯：每个线上问题都留一句根因和一条防复发动作，攒起来就是团队的经验库。"
]);


function parseBoolean(value, defaultValue = false) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return defaultValue;
}

function parseCount(value, defaultValue, cap, floor = 0) {
  const text = String(value ?? "").trim();
  if (!text) return defaultValue;
  const parsed = Number(text);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(cap, Math.max(floor, Math.trunc(parsed)));
}

function isSet(value) {
  return String(value ?? "").trim() !== "";
}

function range(env, minName, maxName, defaultMin, defaultMax, cap, floor = 0) {
  let min = parseCount(env[minName], defaultMin, cap, floor);
  let max = parseCount(env[maxName], defaultMax, cap, floor);
  if (min > max) {
    if (isSet(env[maxName]) && !isSet(env[minName])) {
      // 只改了上限且低于默认下限时，下限随上限收紧（如 MAX=0 表示关闭该量）。
      min = max;
    } else if (isSet(env[minName]) && !isSet(env[maxName])) {
      max = min;
    } else {
      [min, max] = [max, min];
    }
  }
  return { min, max };
}

function parseTexts(value) {
  return String(value ?? "")
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => item.slice(0, 500));
}

export function parseActivityConfig(env = process.env) {
  const commentTexts = parseTexts(env.JUEJIN_ACTIVITY_COMMENT_TEXTS);
  const pinTexts = parseTexts(env.JUEJIN_ACTIVITY_PIN_TEXTS);
  return {
    enabled: parseBoolean(env.JUEJIN_ACTIVITY_ENABLED),
    dryRun: parseBoolean(env.JUEJIN_ACTIVITY_DRY_RUN),
    read: range(env, "JUEJIN_ACTIVITY_READ_MIN", "JUEJIN_ACTIVITY_READ_MAX", 8, 12, CAPS.read),
    like: range(env, "JUEJIN_ACTIVITY_LIKE_MIN", "JUEJIN_ACTIVITY_LIKE_MAX", 4, 6, CAPS.like),
    pinLike: range(env, "JUEJIN_ACTIVITY_PIN_LIKE_MIN", "JUEJIN_ACTIVITY_PIN_LIKE_MAX", 3, 5, CAPS.pinLike),
    // 评论与发沸点默认开启，env 设 false 可关闭；env 文案覆盖内置池。
    commentEnabled: parseBoolean(env.JUEJIN_ACTIVITY_COMMENT_ENABLED, true),
    comment: range(env, "JUEJIN_ACTIVITY_COMMENT_MIN", "JUEJIN_ACTIVITY_COMMENT_MAX", 1, 2, CAPS.comment),
    commentTexts: commentTexts.length > 0 ? commentTexts : [...BUILTIN_COMMENT_TEXTS],
    commentTextsCustom: commentTexts.length > 0,
    pinPublishEnabled: parseBoolean(env.JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED, true),
    pinIntervalDays: range(
      env,
      "JUEJIN_ACTIVITY_PIN_INTERVAL_MIN_DAYS",
      "JUEJIN_ACTIVITY_PIN_INTERVAL_MAX_DAYS",
      2,
      3,
      CAPS.pinIntervalDays,
      1
    ),
    pinTexts: pinTexts.length > 0 ? pinTexts : [...BUILTIN_PIN_TEXTS],
    pinTextsCustom: pinTexts.length > 0,
    dwellSeconds: range(env, "JUEJIN_ACTIVITY_DWELL_MIN_SECONDS", "JUEJIN_ACTIVITY_DWELL_MAX_SECONDS", 25, 60, CAPS.dwellSeconds),
    gapSeconds: range(env, "JUEJIN_ACTIVITY_GAP_MIN_SECONDS", "JUEJIN_ACTIVITY_GAP_MAX_SECONDS", 8, 25, CAPS.gapSeconds),
    stateFile: String(env.JUEJIN_ACTIVITY_STATE_PATH ?? "").trim() || DEFAULT_ACTIVITY_STATE_FILE
  };
}

function randomInt({ min, max }, random) {
  if (max <= min) return min;
  return min + Math.floor(random() * (max - min + 1));
}

export function planActivity(config, random = Math.random, { pinDue = true } = {}) {
  const read = randomInt(config.read, random);
  return {
    read,
    // 点赞/评论数不超过计划阅读数，只互动真正打开读过的内容。
    like: Math.min(read, randomInt(config.like, random)),
    pinLike: randomInt(config.pinLike, random),
    comment: config.commentEnabled && config.commentTexts.length > 0
      ? Math.min(read, CAPS.comment, randomInt(config.comment, random))
      : 0,
    // 沸点至多 1 条/日，且须到达间隔日期（pinDue 由状态文件判定）。
    pinPublish: config.pinPublishEnabled && config.pinTexts.length > 0 && pinDue
      ? CAPS.pinPublish
      : 0
  };
}

// 全天总量拆午间/晚间两段：阅读/点赞/沸点点赞对半（午间取 ceil），
// 评论与发沸点全部归晚间。两段之和恒等于全天计划，总量不变。
export function splitActivityPlan(planned) {
  const half = (n) => Math.ceil(n / 2);
  const midday = {
    read: half(planned.read),
    like: half(planned.like),
    pinLike: half(planned.pinLike),
    comment: 0,
    pinPublish: 0
  };
  const evening = {
    read: planned.read - midday.read,
    like: planned.like - midday.like,
    pinLike: planned.pinLike - midday.pinLike,
    comment: planned.comment,
    pinPublish: planned.pinPublish
  };
  return { midday, evening };
}

function sanitizePlan(value) {
  if (!value || typeof value !== "object") return null;
  const plan = {};
  for (const key of ["read", "like", "pinLike", "comment", "pinPublish"]) {
    if (!Number.isInteger(value[key]) || value[key] < 0) return null;
    plan[key] = Math.min(value[key], CAPS[key]);
  }
  return plan;
}

function sanitizeSegmentDay(value) {
  if (!value || typeof value !== "object" || !isDateString(value.date)) return null;
  const planned = sanitizePlan(value.planned);
  const midday = sanitizePlan(value.midday);
  const evening = sanitizePlan(value.evening);
  if (!planned || !midday || !evening) return null;
  return {
    date: value.date,
    planned,
    midday,
    evening,
    completed: Array.isArray(value.completed)
      ? [...new Set(value.completed.filter((v) => ["midday", "evening"].includes(v)))]
      : [],
    readArticleIds: Array.isArray(value.readArticleIds)
      ? [...new Set(value.readArticleIds.filter((v) => /^\d+$/.test(String(v))).map(String))].slice(0, CAPS.read)
      : []
  };
}

// ---- 沸点间隔状态（北京时间） ----

export function beijingDateString(now = new Date()) {
  const date = now instanceof Date ? now : new Date(now);
  // 北京时间无夏令时，UTC+8 偏移即可。
  return new Date(date.getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function isDateString(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export function addDays(dateString, days) {
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export const USED_TEXT_HASH_LIMIT = 240;
export const USED_TEXT_HASH_RETENTION_DAYS = 60;

export function isPinDue(state, today, pinIntervalDays) {
  if (!state || (!state.lastPinDate && !state.nextPinDate)) return true;
  // 当天已发过绝不再发，即使状态里的 nextPinDate 写错。
  if (state.lastPinDate === today) return false;
  if (isDateString(state.nextPinDate)) return today >= state.nextPinDate;
  if (isDateString(state.lastPinDate)) {
    return today >= addDays(state.lastPinDate, pinIntervalDays.min);
  }
  return true;
}

async function loadActivityState(stateFile) {
  let raw;
  try {
    raw = await readFile(stateFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { state: {}, corrupt: false };
    return { state: {}, corrupt: true };
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { state: {}, corrupt: true };
    }
    const state = {};
    if (isDateString(parsed.lastPinDate)) state.lastPinDate = parsed.lastPinDate;
    if (isDateString(parsed.nextPinDate)) state.nextPinDate = parsed.nextPinDate;
    if (Number.isInteger(parsed.lastPinTextIndex) && parsed.lastPinTextIndex >= 0) {
      state.lastPinTextIndex = parsed.lastPinTextIndex;
    }
    if (Array.isArray(parsed.usedTextHashes)) {
      state.usedTextHashes = parsed.usedTextHashes.filter((entry) =>
        entry && typeof entry === "object" &&
        /^[a-f0-9]{64}$/.test(entry.hash ?? "") &&
        ["comment", "pin"].includes(entry.kind) &&
        isDateString(entry.date)
      ).slice(-USED_TEXT_HASH_LIMIT);
    }
    const segmentDay = sanitizeSegmentDay(parsed.segmentDay);
    if (segmentDay) state.segmentDay = segmentDay;
    // 有内容却解析不出有效日期或文案记录，视为损坏，避免重复发布。
    if (Object.keys(parsed).length > 0 && !state.lastPinDate && !state.nextPinDate &&
        !(state.usedTextHashes?.length > 0) && !state.segmentDay) {
      return { state: {}, corrupt: true };
    }
    return { state, corrupt: false };
  } catch {
    return { state: {}, corrupt: true };
  }
}

async function saveActivityState(stateFile, state) {
  await mkdir(path.dirname(stateFile), { recursive: true });
  const tmpFile = `${stateFile}.tmp`;
  await writeFile(tmpFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await rename(tmpFile, stateFile);
}

// ---- 文案渲染与去重 ----

function renderCommentText(template, title) {
  const cleanTitle = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  return template.replaceAll("{title}", cleanTitle || "这篇文章").slice(0, 500);
}

export function textHash(text) {
  return createHash("sha256").update(String(text).replace(/\s+/g, " ").trim()).digest("hex");
}

export function pruneUsedTextHashes(entries, today) {
  const cutoff = addDays(today, -USED_TEXT_HASH_RETENTION_DAYS);
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry?.date >= cutoff)
    .slice(-USED_TEXT_HASH_LIMIT);
}

const TOPIC_KEYWORDS = [
  ["ai", ["人工智能", "大模型", "机器学习", "深度学习", "神经网络", "提示词", "智能体", "向量检索", "rag", "llm", "gpt", "claude", "agent", "embedding", "prompt", "aigc", "模型训练", "模型推理"]],
  ["frontend", ["前端", "浏览器", "组件", "样式", "小程序", "react", "vue", "angular", "svelte", "next.js", "nuxt", "vite", "webpack", "css", "html", "javascript", "typescript", "dom", "webassembly", "flutter", "移动端开发"]],
  ["backend", ["后端", "服务端", "数据库", "微服务", "消息队列", "分布式", "高并发", "缓存", "索引", "事务", "spring", "mysql", "postgresql", "redis", "kafka", "mongodb", "elasticsearch", "golang", "java", "php", "node.js", "接口设计", "api 设计"]],
  ["engineering", ["工程化", "持续集成", "持续部署", "运维", "监控", "可观测", "代码评审", "重构", "性能优化", "架构设计", "ci/cd", "kubernetes", "k8s", "docker", "devops", "测试", "部署", "上线", "回滚", "告警"]],
  ["tools", ["工具", "插件", "效率", "命令行", "编辑器", "调试", "快捷键", "vscode", "git", "cli", "devtools", "开源项目", "工作流"]]
];

export function classifyArticleTopic(article = {}) {
  const title = typeof article === "string" ? article : article.title;
  const tags = typeof article === "string" ? [] : (article.tags ?? []);
  const haystack = [title, ...tags].join(" ").toLowerCase();
  for (const [topic, keywords] of TOPIC_KEYWORDS) {
    if (keywords.some((keyword) => haystack.includes(keyword))) return topic;
  }
  return "general";
}

function shuffled(items, random) {
  const copy = [...new Set(items)];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function pickRandom(items, random) {
  return items[Math.min(items.length - 1, Math.floor(random() * items.length))];
}

// 生成一条未用过的评论：内置池按主题三段拼接；自定义池逐条渲染挑选。
// 候选全部用过时才回退首个候选，避免小自定义池把评论功能堵死。
export function buildCommentText(article, config, random = Math.random, usedHashes = new Set()) {
  let fallback = "";
  if (config.commentTextsCustom) {
    for (const template of shuffled(config.commentTexts, random)) {
      const text = renderCommentText(template, article?.title);
      fallback ||= text;
      if (!usedHashes.has(textHash(text))) return text;
    }
    return fallback;
  }
  const pool = BUILTIN_COMMENT_TEMPLATES[classifyArticleTopic(article)];
  for (let attempt = 0; attempt < 160; attempt += 1) {
    const text = (
      pickRandom(pool.openings, random) +
      renderCommentText(pickRandom(pool.views, random), article?.title) +
      pickRandom(pool.questions, random)
    ).slice(0, 500);
    fallback ||= text;
    if (!usedHashes.has(textHash(text))) return text;
  }
  return fallback;
}

function pickPinText(texts, random, lastPinTextIndex, usedHashes = new Set()) {
  const indexes = shuffled(texts.map((_, index) => index), random);
  const preferred = indexes.filter((index) =>
    index !== lastPinTextIndex && !usedHashes.has(textHash(texts[index]))
  );
  const index = preferred[0] ?? indexes.find((i) => i !== lastPinTextIndex) ?? indexes[0] ?? 0;
  return { text: texts[index], index };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runActivityWithDriver(driver, config, {
  random = Math.random,
  sleep = defaultSleep,
  log = console.log,
  now = new Date(),
  stateFile = config.stateFile || DEFAULT_ACTIVITY_STATE_FILE,
  segment = "full"
} = {}) {
  if (!["full", "midday", "evening"].includes(segment)) {
    throw new Error(`未知高活分段：${segment}`);
  }
  if (!config.enabled) {
    return { status: "disabled", message: "未启用高活日常", counts: null, planned: null };
  }

  const today = beijingDateString(now);
  // 发沸点开启时先读间隔状态；状态损坏则本日跳过发布（不冒重复发布风险），
  // 其余行为照常，失败只体现在高活分区。
  let pinState = {};
  let pinStateCorrupt = false;
  if (config.pinPublishEnabled || config.commentEnabled || segment !== "full") {
    ({ state: pinState, corrupt: pinStateCorrupt } = await loadActivityState(stateFile));
  }
  const usedTextHashes = pruneUsedTextHashes(pinState.usedTextHashes, today);
  const usedHashSet = new Set(usedTextHashes.map((entry) => entry.hash));
  let activityStateDirty = usedTextHashes.length !== (pinState.usedTextHashes?.length ?? 0);
  const pinDue = config.pinPublishEnabled && !pinStateCorrupt &&
    isPinDue(pinState, today, config.pinIntervalDays);
  const dailyPlanned = planActivity(config, random, { pinDue });
  const nextPinDate = isDateString(pinState.nextPinDate) ? pinState.nextPinDate : null;
  // 三段式：同日首个分段生成全天计划并拆分落盘，后续分段复用同一计划，
  // 两段之和等于全天总量；已完成分段直接跳过，防重复点赞/评论。
  let segmentDay = null;
  let planned = dailyPlanned;
  if (segment !== "full") {
    if (pinStateCorrupt) {
      return {
        status: "failed",
        message: "高活状态文件损坏，分段执行已跳过，避免重复互动",
        counts: { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 },
        planned: { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 },
        segment, nextPinDate
      };
    }
    segmentDay = pinState.segmentDay?.date === today ? pinState.segmentDay : null;
    if (!segmentDay) {
      const split = splitActivityPlan(dailyPlanned);
      segmentDay = {
        date: today, planned: dailyPlanned,
        midday: split.midday, evening: split.evening,
        completed: [], readArticleIds: []
      };
    }
    planned = segmentDay[segment];
    if (segmentDay.completed.includes(segment)) {
      return {
        status: "skipped",
        message: `今日${segment === "midday" ? "午间" : "晚间"}分段已完成，跳过避免重复互动`,
        counts: { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 },
        planned, segment, dailyPlanned: segmentDay.planned, nextPinDate
      };
    }
  }

  if (config.dryRun) {
    return {
      status: "dry_run",
      message:
        `演练模式${segment === "full" ? "" : `（${segment === "midday" ? "午间" : "晚间"}分段）`}：计划阅读 ${planned.read} 篇、点赞 ${planned.like} 篇、沸点点赞 ${planned.pinLike} 次、` +
        `评论 ${planned.comment} 条、发布沸点 ${planned.pinPublish} 条` +
        (config.pinPublishEnabled && !pinDue && nextPinDate ? `（沸点下次 ${nextPinDate}）` : "") +
        (pinStateCorrupt ? "（沸点状态文件损坏，将跳过发布）" : "") +
        "，未执行任何账号操作",
      counts: { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 },
      planned,
      segment,
      ...(segmentDay ? { dailyPlanned: segmentDay.planned } : {}),
      nextPinDate
    };
  }

  const counts = { read: 0, like: 0, pinLike: 0, comment: 0, pinPublish: 0 };
  const failures = [];
  if (pinStateCorrupt) failures.push("高活状态文件损坏，已跳过发布沸点");
  const gap = async () => {
    const seconds = randomInt(config.gapSeconds, random);
    if (seconds > 0) await sleep(seconds * 1000);
  };
  const dwellMs = () => randomInt(config.dwellSeconds, random) * 1000;

  let articleIds = [];
  try {
    const alreadyRead = new Set(segmentDay?.readArticleIds ?? []);
    articleIds = shuffled(await driver.listArticleIds(), random)
      .filter((id) => !alreadyRead.has(String(id)))
      .slice(0, planned.read);
  } catch {
    failures.push("文章列表获取失败");
  }

  const readArticles = [];
  for (const id of articleIds) {
    try {
      const result = await driver.readArticle(id, { dwellMs: dwellMs() });
      counts.read += 1;
      readArticles.push({
        id,
        alreadyLiked: Boolean(result?.alreadyLiked),
        title: typeof result?.title === "string" ? result.title : "",
        tags: Array.isArray(result?.tags) ? result.tags.filter((tag) => typeof tag === "string") : []
      });
    } catch {
      failures.push("文章阅读失败");
    }
    await gap();
  }

  for (const article of readArticles) {
    if (counts.like >= planned.like) break;
    if (article.alreadyLiked) continue;
    try {
      await driver.likeArticle(article.id);
      // 接口返回“已赞”同样计入今日量，避免为凑数再多赞。
      counts.like += 1;
    } catch {
      failures.push("文章点赞失败");
    }
    await gap();
  }

  if (planned.comment > 0) {
    if (readArticles.length === 0) {
      failures.push("无可评论文章");
    } else {
      const targets = readArticles.slice(0, planned.comment);
      for (const target of targets) {
        const text = buildCommentText(target, config, random, usedHashSet);
        try {
          await driver.commentArticle(target.id, text);
          counts.comment += 1;
          const hash = textHash(text);
          usedHashSet.add(hash);
          usedTextHashes.push({ hash, kind: "comment", date: today });
          activityStateDirty = true;
        } catch {
          failures.push("评论失败");
        }
        await gap();
      }
    }
  }

  if (planned.pinLike > 0) {
    try {
      const pinIds = shuffled(await driver.listPinIds({ dwellMs: dwellMs() }), random);
      for (const id of pinIds) {
        if (counts.pinLike >= planned.pinLike) break;
        try {
          await driver.likePin(id);
          counts.pinLike += 1;
        } catch {
          failures.push("沸点点赞失败");
        }
        await gap();
      }
    } catch {
      failures.push("沸点列表获取失败");
    }
  }

  let savedNextPinDate = nextPinDate;
  let savedLastPinDate = pinState.lastPinDate;
  let savedLastPinTextIndex = pinState.lastPinTextIndex;
  if (planned.pinPublish > 0) {
    const { text, index } = pickPinText(config.pinTexts, random, pinState.lastPinTextIndex, usedHashSet);
    try {
      await driver.publishPin(text);
      counts.pinPublish += 1;
      const intervalDays = randomInt(config.pinIntervalDays, random);
      savedLastPinDate = today;
      savedNextPinDate = addDays(today, intervalDays);
      savedLastPinTextIndex = index;
      const hash = textHash(text);
      usedHashSet.add(hash);
      usedTextHashes.push({ hash, kind: "pin", date: today });
      activityStateDirty = true;
    } catch {
      failures.push("发布沸点失败");
    }
  }

  if (segmentDay) {
    // 无论本段成败都标记完成：已执行的点赞/评论不可重跑，失败不靠重复补量。
    segmentDay.completed = [...new Set([...segmentDay.completed, segment])];
    segmentDay.readArticleIds = [...new Set([
      ...segmentDay.readArticleIds,
      ...readArticles.map((a) => String(a.id))
    ])].slice(0, CAPS.read);
    activityStateDirty = true;
  }
  if (activityStateDirty && !pinStateCorrupt) {
    const stateToSave = {
      usedTextHashes: pruneUsedTextHashes(usedTextHashes, today)
    };
    if (segmentDay) stateToSave.segmentDay = segmentDay;
    else if (pinState.segmentDay) stateToSave.segmentDay = pinState.segmentDay;
    if (savedLastPinDate) stateToSave.lastPinDate = savedLastPinDate;
    if (savedNextPinDate) stateToSave.nextPinDate = savedNextPinDate;
    if (Number.isInteger(savedLastPinTextIndex)) {
      stateToSave.lastPinTextIndex = savedLastPinTextIndex;
    }
    try {
      await saveActivityState(stateFile, stateToSave);
    } catch {
      failures.push("高活状态保存失败");
    }
  }

  const done = counts.read + counts.like + counts.pinLike + counts.comment + counts.pinPublish;
  const status = failures.length === 0 ? "success" : done > 0 ? "partial" : "failed";
  const message =
    (segment === "full" ? "" : `${segment === "midday" ? "午间" : "晚间"}分段：`) +
    `阅读 ${counts.read}/${planned.read} 篇，点赞 ${counts.like}/${planned.like} 篇，` +
    `沸点点赞 ${counts.pinLike}/${planned.pinLike} 次，` +
    `评论 ${counts.comment}/${planned.comment} 条，` +
    `发布沸点 ${counts.pinPublish}/${planned.pinPublish} 条` +
    (config.pinPublishEnabled && planned.pinPublish === 0 && savedNextPinDate
      ? `（下次 ${savedNextPinDate}）`
      : "") +
    (failures.length > 0 ? `；${[...new Set(failures)].join("、")}` : "");
  log(`高活日常：${message}`);
  return {
    status, message, counts, planned, segment,
    ...(segmentDay ? { dailyPlanned: segmentDay.planned } : {}),
    nextPinDate: savedNextPinDate
  };
}

// 浏览器驱动：复用每日任务已登录的 Playwright context。
// 阅读走真实页面打开 + 停留滚动；点赞/评论/发沸点走网页内 fetch
// （与兑换模块同一模式，复用页面生成的设备标识，不读取 Cookie）。
export function createActivityDriver(context, { ensurePageHealthy } = {}) {
  let pagePromise = null;
  const query = { aid: "2608", spider: "0" };

  async function getPage() {
    if (!pagePromise) {
      pagePromise = (async () => {
        const page = await context.newPage();
        page.on("request", (request) => {
          try {
            const url = new URL(request.url());
            if (url.origin !== "https://api.juejin.cn") return;
            const uuid = url.searchParams.get("uuid");
            if (uuid) query.uuid = uuid;
          } catch {}
        });
        return page;
      })();
    }
    return pagePromise;
  }

  async function callApi(pathname, body) {
    const page = await getPage();
    const result = await page.evaluate(
      async ({ pathname, body, query }) => {
        const url = new URL(pathname, "https://api.juejin.cn");
        for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch(url.href, {
            method: "POST",
            credentials: "include",
            signal: controller.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body ?? {})
          });
          if (!response.ok) throw new Error();
          const payload = await response.json();
          if (!payload || typeof payload.err_no !== "number") throw new Error();
          return { errNo: payload.err_no, errMsg: String(payload.err_msg ?? "") };
        } catch {
          // 不让请求 URL、响应正文或 Cookie 进入日志。
          throw new Error("掘金接口请求未能完成或响应无效");
        } finally {
          clearTimeout(timer);
        }
      },
      { pathname, body, query }
    );
    return result;
  }

  async function digg(itemId, itemType) {
    const result = await callApi("/interact_api/v1/digg/save", {
      item_id: itemId,
      item_type: itemType
    });
    if (result.errNo === 0) return { status: "liked" };
    if (/已.*(赞|点赞)|重复/.test(result.errMsg)) return { status: "already" };
    throw new Error("点赞未能完成");
  }

  async function dwellAndScroll(page, dwellMs) {
    const steps = 4;
    const stepMs = Math.max(500, Math.floor(dwellMs / steps));
    for (let i = 0; i < steps; i += 1) {
      await page.mouse.wheel(0, 500 + Math.floor(Math.random() * 500)).catch(() => {});
      await page.waitForTimeout(stepMs);
    }
  }

  // 滚动加载并累积 ID：信息流是无限滚动/虚拟列表，只抓首屏凑不够每日量。
  async function collectIds(url, pattern, scrollTimes) {
    const page = await getPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
    await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
    if (ensurePageHealthy) await ensurePageHealthy(page);
    const ids = new Set();
    const collect = async () => {
      const found = await page.evaluate((source) => {
        const regex = new RegExp(source);
        const collected = [];
        for (const anchor of document.querySelectorAll("a[href]")) {
          const match = anchor.getAttribute("href")?.match(regex);
          if (match) collected.push(match[1]);
        }
        return collected;
      }, pattern);
      for (const id of found) ids.add(id);
    };
    await collect();
    for (let i = 0; i < scrollTimes; i += 1) {
      await page.mouse.wheel(0, 1400).catch(() => {});
      await page.waitForTimeout(900);
      await collect();
    }
    return [...ids];
  }

  return {
    async listArticleIds() {
      return collectIds("https://juejin.cn/", "/post/(\\d+)", ARTICLE_SCROLL_TIMES);
    },
    async readArticle(id, { dwellMs }) {
      const page = await getPage();
      await page.goto(`https://juejin.cn/post/${id}`, {
        waitUntil: "domcontentloaded",
        timeout: 45000
      });
      await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
      if (ensurePageHealthy) await ensurePageHealthy(page);
      await dwellAndScroll(page, dwellMs);
      const { bodyText, title, tags } = await page.evaluate(() => {
        const heading = document.querySelector("h1")?.innerText || "";
        const fallback = (document.title || "").replace(/\s*[-|]\s*掘金.*$/, "");
        const tagTexts = new Set();
        for (const anchor of document.querySelectorAll('a[href*="/tag/"]')) {
          const text = (anchor.innerText || "").replace(/\s+/g, " ").trim();
          if (text && text.length <= 40) tagTexts.add(text);
        }
        const keywords = document.querySelector('meta[name="keywords"]')?.content || "";
        for (const keyword of keywords.split(/[,，]/)) {
          const text = keyword.trim();
          if (text && text.length <= 40) tagTexts.add(text);
        }
        return {
          bodyText: document.body?.innerText || "",
          title: (heading || fallback).replace(/\s+/g, " ").trim().slice(0, 80),
          tags: [...tagTexts].slice(0, 12)
        };
      });
      return { alreadyLiked: bodyText.includes("已赞"), title, tags };
    },
    likeArticle: (id) => digg(id, 2),
    async listPinIds({ dwellMs }) {
      const ids = await collectIds("https://juejin.cn/pins", "/pin/(\\d+)", PIN_SCROLL_TIMES);
      const page = await getPage();
      await dwellAndScroll(page, Math.min(dwellMs, 20000));
      return ids;
    },
    likePin: (id) => digg(id, 4),
    async commentArticle(id, text) {
      const result = await callApi("/interact_api/v1/comment/publish", {
        item_id: id,
        item_type: 2,
        comment_content: text,
        comment_pics: [],
        client_type: 2608
      });
      if (result.errNo !== 0) throw new Error("评论未能完成");
      return { status: "commented" };
    },
    async publishPin(text) {
      const result = await callApi("/content_api/v1/short_msg/publish", {
        content: text,
        pic_list: [],
        url: "",
        url_title: "",
        theme_ids: [],
        sync_to_org: false
      });
      if (result.errNo !== 0) throw new Error("发布沸点未能完成");
      return { status: "published" };
    },
    async close() {
      if (!pagePromise) return;
      const page = await pagePromise.catch(() => null);
      await page?.close().catch(() => {});
      pagePromise = null;
    }
  };
}

export async function runActivity(context, {
  env = process.env,
  ensurePageHealthy,
  random,
  sleep,
  log,
  now,
  stateFile,
  segment = "full"
} = {}) {
  const config = parseActivityConfig(env);
  if (!config.enabled || config.dryRun) {
    return runActivityWithDriver(null, config, { random, sleep, log, now, stateFile, segment });
  }
  const driver = createActivityDriver(context, { ensurePageHealthy });
  try {
    return await runActivityWithDriver(driver, config, { random, sleep, log, now, stateFile, segment });
  } finally {
    await driver.close();
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STATUS_ICONS = {
  success: "✅",
  partial: "⚠️",
  failed: "❌",
  disabled: "⏭️",
  dry_run: "🧪",
  skipped: "⏭️"
};

export function formatActivityLines(result) {
  if (!result || typeof result !== "object") return ["❌ 高活日常结果无效"];
  const icon = STATUS_ICONS[result.status] ?? "⚪";
  const message = typeof result.message === "string" ? result.message : "高活日常未执行";
  return [`${icon} ${escapeHtml(message)}`];
}
