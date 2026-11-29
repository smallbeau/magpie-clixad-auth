// clixad 签到后台运行器：独立的 node 进程，把当日自家问卷一轮轮答完。
// magpie 的 checkin 调用有截止时间，同步跑完全部轮次必然超时，所以签到
// 改为「启动本进程 + 轮询状态文件」。状态文件不含 token，按 token 哈希命名。
// 用法：node runner.mjs <stateFile路径>
// 环境：CLIXAD_RUNNER_TOKEN（必需）、CLIXAD_GATEWAY_URL（可选）
import { spawn, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const stateFile = process.argv[2]
const token = process.env.CLIXAD_RUNNER_TOKEN
const gateway = (process.env.CLIXAD_GATEWAY_URL || 'https://clixad.onrender.com').replace(/\/+$/, '')
const MIN_SUBMIT_MS = 61_000
const MAX_ROUNDS = 30
const SURVEY_TIMEOUT_MS = 150_000

if (!stateFile || !token) {
  console.error('runner: 缺少 stateFile 或 CLIXAD_RUNNER_TOKEN')
  process.exit(1)
}

const utcDay = () => new Date().toISOString().slice(0, 10)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function saveState(patch) {
  const cur = readState()
  const next = { ...cur, ...patch, updatedAt: Date.now(), date: utcDay() }
  const tmp = stateFile + '.tmp'
  writeFileSync(tmp, JSON.stringify(next))
  renameSync(tmp, stateFile)
}

function readState() {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'))
  } catch {
    return {}
  }
}

async function jfetch(path, opts = {}) {
  const res = await fetch(gateway + path, {
    ...opts,
    headers: { authorization: `Bearer ${token}`, ...(opts.headers || {}) },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

let npmRoot
function npmGlobalRoot() {
  if (npmRoot !== undefined) return npmRoot
  try {
    npmRoot = spawnSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 15000, shell: process.platform === 'win32', windowsHide: true }).stdout?.trim() || ''
  } catch {
    npmRoot = ''
  }
  return npmRoot
}

function runSurveyRound(code) {
  const child = spawn(process.env.CLIXAD_NODE || 'node', [join(PLUGIN_DIR, 'survey.mjs'), JSON.stringify({ code })], {
    env: {
      ...process.env,
      NODE_PATH: [join(PLUGIN_DIR, 'node_modules'), npmGlobalRoot()].filter(Boolean).join(';'),
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (d) => (out += d))
  const result = new Promise((resolve) => {
    child.on('error', (e) => resolve({ ok: false, success: false, message: `无法启动 node：${e.message}` }))
    child.on('close', () => {
      const lines = out.trim().split('\n').filter(Boolean)
      try {
        resolve(JSON.parse(lines[lines.length - 1]))
      } catch {
        resolve({ ok: false, success: false, message: `答题脚本没有返回结果：${out.slice(-200)}` })
      }
    })
  })
  const timeout = new Promise((resolve) => setTimeout(() => {
    child.kill()
    resolve({ ok: false, success: false, message: '单轮答题超时' })
  }, SURVEY_TIMEOUT_MS))
  return Promise.race([result, timeout])
}

async function main() {
  const st = readState()
  if (st.date === utcDay() && st.finished) process.exit(0) // 今日已完成
  mkdirSync(dirname(stateFile), { recursive: true })
  saveState({ running: true, finished: false, rounds: st.date === utcDay() ? st.rounds || 0 : 0, error: '', pid: process.pid })
  let rounds = readState().rounds || 0
  try {
    for (let i = 0; i < MAX_ROUNDS; i++) {
      let left
      try {
        const s = await jfetch('/v1/ads/surveys')
        left = typeof s.own_survey_left === 'number' ? s.own_survey_left : null
      } catch (e) {
        throw new Error(`查询剩余次数失败：${e.message}`)
      }
      if (left != null && left <= 0) break
      let code
      try {
        code = (await jfetch('/v1/auth/handoff', { method: 'POST' })).code ?? null
      } catch (e) {
        throw new Error(`铸 handoff 码失败：${e.message}`)
      }
      if (!code) throw new Error('铸 handoff 码失败：网关没有返回 code')
      const r = await runSurveyRound(code)
      if (!r.ok) throw new Error(r.message)
      if (!r.success) {
        if (/没有可开始/.test(r.message)) break // 次数用完或暂无问卷：正常收尾
        throw new Error(r.message)
      }
      rounds++
      saveState({ rounds })
    }
    saveState({ running: false, finished: true, rounds, error: '' })
  } catch (err) {
    saveState({ running: false, finished: false, rounds, error: String(err.message || err).slice(0, 300) })
    process.exit(0)
  }
}

// 网络走代理（node fetch 默认不读 *_PROXY）
if (!process.env.HTTPS_PROXY && process.env.ALL_PROXY) {
  process.env.HTTPS_PROXY = process.env.ALL_PROXY
  process.env.HTTP_PROXY = process.env.ALL_PROXY
  process.env.NODE_USE_ENV_PROXY = '1'
}
const SAFETY = setTimeout(() => saveState({ running: false, error: '运行器总超时' }), 45 * 60_000)
SAFETY.unref()
main().catch((e) => {
  saveState({ running: false, error: String(e.message || e).slice(0, 300) })
})
