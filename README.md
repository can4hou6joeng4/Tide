<h1 align="center">Tide</h1>

<p align="center"><em>如潮汐般守时 —— 掘金每日签到 · 免费抽奖 · 福利兑换 · Telegram 播报</em></p>

<p align="center">
  <a href="https://github.com/can4hou6joeng4/Tide/actions/workflows/juejin-checkin.yml"><img src="https://img.shields.io/github/actions/workflow/status/can4hou6joeng4/Tide/juejin-checkin.yml?style=flat-square&label=daily%20run" alt="daily run"></a>
  <img src="https://img.shields.io/github/stars/can4hou6joeng4/Tide?style=flat-square" alt="stars">
  <img src="https://img.shields.io/github/license/can4hou6joeng4/Tide?style=flat-square" alt="license">
  <img src="https://img.shields.io/github/commit-activity/m/can4hou6joeng4/Tide?style=flat-square" alt="commit activity">
  <img src="https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&logo=node.js&logoColor=white" alt="node">
  <img src="https://img.shields.io/badge/playwright-chromium-45ba4b?style=flat-square" alt="playwright">
</p>

## 为什么叫 Tide

Tide 采用三段式节奏：凌晨约 00:10 外部触发 `checkin` 段（签到、免费抽奖、补签、福利兑换），午间与晚间外部触发 `midday`/`evening` 高活分段（全天总量计划落状态文件，两段之和不变，含 0–20 分钟随机偏移），结果播报到 Telegram（高活分段正常完成不播报，异常才通知）。GitHub schedule 09:14 仅作 `checkin` 兜底。GitHub Actions 定时任务可能延迟，不适合需要精确卡点的抢兑。

相关项目：[Buoy](https://github.com/can4hou6joeng4/Buoy) —— AnyRouter 多账号自动签到。

## 功能特性

- ⚓ **每日签到** — 自动完成掘金每日签到,已签过会识别并跳过
- 🎰 **免费抽奖** — 仅在当天有免费次数时抽,不消耗矿石;抽奖失败不影响签到结果
- 🔥 **高活日常（可选，总开关默认关闭）** — 开启后每日阅读 8–12 篇、点赞/评论/沸点互动按拟人节奏执行，量有硬上限；失败不影响签到与兑换
- 🩹 **补签（默认开启）** — 检测近 30 天漏签，补签卡不足时先以矿石兑换（常规 500/张，上限可配）再逐日补签；失败不影响签到与兑换
- 🎁 **福利兑换** — 检查指定奖品库存、资格、价格与地址后再兑换；成功一次后停止，结果未知时当天不再重试
- 📣 **Telegram 播报** — 签到、抽奖与兑换结果分区显示；支持群组话题、HTML 转义与运行详情链接
- 🛟 **失败兜底** — 主流程失败时仍会发出兜底通知,并把页面截图/HTML 上传到 Actions artifacts 供排查
- 🔁 **永不搁浅** — 每次运行自动重置 GitHub「60 天不活跃即停用定时任务」的计时器,无需人工保活

## 工作原理

```text
cron 09:14 (UTC+8) ─▶ GitHub Actions ─▶ Playwright 无头 Chromium(带反自动化检测缓解)
                                           ├─ 签到页:读取今日状态 → 点击签到 → 校验接口响应
                                           ├─ 抽奖页:有免费次数才抽
                                           └─ 福利页:库存/资格/余额/地址检查 → 最多兑换一次
                                                │
                          运行摘要 juejin-run-summary.json
                                                │
                      ├─ 成功 ─▶ Telegram 播报(未配置则跳过)
                      ├─ 失败 ─▶ notify:fallback 兜底通知 + debug 快照 artifact
                      └─ 收尾 ─▶ keepalive 重置 60 天停用计时器
```

当前实现基于浏览器自动化而不是直接调用掘金接口:掘金接口会校验运行时生成的风控参数,直接在 Node 里发请求容易拿到空响应或被拦截;浏览器态实测可正常完成签到和抽奖。

## 快速开始(GitHub Actions 部署)

1. Fork 本仓库。
2. 进入 `Settings -> Secrets and variables -> Actions`。
3. 新建仓库 Secret:`JUEJIN_COOKIE`,粘贴浏览器登录掘金后的完整 Cookie(也接受只填裸 `sessionid` 值,脚本会自动补齐前缀)。
4. 如需 Telegram 通知,再新增两个 Secret:`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`。
5. 群组话题场景可在 `Variables` 里新增 `TELEGRAM_MESSAGE_THREAD_ID`;需要自定义浏览器标识时再新增 `JUEJIN_USER_AGENT`。
6. 进入 `Actions -> Juejin Daily Automation`，先选择 `redeem-check` 验证兑换检查与通知；此模式不签到、不抽奖、不提交兑换。选择 `daily` 则全量执行全部任务（手动补跑用）。三段式分别选择 `checkin`/`midday`/`evening`；定时任务使用 `checkin` 兜底。默认的 `redeem-check` 不签到。同一天（北京时间）同模式已有成功 run 时后续同模式 run 会被去重守卫跳过；`daily` 与高活分段互斥，任一分段已成功则 `daily` 不再全量叠加，缺段补跑请显式选择缺失模式。
7. 需要启用实际兑换时，在 Actions **Variables** 中配置 `JUEJIN_REDEEM_ENABLED=true`，并确认当前收货地址，详见下文。

## 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `JUEJIN_COOKIE` | ✅ | 掘金登录态的完整 Cookie;只填裸 `sessionid` 值时脚本会自动补上 `sessionid=` 前缀 |
| `TELEGRAM_BOT_TOKEN` | 可选 | 启用通知时与 `TELEGRAM_CHAT_ID` 成对提供 |
| `TELEGRAM_CHAT_ID` | 可选 | 同上 |
| `TELEGRAM_MESSAGE_THREAD_ID` | 可选 | 仅发到 Telegram 群组话题时需要 |
| `JUEJIN_USER_AGENT` | 可选 | 覆盖默认浏览器标识 |
| `JUEJIN_HEADLESS` | 可选 | 本地默认 `false`(有头便于观察);GitHub Actions 上以 `true` 无头运行 |

不需要 Telegram 通知时,所有 `TELEGRAM_*` 变量都可以不传,脚本会跳过通知环节,不影响签到和抽奖主流程。

## 福利兑换

默认目标是「富光吨杯桶-随机颜色」，矿石价格上限为 400000。兑换是扣矿石的操作，默认关闭，需设置 `JUEJIN_REDEEM_ENABLED=true` 才会在每日任务中执行。已兑换过该奖品时，后续运行跳过。

| 配置 | 存放位置 | 默认与用途 |
|---|---|---|
| `JUEJIN_REDEEM_ENABLED` | Actions Variable | 默认关闭，填 `true` 开启 |
| `JUEJIN_REDEEM_TARGET` | Actions Variable | 默认「富光吨杯桶-随机颜色」，精确匹配名称 |
| `JUEJIN_REDEEM_MAX_POINTS` | Actions Variable | 默认 `400000`，超过上限不兑换 |
| `JUEJIN_REDEEM_ADDRESS` | Actions Secret | 可选，当前确认的收货地址 JSON |
| `JUEJIN_REDEEM_DRY_RUN` | 本地环境变量 | `true` 只检查，不提交兑换 |

收货地址格式为 `{"receive_name":"姓名","receive_phone":"电话","receive_address":"详细地址"}`。也可以在掘金福利页保存当前地址，脚本会读取站内保存的数据。**不会从历史订单自动复用旧地址**。地址缺失时通知补充，不扣矿石；地址和电话不会进入兑换日志、通知、状态文件或调试快照。

真实兑换仅允许在默认分支执行；非默认分支手动选择 `daily` 也会强制降为只检查。检查任务与每日任务使用独立的并发组，检查任务不保存缓存，避免覆盖每日任务的尝试状态。命令行只接受明确支持的参数，未知参数会直接退出。

先执行 `npm run redeem:check`，或在 Actions 手动选择同名模式，验证 Cookie、站点访问与 Telegram。此模式强制只检查。资格未解锁（接口错误码 `7013`）、当天售罄、余额不足都属于明确跳过；网络中断、无效响应或风控会停止操作并通知。GitHub runner 是否能被掘金接受，需要实际运行确认；不会自动处理验证码或绕过拦截。

兑换前先记录北京时间当天的尝试，持久化失败则不发兑换请求。成功后记录完成标记；即使本地标记丢失，仍会分页检查站内已有奖品记录，避免重复领取。历史记录或福利列表超过 1000 条、分页不完整或状态文件损坏时，会停止兑换并通知，不会跳过剩余检查。同一 runner 的尝试状态保存在 `.juejin-redeem-state/`，Actions 用 cache 跨次运行保存；缓存不包含账号、Cookie 或地址。**Actions cache 可能被清理或保存失败，并非严格的事务存储**；结果未知时应先人工核对站内「我的收获」，不要清缓存强制重跑。

Telegram 中会增加如下分区（示例）：

```text
🎁 福利兑换
富光吨杯桶-随机颜色
⏭️ 尚未获得高活跃用户兑换资格
• 所需矿石：400000
• 今日剩余：0
• 接口状态：7013
```

常用接口均为 `https://api.juejin.cn` 下的正常网页请求：`get_benefit_page` 查库存、`check_benefit_eligibility` 查资格、`get_benefit` 查详情、`publish_benefit_history` 提交兑换。请求通过网页内 `fetch` 发出，使用浏览器登录态，不手写签名。

## 补签

每日签到后自动检测近 30 天漏签日期（掘金只允许补近 30 天）。已有补签卡直接补；不足时先在福利兑换-社区道具兑换补签卡（常规 500 矿石/张，`JUEJIN_RESIGN_MAX_POINTS` 默认上限 1000/张，超价不兑换）再逐日补签。`JUEJIN_RESIGN_ENABLED=false` 可关闭，`npm run resign:check` 只演练不兑换不补签。补签失败只在 Telegram「补签」分区显示，不影响签到、抽奖与兑换。

## 高活日常（可选）

掘金官方公告说明：部分商品的兑换资格综合参考用户在社区的真实参与情况，活跃度综合阅读、点赞、评论、发布沸点、发布文章等行为，具体算法与分值不公开，目的是避免刷量；上月的活跃情况决定本月的兑换资格。因此本模块按拟人节奏执行，并对所有可配置量设置硬上限（等于下表各最大值）——配置写得再大也会被钳制。它只能帮助维持日常参与，**不保证**获得高活跃资格。

默认量（总开关开启后）：

| 行为 | 每日量 | 硬上限 | 说明 |
| --- | --- | --- | --- |
| 阅读文章 | 8–12 篇 | 12 | 真实打开页面、停留 25–60 秒并滚动；首页滚动加载 6 次凑够文章 |
| 文章点赞 | 4–6 篇 | 6 | 只赞当天真正打开读过、且未赞过的文章 |
| 沸点点赞 | 3–5 次 | 5 | 打开沸点页滚动加载 3 次、停留滚动后点赞 |
| 评论 | 1–2 条（默认开启） | 2 | 按标题/标签分前端、后端、AI、工具、工程化、通用六类，每类 9 条原创观点模板与开头、提问三段随机拼接并结合标题 |
| 发布沸点 | 每 2–3 天 1 条（默认开启） | 1/日 | 15 条原创文案轮换，按已用 hash 去重 |

各行为之间有 8–25 秒随机间隔。三段式下高活拆午间/晚间两段：全天总量计划在首个分段生成并落状态文件，阅读/点赞/沸点点赞对半拆分，评论与发沸点归晚间，两段之和恒等于全天总量；已完成分段与已读文章同日去重，重复触发直接跳过。它失败只会在 Telegram 播报的「高活日常」分区显示（分段正常完成不播报），绝不影响签到结果与兑换。工作流超时 60 分钟（含随机偏移等待）。

开启方式：在 Actions **Variables** 中设置 `JUEJIN_ACTIVITY_ENABLED=true`（本地则写入 `.env.local`）。可选变量：`JUEJIN_ACTIVITY_READ_MIN/MAX`、`JUEJIN_ACTIVITY_LIKE_MIN/MAX`、`JUEJIN_ACTIVITY_PIN_LIKE_MIN/MAX`、`JUEJIN_ACTIVITY_COMMENT_MIN/MAX`、`JUEJIN_ACTIVITY_PIN_INTERVAL_MIN/MAX_DAYS`、`JUEJIN_ACTIVITY_DWELL_MIN/MAX_SECONDS`、`JUEJIN_ACTIVITY_GAP_MIN/MAX_SECONDS`，均已在工作流中透传。

评论与发沸点在总开关开启后默认开启：`JUEJIN_ACTIVITY_COMMENT_ENABLED=false` / `JUEJIN_ACTIVITY_PIN_PUBLISH_ENABLED=false` 可分别关闭。文案默认使用内置原创池，不采集或复用其他用户的评论；设置 `JUEJIN_ACTIVITY_COMMENT_TEXTS` / `JUEJIN_ACTIVITY_PIN_TEXTS`（多条以 `|` 分隔）则覆盖内置池，评论文案可用 `{title}` 占位文章标题。

高活状态保存在 `.juejin-activity-state/state.json`，记录沸点上次发布日期 `lastPinDate`、下次可发日期 `nextPinDate`（均为北京时间，发布后按 2–3 天随机间隔推进），以及近 60 天已用评论/沸点文案的 SHA-256 hash（上限 240 条，只存 hash 不存原文），生成新文案时避开已用 hash；GitHub Actions 用 cache（key 含 run_id、restore-keys 前缀匹配，写法同兑换状态）跨次运行保存，间隔未到时不发布并在播报中显示下次日期。状态文件损坏时当天跳过发布沸点、其余行为照常，避免重复发布。

先演练再开启：`npm run activity:check` 只打印今日计划量（含评论/沸点计划），不打开浏览器、不执行任何账号操作。

## Telegram 配置

1. **创建机器人**:在 Telegram 里找 `@BotFather` 创建 bot,拿到 `TELEGRAM_BOT_TOKEN`。
2. **获取 `chat_id`**:给机器人发一条私聊消息(或把它拉进群组后发言),然后在浏览器访问:

```text
https://api.telegram.org/bot<你的BOT_TOKEN>/getUpdates
```

私聊、群组的 `chat_id` 都能在返回结果里找到;如果使用群组话题,同一结果里还能拿到 `message_thread_id`,填入 `TELEGRAM_MESSAGE_THREAD_ID`。

## 调度时间与 keepalive

工作流默认 cron 为 `14 1 * * *`(UTC),即北京时间每天 `09:14` 的 `checkin` 兜底；三段式外部触发（约 00:10 / 午间 / 晚间）由仓库外定时任务手动 dispatch 对应模式。

GitHub 会自动停用超过 60 天没有提交的仓库中的定时任务。Tide 在每次运行结束时(无论成败)调用 workflow enable API 重置这个计时器,因此长期没有新提交也不会停摆。

## 本地运行

第一次运行前安装依赖和浏览器:

```bash
npm install
npx playwright install chromium
```

复制 `.env.example` 为 `.env.local` 并填入 Cookie(脚本会自动读取):

```bash
cp .env.example .env.local
```

最小可用配置只需要一行:

```env
JUEJIN_COOKIE=你的完整Cookie
```

然后执行:

```bash
npm run checkin
```

本地默认以有头模式运行,便于观察流程;在没有桌面环境的 Linux 上可以用 `xvfb-run -a npm run checkin`,或设置 `JUEJIN_HEADLESS=true` 直接无头运行。也可以不用 `.env.local`,直接通过命令行传变量:

```bash
JUEJIN_COOKIE='你的完整Cookie' npm run checkin
```

## 技术栈

- **Node.js 20+** — 脚本运行时,单元测试用原生 `node:test`
- **Playwright** — Chromium 浏览器自动化与接口响应校验
- **GitHub Actions** — 定时调度、PR CI 校验、失败快照 artifacts
- **Telegram Bot API** — 执行结果播报

## 注意事项

- Cookie 失效后 GitHub Action 会执行失败并发出兜底通知,更新 `JUEJIN_COOKIE` Secret 即可恢复。
- 建议直接复制浏览器请求里的完整 Cookie,避免缺字段导致登录态不完整。
- 免费抽奖只有在当天还有免费次数时才会执行,不会消耗矿石做付费抽奖。
- GitHub Actions 上以无头模式运行,并启用了降低风控识别概率的浏览器参数;如果仍被拦截,可从失败运行的 debug artifacts(截图/HTML)排查。
- 运行摘要会写入 `juejin-run-summary.json`(已在 `.gitignore` 中),兜底通知靠它判断是否需要补发。

## 参与开发

代码集中在 `scripts/juejin-checkin.mjs`,单元测试在 `test/`;PR 会触发 CI(YAML 校验 + 语法检查 + 单元测试)。分支命名、提交规范和本地验证流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## License

[MIT](LICENSE)
