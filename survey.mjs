// 单轮 clixad 答题 worker：由 node 运行，只负责浏览器操作，不做任何网络 API 调用
// （handoff 码由插件铸好传入，奖励由官网自己 postback 给网关）。
// 用法：node survey.mjs '<json>'，json = { code }
// 输出：stdout 最后一行 JSON = { ok, success, message, elapsedSec? }
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const require = createRequire(import.meta.url)
let chromium
try {
  ;({ chromium } = require('playwright'))
} catch (err) {
  console.log(JSON.stringify({ ok: false, success: false, message: `playwright 不可用（查过插件目录和 NODE_PATH）：${err.message.split('\n')[0]}` }))
  process.exit(0)
}

const MIN_SUBMIT_MS = 61_000 // 官方要求从开始到提交至少 1 分钟，留 1s 余量
const args = JSON.parse(process.argv[2] || '{}')
const code = args.code
if (!code) {
  console.log(JSON.stringify({ ok: false, success: false, message: '缺少 handoff 码' }))
  process.exit(0)
}

const shot = (page, name) => page.screenshot({ path: join(tmpdir(), `clixad-${name}.png`), fullPage: true }).catch(() => {})

let lastLaunchError = null
const browser = await (async () => {
  // 优先用系统 Chrome / Edge（免下载浏览器），最后才落到 playwright 自带的 chromium
  for (const opt of [{ channel: 'chrome' }, { channel: 'msedge' }, {}]) {
    try {
      return await chromium.launch({ headless: true, ...opt })
    } catch (err) {
      lastLaunchError = err
    }
  }
  throw lastLaunchError
})()
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const t0 = Date.now()
  await page.goto(`https://app.clixad.io/?c=${encodeURIComponent(code)}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})

  const start = page.locator('text=Start survey').first()
  if (!(await start.count())) {
    await shot(page, 'nostart')
    console.log(JSON.stringify({ ok: true, success: false, message: 'earn 页没有可开始的自家问卷（可能今日次数已用完）' }))
    process.exit(0)
  }
  await start.click()
  await page.waitForURL(/survey/, { timeout: 30000 })
  await page.locator('input[type=radio]').first().waitFor({ timeout: 20000 })

  // 通用填答：问卷主题每天会变，字段名不固定。枚举所有 radio/checkbox 组，
  // 每组选第一个非否定选项；防机器题以题面指定的值为准，绝不能乱选。
  let plan = null
  let bodyDump = ''
  for (let i = 0; i < 6 && !plan?.want; i++) {
    await page.waitForTimeout(2000)
    plan = await page.evaluate(() => {
      const text = document.body.innerText
      const groups = new Map()
      document.querySelectorAll('input[type=radio],input[type=checkbox]').forEach((i) => {
        const g = groups.get(i.name) ?? { type: i.type, values: [] }
        g.values.push(i.value)
        groups.set(i.name, g)
      })
      // 防机器题措辞多变：含 "check" 的短行里，找与选项值同名的词。
      // 已见措辞：please pick Granite / Please select Iris. It is here to check…
      // / This question only checks that you are reading: choose Reef.
      const allValues = [...groups.values()].flatMap((g) => g.values)
      const skip = /^(pick|select|choose|tap|click|the|option|answer|question|questions|that|you|are|reading|check|checks|here|to|it|is|this|only|not|a|trick|and|simple|read-through)$/i
      let want = null
      for (const line of text.split('\n')) {
        if (!/check/i.test(line) || !/pick|select|choose|tap|click/i.test(line) || line.length > 200) continue
        const words = (line.match(/[A-Za-z][\w-]*/g) || []).filter((w) => !skip.test(w))
        want = words.find((w) => allValues.includes(w)) ?? null
        if (want) break
      }
      const picks = []
      const NEGATIVE = /no email|no database|no model|none of|not sure|do not know|don't know|prefer not|never|other/i
      for (const [name, g] of groups) {
        if (g.type === 'radio' && want && g.values.includes(want)) {
          picks.push({ name, value: want }) // 防机器题：严格按题面指定值
          continue
        }
        const v = g.values.find((x) => !NEGATIVE.test(x)) ?? g.values[0]
        if (v) picks.push({ name, value: v })
      }
      return { want, picks }
    })
    bodyDump = await page.evaluate(() => document.body.innerText)
  }
  if (!plan?.want) {
    await shot(page, 'nocheck')
    console.log(JSON.stringify({ ok: false, success: false, message: `没有读到防机器题的指定答案，放弃本轮以免答错；页面开头：${bodyDump.slice(0, 150).replace(/\s+/g, ' ')}` }))
    process.exit(0)
  }
  if (!plan.picks.some((p) => p.value === plan.want)) {
    await shot(page, 'checkmissing')
    console.log(JSON.stringify({ ok: false, success: false, message: `防机器题指定值 ${plan.want} 不在任何选项里，放弃本轮以免答错` }))
    process.exit(0)
  }
  if (!plan.picks.length) {
    await shot(page, 'noinputs')
    console.log(JSON.stringify({ ok: false, success: false, message: '问卷里没读到任何可选项' }))
    process.exit(0)
  }
  const missed = []
  for (const p of plan.picks) {
    const sel = `input[name="${p.name}"][value="${p.value.replace(/"/g, '\\"')}"]`
    if (await page.locator(sel).count()) await page.locator(sel).check()
    else missed.push(p.name)
  }
  if (missed.length) {
    console.log(JSON.stringify({ ok: false, success: false, message: `部分字段没找到：${missed.join(', ')}` }))
    process.exit(0)
  }

  const waitMs = Math.max(0, MIN_SUBMIT_MS - (Date.now() - t0))
  await page.waitForTimeout(waitMs)
  await page.locator('button:has-text("Submit answers"), input[type=submit]').first().click()
  await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {})
  await page.waitForTimeout(3000)

  const after = await page.evaluate(() => document.body.innerText)
  await shot(page, 'after')
  if (/thank you|higher|credited/i.test(after)) {
    const line = (after.match(/Thank you[^\n]*/) || [''])[0]
    console.log(JSON.stringify({ ok: true, success: true, message: line || '提交成功（看到成功提示）', elapsedSec: Math.round((Date.now() - t0) / 1000) }))
  } else {
    console.log(JSON.stringify({ ok: true, success: false, message: `提交后没有看到成功提示；页面说：${after.slice(0, 150).replace(/\s+/g, ' ')}` }))
  }
} catch (err) {
  console.log(JSON.stringify({ ok: false, success: false, message: `浏览器答题失败：${String(err.message || err).slice(0, 200)}` }))
} finally {
  await browser.close()
}
