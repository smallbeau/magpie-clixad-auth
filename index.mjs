import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const PROVIDER = 'clixad'
const DEFAULT_GATEWAY = 'https://clixad.onrender.com'

// 网关地址：可用环境变量 CLIXAD_GATEWAY_URL 覆盖（与 clixad CLI 相同）
function gatewayBase() {
  const raw = process.env.CLIXAD_GATEWAY_URL?.trim()
  return (raw || DEFAULT_GATEWAY).replace(/\/+$/, '')
}

// clixad CLI 登录后把 token 写在 ~/.clixad/config.json，这里作为兜底复用
function readClixadToken() {
  try {
    const cfg = JSON.parse(readFileSync(join(homedir(), '.clixad', 'config.json'), 'utf8'))
    return typeof cfg.token === 'string' && cfg.token ? cfg.token : null
  } catch {
    return null
  }
}

async function currentKey(getAuth) {
  const auth = await getAuth()
  if (auth?.type === 'api' && auth.key) return auth.key
  if (auth?.type === 'oauth' && auth.access) return auth.access
  return readClixadToken()
}

// 设备码登录：与 clixad CLI 的 /login 走同一组网关接口
async function deviceLogin(signal) {
  const res = await fetch(`${gatewayBase()}/v1/auth/device/start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal,
  })
  if (!res.ok) throw new Error(`clixad 设备登录启动失败：HTTP ${res.status}`)
  const start = await res.json()
  return {
    url: start.verification_uri,
    instructions: `在浏览器里用 GitHub 账号确认 clixad 登录${start.user_code ? `（验证码：${start.user_code}）` : ''}`,
    method: 'auto',
    async callback(_unused, opts = {}) {
      const deadline = Date.now() + (start.expires_in ?? 600) * 1000
      let interval = Math.max(start.interval ?? 5, 1) * 1000
      while (Date.now() < deadline) {
        if (opts.signal?.aborted) return { type: 'failed', error: '已取消登录' }
        await new Promise((r) => setTimeout(r, interval))
        let pollRes
        try {
          pollRes = await fetch(`${gatewayBase()}/v1/auth/device/poll`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session: start.session }),
            signal: opts.signal,
          })
        } catch {
          continue // 网络抖动：继续轮询
        }
        const data = await pollRes.json().catch(() => ({}))
        if (data.status === 'pending') {
          if (data.interval) interval = data.interval * 1000
          continue
        }
        if (data.status === 'complete') {
          return { type: 'success', key: data.token, metadata: { email: data.email, login: data.login } }
        }
        if (data.status === 'closed') return { type: 'failed', error: data.message ?? 'clixad 暂未开放注册' }
        if (pollRes.status >= 500 || pollRes.status === 429) continue
        return { type: 'failed', error: `clixad 登录失败：${data.error ?? `HTTP ${pollRes.status}`}` }
      }
      return { type: 'failed', error: '登录超时，请重新发起登录' }
    },
  }
}

export const ClixadAuthPlugin = async ({ client }) => ({
  config: async (cfg) => {
    cfg.provider ??= {}
    cfg.provider[PROVIDER] ??= {
      name: 'Clixad',
      npm: '@ai-sdk/openai-compatible',
      api: `${gatewayBase()}/v1`,
      models: {},
    }
  },

  auth: {
    provider: PROVIDER,
    methods: [
      { type: 'oauth', label: '用 GitHub 登录 clixad（设备码）', authorize: (inputs, opts) => deviceLogin(opts?.signal) },
      { type: 'api', label: 'clixad token（或先在终端运行 clixad /login）', placeholder: 'clixad token' },
    ],

    async loader(getAuth) {
      const key = await currentKey(getAuth)
      if (!key) return {}
      return { baseURL: `${gatewayBase()}/v1`, apiKey: key }
    },

    // magpie 自己的钩子：余额。字段结构未经实测，失败时只给出错误信息
    async usage(getAuth) {
      try {
        const key = await currentKey(getAuth)
        if (!key) return { error: '未登录 clixad', windows: [] }
        const res = await fetch(`${gatewayBase()}/v1/wallet`, { headers: { authorization: `Bearer ${key}` } })
        if (res.status === 401) return { error: 'clixad 登录已失效，请重新登录', windows: [], signIn: 'expired' }
        if (!res.ok) return { error: `clixad 返回 ${res.status}`, windows: [] }
        const w = await res.json()
        return { plan: 'Clixad', windows: [], balance: w.balance != null ? String(w.balance) : undefined }
      } catch (err) {
        return { error: `clixad 用量查询失败：${err.message}`, windows: [] }
      }
    },
  },

  provider: {
    id: PROVIDER,
    async models(provider, { auth } = {}) {
      try {
        const key = (auth?.type === 'api' && auth.key) || (auth?.type === 'oauth' && auth.access) || readClixadToken()
        if (!key) return provider.models
        const res = await fetch(`${gatewayBase()}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
        if (!res.ok) return provider.models
        const { data = [] } = await res.json()
        return Object.fromEntries(
          data.map((m) => [
            m.id,
            {
              id: m.id,
              name: m.name ?? m.id,
              tool_call: true,
              limit: { context: m.context_window ?? 200000, output: m.max_output_tokens ?? 32000 },
            },
          ]),
        )
      } catch {
        return provider.models // 网关不通：保留原来的列表
      }
    },
  },
})

export default ClixadAuthPlugin
