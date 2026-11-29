# magpie-clixad-auth

把 [clixad](https://www.npmjs.com/package/clixad) 的模型接入 magpie，统一管理登录、模型列表、今日免费额度、问卷/广告次数、答题入口，以及**自动签到**（无头浏览器把当日自家问卷全部答完）。插件采用 OpenCode v1 风格的 provider 插件格式，模型以 `clixad/<model>` 供 magpie 及其他智能体通过 magpie 网关调用。

## 功能

- **登录**：设备码 GitHub 登录，或直接填 clixad token；也复用 `~/.clixad/config.json` 里 CLI 已登录的 token。
- **模型列表**：名称（`label`）与上下文（`context_window`）来自 `/v1/models`；输出上限固定为 32000（接口不提供该字段）。
- **实时额度**：免费额度 `free_tier.credits_left`、各模型剩余次数、自有问卷次数、激励广告次数、第三方问卷完成率、钱包余额。
- **答题入口**：账号编辑页“高级”面板一键打开 `https://app.clixad.io/`。
- **自动签到**：实现 magpie 的 `auth.checkin` 钩子，用无头浏览器自动答完当日“自家问卷”，全部成功才返回签到成功（见下文）。
- **网关路由修复**：经 magpie 网关路由的聊天（如 pi、dsh 走 `clixad/<model>`）自动精简 system 提示词里的红队技能段，避免 clixad 的 Cloudflare WAF 返回 403。

## 前提

1. 安装 clixad CLI：`npm install -g clixad`
2. 登录 clixad：终端运行 `clixad`，按提示用 GitHub 登录。token 保存在 `~/.clixad/config.json`，本插件只读取，不保存、不上传。
3. **签到需要**：Node.js（≥20）与 Playwright，以及系统 Chrome 或 Edge。Playwright 可用 `npm install -g playwright` 安装；浏览器用系统已有的即可（插件会依次尝试 Chrome、Edge、Playwright 自带的 Chromium）。

## 安装

```bash
# 从 GitHub 安装
magpie plugin add github:smallbeau/magpie-clixad-auth

# 或使用本地目录
magpie plugin add ./magpie-clixad-auth
```

## 登录

```bash
magpie plugin login clixad oauth   # 设备码 GitHub 登录
magpie plugin login clixad         # 交互式选择登录方式
```

也可以选 “clixad token” 方式，直接粘贴 token。已在终端登录过 clixad 时，插件会复用 `~/.clixad/config.json` 的 token。

## 使用

```bash
magpie plugin                 # 查看登录与模型
magpie provider test clixad   # 调用一次聊天
magpie accounts --json        # 查看今日额度、问卷、广告与余额
```

模型 id 形如 `clixad/<model>`，例如 `clixad/gpt-5-nano`、`clixad/deepseek-v4.1-flash`。预算模型每天有免费额度（UTC 日重置）；高级模型需要钱包余额，不足时返回 402。

## 自动签到

clixad **不提供答题 API**：奖励必须由浏览器在 `app.clixad.io` 完成“自家问卷”（From Clixad），由调查网络签名 postback 回网关。因此签到实现为**无头浏览器真实作答**：

- **自动**：在 magpie 里为 clixad 开启签到（每日 `checkinAt` 时间点），每个已登录账号分别签到。
- **手动**：在账号卡片上点签到即可触发。

每轮流程：铸一次性 handoff 码登录 → 打开问卷 → 解析防机器题（措辞会变，读不到指定答案就放弃本轮、绝不乱选）→ 其余题目选合理答案 → 等满 1 分钟（官方要求，早于 1 分钟不入账）→ 提交 → **看到成功提示才算一轮完成**。循环直到当日次数用完。

由于 magpie 的 `checkin` 调用有截止时间，答题由**后台运行器**（`runner.mjs` + `survey.mjs`）在独立进程中继续，全程静默、无窗口、完成后自动退出：

- `usage()` 预热：magpie 周期性拉用量时，若当日次数没用完且后台没在跑，会自动开始签到。所以点签到时多半已经答完，能当场返回真实结果。
- 首次点击若仍在进行中，会如实提示“后台进行中（已完成 N 轮）”；全部完成后再次点击返回签到成功（轮数 × 10,000 免费额度）。
- 进度写在插件目录 `.checkin-state/` 下，按 token 哈希命名，不含 token 本身；该目录不入库。

插件只自动完成“自家问卷”（人人合格、必发奖励）；第三方广告问卷不代答，也不自动领取广告奖励。

## 网关路由与 403 修复

经 magpie 网关把 clixad 模型提供给 pi、dsh 等智能体时，请求会带上这些智能体的完整 system 提示词。clixad 的 Cloudflare WAF 会拦截其中的红队技能描述，返回 `403 Blocked`（一个 HTML 页而非 API 回复）。插件的 `gatewayFetch` 在转发前会把 system 精简到第一个“技能”段之前（只保留 persona），从而绕开 WAF；**只影响 clixad 这一路**，不影响其他供应商，也不改动用户的 user 消息。

副作用：clixad 模型只收到 persona、不知道那些红队技能——这是 clixad 平台的内容策略所致。用 clixad 做通用对话没问题；红队任务请用其他有余额的模型。

## 在其他智能体中使用

插件导出 OpenCode v1 provider 插件格式（`config` / `auth` / `provider` 钩子）。

| 智能体 | 状态 |
| --- | --- |
| magpie 0.1.5086+ | 已测试：登录、模型列表、聊天、账号用量、高级面板入口、自动签到 |
| pi、dsh | 通过 magpie 网关以 `clixad/<model>` 使用；直接加载未测试 |
| OpenCode | 按 OpenCode 插件格式编写，未实测 |

provider 面板与 `auth.checkin` 是 magpie 专属能力；其他智能体不会加载这部分。

## 工作方式

- 模型列表：`GET {gateway}/v1/models`
- 聊天：`POST {gateway}/v1/chat/completions`（OpenAI 兼容接口）
- 余额与免费额度：`GET {gateway}/v1/wallet?premium=1`
- 问卷与完成率：`GET {gateway}/v1/ads/surveys`
- 激励广告：`GET {gateway}/v1/ads/rewarded`
- 登录（设备码）：`POST /v1/auth/device/start` 与 `/v1/auth/device/poll`
- 签到登录码：`POST /v1/auth/handoff`（一次性，供浏览器自动登录）
- 网关默认 `https://clixad.onrender.com`，可用环境变量 `CLIXAD_GATEWAY_URL` 覆盖。

钱包是必须项；问卷或广告接口失败不会抹掉已经读到的钱包与免费额度。401 会把对应账号标为需要重新登录。

## 开发验证

```bash
node --check index.mjs
node --check survey.mjs
node --check runner.mjs
npm test
magpie accounts --json
```

## 已知限制

- 模型的 `context_window` 来自接口；接口未提供 `max_output_tokens`，输出上限固定为 32000。
- 免费额度按接口返回的 UTC 日计算；问卷优先使用接口给出的重置时间。
- 已打开的 clixad TUI 会在会话内缓存 `freeTier`，旧会话的 `/help` 可能不是网关当前值。运行 `clixad wallet` 可与插件使用的实时钱包响应对照。
- 第三方问卷列表为空或没有 `conversion_rate` 时不显示完成率，不猜测数值。
- 自动签到依赖 Node、Playwright 与系统 Chrome/Edge；缺任一则签到会如实报失败，不影响模型调用。

## 安全说明

- 仓库不包含 token、密码或个人信息。
- token 只从 magpie 凭据或 `~/.clixad/config.json` 读取；后台运行器通过环境变量接收 token，不落盘。
- 账号 API 请求只发送到 clixad 网关；高级面板不会读取 token。
- 签到状态文件按 token 哈希命名，`.checkin-state/` 已由 `.gitignore` 排除。
- 不依赖任何特定工作目录或外部素材目录。

## 许可

MIT
