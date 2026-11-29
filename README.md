# magpie-clixad-auth

把 [clixad](https://www.npmjs.com/package/clixad) 的模型接入 magpie，统一管理登录、模型列表、今日免费额度、问卷/广告次数和答题入口。插件采用 OpenCode 风格的 provider 插件格式。

## 前提

1. 安装 clixad CLI：`npm install -g clixad`
2. 登录 clixad：在终端运行 `clixad`，按提示用 GitHub 登录。token 保存在 `~/.clixad/config.json`，本插件只读取它，不保存、不上传。

## 在 magpie 中安装

```bash
# 从 GitHub 安装
magpie plugin add github:smallbeau/magpie-clixad-auth

# 或者使用本地目录
magpie plugin add ./magpie-clixad-auth

# 登录
magpie plugin login clixad oauth
```

已在终端登录过 clixad 时，插件会复用 `~/.clixad/config.json` 的 token。模型显示为 `clixad/<model>`。

```bash
magpie plugin                 # 检查登录与模型
magpie provider test clixad   # 调用一次聊天
magpie accounts --json        # 查看今日额度、问卷、广告与余额
```

## 用量与答题入口

账号行优先显示免费额度与问卷；其余信息放在账号卡片中。每个账号分别读取：

- **今日免费限额**：直接显示 `free_tier.credits_left` 的原始数字，与 clixad `/help` 的 `freeHelpLine` 同源，不额外拼接合计或百分比。
- **今日问卷**：自有问卷的今日剩余次数和每次奖励。
- **今日激励广告**：今日剩余次数；接口报告暂不可用时明确标注。
- **第三方问卷完成率**：仅展示接口实际公布的完成率，并提示到 app.clixad.io 作答。
- **Clixad 余额**：钱包余额，单位 USD。

答题入口位于已保存 Clixad 账号编辑页的 **“高级”区域**（provider panel），没有独立侧边栏或供应商右键入口。点击后由本机插件服务调用系统浏览器打开 **https://app.clixad.io/**。

请使用支持插件供应商 provider 面板的 magpie 新版本；旧的 0.1.4364 账号编辑分支不会挂载这个面板。本机验证版本见下表。

插件不代替用户作答或提交问卷，也不自动领取广告奖励。完成问卷后，回到 magpie 刷新账号/用量即可重新读取免费额度和剩余次数。

本地入口服务只绑定 `127.0.0.1:47831`，只接受固定的 Clixad 官网目标，不接受任意 URL。高级面板入口面向 magpie 桌面端。

## 工作方式

- 模型列表：`GET {gateway}/v1/models`
- 聊天：`POST {gateway}/v1/chat/completions`（OpenAI 兼容接口）
- 余额与免费额度：`GET {gateway}/v1/wallet?premium=1`
- 问卷与完成率：`GET {gateway}/v1/ads/surveys`
- 激励广告：`GET {gateway}/v1/ads/rewarded`
- 登录（设备码）：`POST /v1/auth/device/start` 与 `/v1/auth/device/poll`
- 网关默认 `https://clixad.onrender.com`，可用环境变量 `CLIXAD_GATEWAY_URL` 覆盖。

钱包是必须项；问卷或广告接口失败不会抹掉已经读到的钱包与免费额度。401 会把对应账号标为需要重新登录。

## 在其他智能体中使用

插件导出 OpenCode v1 provider 插件格式（`config` / `auth` / `provider` 钩子）。

| 智能体 | 状态 |
| --- | --- |
| magpie 0.1.5086 | 已在 Windows 测试登录、模型列表、聊天、账号用量与高级面板入口（点击后打开官方答题页） |
| OpenCode | 按 OpenCode 插件格式编写，未实测 |
| pi、dsh | 未测试，欢迎反馈 |

provider 面板是 magpie 专属能力；其他智能体不会加载这部分 UI。

## 开发验证

```bash
node --check index.mjs
npm test
magpie accounts --json
```

## 已知限制

- 模型的 `context_window` 来自接口；接口未提供 `max_output_tokens`，因此输出上限固定为 32000。
- 免费额度按接口返回的 UTC 日计算；问卷优先使用接口给出的重置时间。
- 已打开的 clixad TUI 会在会话内保存 `freeTier`，并用最近一次模型响应的 `freeCreditsLeft` 更新；旧会话的 `/help` 可能不是网关当前值。新开 clixad 后执行 `/help`，或运行 `clixad wallet`，即可与插件使用的实时钱包响应对照。
- 第三方问卷列表为空或没有 `conversion_rate` 时不显示完成率，不猜测数值。

## 安全说明

- 仓库不包含 token、密码或个人信息。
- token 只从 magpie 凭据或 `~/.clixad/config.json` 读取。
- 账号 API 请求只发送到 clixad 网关；高级面板不会读取 token。
- 不依赖任何特定工作目录或外部素材目录。

## 许可

MIT
