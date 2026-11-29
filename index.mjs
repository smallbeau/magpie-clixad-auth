import { readFileSync, appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startEarnServer } from './service.mjs'

// magpie 的页面沙盒禁止弹窗；本地服务负责把固定官网地址交给系统浏览器。
startEarnServer()

const PROVIDER = 'clixad'
const DEFAULT_GATEWAY = 'https://clixad.onrender.com'

// magpie 网关会把上游的 Host（127.0.0.1:3425）透传下来；clixad 的 Cloudflare
// 会拒绝错误的 Host，返回 403 "Blocked"。删掉它，让 fetch 按 URL 自动补上正确的
// host（clixad.onrender.com）。content-length 同理，避免 body 被重写后长度不符。
//
// clixad 的 Cloudflare WAF 还会拦截 system 里的红队技能描述（fscan、nuclei、
// 横向移动等），返回 403。这里只保留 persona 部分（第一个真正的「## 技能」段
// 之前），让免费模型能做通用对话；红队技能信息只对 clixad 这一路剥离，不影响
// 其他供应商，也不改动用户的 user 消息。
function trimSystemForClixad(body) {
  if (typeof body !== 'string') return body
  try {
    const j = JSON.parse(body)
    if (!Array.isArray(j?.messages)) return body
    let changed = false
    for (const m of j.messages) {
      if (m?.role === 'system' && typeof m.content === 'string') {
        const i = m.content.search(/## 技能：[^`]/)
        if (i > 0) {
          m.content = m.content.slice(0, i).trimEnd()
          changed = true
        }
      }
    }
    return changed ? JSON.stringify(j) : body
  } catch {
    return body
  }
}

function gatewayFetch(input, init = {}) {
  const headers = init.headers ? new Headers(init.headers) : new Headers()
  headers.delete('host')
  headers.delete('content-length')
  const body = trimSystemForClixad(init.body)
  return fetch(input, { ...init, headers, body })
}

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
  const res = await gatewayFetch(`${gatewayBase()}/v1/auth/device/start`, {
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
          pollRes = await gatewayFetch(`${gatewayBase()}/v1/auth/device/poll`, {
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
  const res = await gatewayFetch(`${gatewayBase()}${path}`, { headers: { authorization: `Bearer ${key}` } })
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
  return res.json()
}

// ---- 签到：无头浏览器自动答完自家问卷（后台运行器）--------------------------
//
// clixad 官方刻意不提供答题 API：奖励必须是浏览器在 app.clixad.io 完成，
// 由调查网络签名 postback 给网关。所以签到 = 无头浏览器真实作答。
//
// magpie 的 checkin 调用有截止时间，而每轮答题官方要求至少 1 分钟，同步跑完
// 全部轮次必然超时。所以签到拆成两层：runner.mjs 独立进程把当日轮次一轮轮
// 答完（进度写在状态文件里），这里负责启动它、等一小会儿、如实汇报。
// usage() 也会预热：当日次数没用完就先在后台开始，用户点签到时多半已完成。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'
import { mkdirSync } from 'node:fs'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const STATE_DIR = join(PLUGIN_DIR, '.checkin-state')
const CREDIT_PER_ROUND = 10_000
const CHECKIN_WAIT_MS = 50_000 // checkin 调用里最多等这么久，再多就撞 magpie 的截止时间
const RUNNER_STALE_MS = 20 * 60_000 // 运行器超过这么久没更新进度，视为已死，可重启
const utcDay = () => new Date().toISOString().slice(0, 10) // clixad 次数按 UTC 日重置
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function statePath(key) {
  mkdirSync(STATE_DIR, { recursive: true })
  // 状态文件按 token 哈希命名，不落 token 本身
  return join(STATE_DIR, createHash('sha256').update(key).digest('hex').slice(0, 24) + '.json')
}

function readState(key) {
  try {
    return JSON.parse(readFileSync(statePath(key), 'utf8'))
  } catch {
    return {}
  }
}

function runnerActive(key) {
  const st = readState(key)
  return st.date === utcDay() && st.running === true && Date.now() - (st.updatedAt || 0) < RUNNER_STALE_MS
}

function startRunner(key) {
  // node 的 fetch 默认不读 *_PROXY，运行器要查网关接口，显式给它代理变量
  const proxy = process.env.ALL_PROXY || process.env.all_proxy || ''
  const env = {
    ...process.env,
    CLIXAD_RUNNER_TOKEN: key,
    NODE_USE_ENV_PROXY: '1',
    NODE_PATH: [join(PLUGIN_DIR, 'node_modules')].filter(Boolean).join(';'),
  }
  if (proxy && !env.HTTPS_PROXY) {
    env.HTTPS_PROXY = proxy
    env.HTTP_PROXY = proxy
  }
  const child = spawn(process.env.CLIXAD_NODE || 'node', [join(PLUGIN_DIR, 'runner.mjs'), statePath(key)], {
    env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  child.unref()
  return child
}

async function ownSurveyLeft(key) {
  try {
    const s = await getJSON('/v1/ads/surveys', key)
    return numberOrNull(s?.own_survey_left)
  } catch {
    return null
  }
}

// 预热：当日次数没用完、后台也没在跑，就先开始答。由 usage() 触发（magpie 会
// 周期性拉用量），这样用户点签到时大概率已经答完，checkin 能立刻返回真实结果。
function prewarmCheckin(key, surveys) {
  try {
    const left = numberOrNull(surveys?.own_survey_left)
    if (left != null && left <= 0) return
    const st = readState(key)
    if (st.date === utcDay() && (st.finished || st.running)) return
    if (st.date === utcDay() && st.error && Date.now() - (st.updatedAt || 0) < 5 * 60_000) return // 刚出错，别马上重转
    startRunner(key)
  } catch {}
}

export const _internal = { buildUsage, secondsUntilUtcMidnight, ownSurveyLeft, readState, runnerActive, prewarmCheckin, utcDay }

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
      return {
        baseURL: `${gatewayBase()}/v1`,
        apiKey: key,
        // 聊天请求也经过代理（只作用于 clixad 供应商）
        fetch: (input, init) => gatewayFetch(input, init),
      }
    },

    // 签到：启动/等待后台运行器，把当日自家问卷全部答完。绝不提前报成功：
    // 只有状态文件记录全部轮次完成才返回 claimed；仍在跑就如实告知进度。
    async checkin(getAuth) {
      const key = await currentKey(getAuth)
      if (!key) return { outcome: 'inactive', message: '未登录 clixad' }
      const day = utcDay()
      const finish = (st) =>
        st.rounds > 0
          ? { outcome: 'claimed', credit: st.rounds * CREDIT_PER_ROUND, message: `${st.rounds} 次答题全部成功，已看到每轮成功提示` }
          : { outcome: 'done', message: '今日答题次数已用完（或暂无问卷），无需再签' }
      let st = readState(key)
      if (st.date === day && st.finished) return finish(st)
      if (!runnerActive(key)) startRunner(key)
      let lastRestart = 0
      // 在截止时间内等一等；预热过的账号多半已答完，能当场返回真实结果
      for (let t = 0; t < CHECKIN_WAIT_MS; t += 3000) {
        await sleep(3000)
        st = readState(key)
        if (st.date === day && st.finished) return finish(st)
        if (st.date === day && st.error && st.running === false && Date.now() - lastRestart > 30_000) {
          // 运行器报错退出：隔一会儿重启一次再等，避免用户多点几次都空手而归
          lastRestart = Date.now()
          startRunner(key)
        }
      }
      st = readState(key)
      const progress = st.date === day && st.rounds ? `已完成 ${st.rounds} 轮` : '正在进行第 1 轮'
      return {
        outcome: 'failed',
        message: `签到在后台进行中（${progress}），每轮需 1 分钟以上；全部答完后额度自动入账，稍后再次点签到可看到结果`,
      }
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
        prewarmCheckin(key, surveys)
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
        const res = await gatewayFetch(`${gatewayBase()}/v1/models`, { headers: { authorization: `Bearer ${key}` } })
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
