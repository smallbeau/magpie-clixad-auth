# magpie-clixad-auth

把 [clixad](https://www.npmjs.com/package/clixad) 的模型接入 magpie，让 magpie 统一管理 clixad 的登录和模型列表。插件是 OpenCode 风格的 provider 插件，也可以在兼容的智能体里使用。

## 前提

1. 安装 clixad CLI：`npm install -g clixad`
2. 登录 clixad：在终端运行 `clixad`，按提示用 GitHub 登录。登录后 token 保存在 `~/.clixad/config.json`，本插件只读取它，不保存、不上传。

## 在 magpie 中安装

```bash
# 从 GitHub 安装
magpie plugin add github:smallbeau/magpie-clixad-auth

# 或者使用本地目录
magpie plugin add ./magpie-clixad-auth
```

然后登录：

```bash
magpie plugin login clixad
```

如果已经在终端登录过 clixad，插件会直接复用 `~/.clixad/config.json` 里的 token，无需再次登录。

验证：

```bash
magpie plugin                 # clixad 显示 signed in
magpie provider test clixad   # 调用一次聊天
```

之后模型显示为 `clixad/<model>`。

## 工作方式

- 模型列表：`GET {gateway}/v1/models`
- 聊天：`POST {gateway}/v1/chat/completions`（OpenAI 兼容接口）
- 余额（magpie 用量钩子）：`GET {gateway}/v1/wallet`
- 登录（设备码）：`POST /v1/auth/device/start` 与 `/v1/auth/device/poll`。插件显示验证码和 GitHub 地址，你在浏览器里输入验证码确认即可，验证码不需要粘贴回终端。
- 网关默认 `https://clixad.onrender.com`，可用环境变量 `CLIXAD_GATEWAY_URL` 覆盖。

## 在其他智能体中使用

插件导出的是 OpenCode v1 provider 插件格式（`config` / `auth` / `provider` 三个钩子）。

| 智能体 | 状态 |
| --- | --- |
| magpie | 已在 Windows 上测试：登录、模型列表、聊天调用均通过 |
| OpenCode | 按 OpenCode 插件格式编写，未实测 |
| pi、dsh | 未测试，欢迎反馈 |

如果你的智能体只需要 token，也可以不走插件：直接读取 `~/.clixad/config.json` 中的 `token`，把网关地址设为 `https://clixad.onrender.com/v1` 即可。

## 已知限制

- 本插件的 oauth 登录方法结构参照 magpie 文档中的 api 示例推断，已通过实际登录验证，但尚未逐项对照 magpie 的 oauth 规范。magpie 升级后如果行为变化，请提 issue。
- `usage()` 读取的 `/v1/wallet` 返回字段未完全确认，余额可能显示为空。
- 模型的上下文上限和最大输出字段（`context_window`、`max_output_tokens`）是推断的，接口没返回时使用默认值 200000 / 32000。

## 安全说明

- 插件不包含任何 token、密码或个人信息。
- token 只从 `~/.clixad/config.json` 读取，或在登录流程中由 magpie 保存。
- 所有请求只发送到 clixad 网关。

## 许可

MIT
