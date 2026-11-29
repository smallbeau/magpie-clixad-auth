import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startEarnServer } from './service.mjs'

// magpie 的页面沙盒禁止弹窗；本地服务负责把固定官网地址交给系统浏览器。
startEarnServer()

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

const numberOrNull = (value) => {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

const formatNumber = (value) => Math.round(value).toLocaleString('en-US')

function secondsUntilUtcMidnight(now) {
  const d = new Date(now)
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
  return Math.max(0, Math.ceil((next - now) / 1000))
}

function remainingWindow(name, leftValue, limitValue, resetSecs) {
  const left = numberOrNull(leftValue)
  if (left == null) return null
  const limit = numberOrNull(limitValue)
  const window = {
    name,
    display: `剩余 ${formatNumber(left)} 次`,
    aside: true,
    resetSecs,
    span: 86400,
  }
  if (limit != null && limit > 0) {
    window.amount = Math.max(0, limit - left)
    window.limit = Math.max(limit, left)
    window.unit = '次'
  }
  return window
}

function completionRatesWindow(surveys) {
  const offers = [...(surveys?.short_surveys ?? []), ...(surveys?.long_surveys ?? [])]
    .filter((s) => numberOrNull(s?.conversion_rate) != null)
    .slice(0, 3)
  if (!offers.length) return null
  const rates = offers.map((s) => `${s.provider || '第三方'} ${s.conversion_rate}%`).join(' · ')
  return { name: '第三方问卷完成率', display: `${rates}；可去 app.clixad.io 答题`, aside: true }
}

// 纯函数便于测试：账号行优先显示免费额度与问卷；其余窗口只提供账号信息。
function buildUsage(wallet, surveys, rewarded, now = Date.now()) {
  const windows = []

  // 与 clixad /help 的 freeHelpLine 使用同一个原始字段；旧 TUI 会话可能缓存它。
  const free = wallet?.free_tier
  const creditsLeft = numberOrNull(free?.credits_left)
  if (creditsLeft != null) {
    windows.push({
      name: '今日免费限额',
      display: formatNumber(creditsLeft),
      resetSecs: secondsUntilUtcMidnight(now),
      span: 86400,
    })
  }

  const own = surveys?.own_survey
  const ownResetMs = numberOrNull(surveys?.own_survey_resets_in_ms)
  const ownWindow = remainingWindow(
    own?.title ? `今日问卷 · ${own.title}` : '今日问卷',
    surveys?.own_survey_left,
    surveys?.own_survey_limit,
    ownResetMs != null ? Math.max(0, Math.ceil(ownResetMs / 1000)) : secondsUntilUtcMidnight(now),
  )
  if (ownWindow) {
    if (numberOrNull(own?.credits) != null) ownWindow.display += ` · ${formatNumber(own.credits)} credits/次`
    windows.push(ownWindow)
  }

  const adsWindow = remainingWindow(
    '今日激励广告',
    rewarded?.left_today,
    rewarded?.limit_today ?? rewarded?.daily_limit,
    secondsUntilUtcMidnight(now),
  )
  if (adsWindow) {
    if (rewarded?.available === false) adsWindow.display += ' · 当前暂不可用'
    windows.push(adsWindow)
  }

  const ratesWindow = completionRatesWindow(surveys)
  if (ratesWindow) windows.push(ratesWindow)

  const balance = numberOrNull(wallet?.balance)
  if (balance != null) windows.push({ name: 'Clixad 余额', balance, unit: 'USD' })
  return { plan: 'Clixad', asOf: new Date(now).toISOString(), windows }
}

async function getJSON(path, key) {
  const res = await fetch(`${gatewayBase()}${path}`, { headers: { authorization: `Bearer ${key}` } })
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
  return res.json()
}

export const _internal = { buildUsage, secondsUntilUtcMidnight }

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

    // 每个账号分别查询；钱包是必须项，问卷和广告失败时仍保留额度信息。
    async usage(getAuth) {
      try {
        const key = await currentKey(getAuth)
        if (!key) return { error: '未登录 clixad', windows: [] }
        const [wallet, surveys, rewarded] = await Promise.all([
          getJSON('/v1/wallet?premium=1', key),
          getJSON('/v1/ads/surveys', key).catch(() => null),
          getJSON('/v1/ads/rewarded', key).catch(() => null),
        ])
        return buildUsage(wallet, surveys, rewarded)
      } catch (err) {
        if (err.status === 401) {
          return { error: 'clixad 登录已失效，请重新登录', windows: [], signIn: 'expired' }
        }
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
              name: m.label ?? m.id,
              tool_call: true,
              limit: { context: m.context_window ?? 200000, output: 32000 },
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
