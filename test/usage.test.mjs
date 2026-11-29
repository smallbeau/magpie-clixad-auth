import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ClixadAuthPlugin, _internal } from '../index.mjs'

const NOW = Date.UTC(2026, 10, 29, 7, 0, 0)
const wallet = {
  balance: 0,
  free_tier: {
    daily_credits: 120000,
    extra_until_tomorrow: 30200,
    credits_left: 144933,
  },
}
const surveys = {
  own_survey: { slug: 'error-tracking', title: 'Error tracking', credits: 10000 },
  own_survey_left: 5,
  own_survey_limit: 5,
  own_survey_resets_in_ms: 61200000,
  short_surveys: [{ provider: 'CPX', conversion_rate: 72 }],
  long_surveys: [],
}

const byName = (usage, name) => usage.windows.find((w) => w.name === name)

test('buildUsage reports remaining free credits, surveys, ads and published completion rates', () => {
  const usage = _internal.buildUsage(wallet, surveys, { left_today: 10, available: true }, NOW)
  assert.equal(usage.plan, 'Clixad')
  assert.deepEqual(byName(usage, 'Clixad 余额'), { name: 'Clixad 余额', balance: 0, unit: 'USD' })

  const free = byName(usage, '今日免费限额')
  assert.equal(free.display, '144,933', 'match the raw credits_left shown by clixad /help')
  assert.equal(free.amount, undefined)
  assert.equal(free.limit, undefined)
  assert.equal(free.unit, undefined)
  assert.equal(free.resetSecs, 61200)
  assert.equal(free.aside, undefined)
  assert.equal(usage.asOf, '2026-11-29T07:00:00.000Z')
  assert.deepEqual(
    usage.windows.map((w) => w.name),
    ['今日免费限额', '今日问卷 · Error tracking', '今日激励广告', '第三方问卷完成率', 'Clixad 余额'],
    'the account row shows free credits and surveys before secondary windows',
  )

  const own = byName(usage, '今日问卷 · Error tracking')
  assert.equal(own.display, '剩余 5 次 · 10,000 credits/次')
  assert.equal(own.amount, 0)
  assert.equal(own.limit, 5)
  assert.equal(own.aside, true)
  assert.equal(own.resetSecs, 61200)

  assert.equal(byName(usage, '今日激励广告').display, '剩余 10 次')
  assert.equal(byName(usage, '第三方问卷完成率').display, 'CPX 72%；可去 app.clixad.io 答题')
})

test('zero remaining credits stay visible as the exact /help value', () => {
  const usage = _internal.buildUsage(
    { balance: 0, free_tier: { daily_credits: 120000, credits_left: 0 } },
    null,
    null,
    NOW,
  )
  const free = byName(usage, '今日免费限额')
  assert.equal(free.display, '0')
  assert.equal(free.amount, undefined)
  assert.equal(free.limit, undefined)
  assert.equal(free.aside, undefined)
  assert.equal(usage.windows.some((w) => w.name.startsWith('今日问卷')), false)
  assert.equal(byName(usage, '今日激励广告'), undefined)
})

test('invalid survey reset data falls back to UTC midnight and no completion rate is invented', () => {
  const usage = _internal.buildUsage(
    wallet,
    { own_survey_left: 2, own_survey_limit: 5, own_survey_resets_in_ms: 'bad', short_surveys: [{}] },
    { left_today: 0, available: false },
    NOW,
  )
  assert.equal(byName(usage, '今日问卷').resetSecs, 61200)
  assert.equal(byName(usage, '今日激励广告').display, '剩余 0 次 · 当前暂不可用')
  assert.equal(byName(usage, '第三方问卷完成率'), undefined)
})

test('usage queries all three account endpoints and preserves wallet data when optional reads fail', async () => {
  const originalFetch = globalThis.fetch
  const originalGateway = process.env.CLIXAD_GATEWAY_URL
  const calls = []
  process.env.CLIXAD_GATEWAY_URL = 'https://fixture.invalid'
  globalThis.fetch = async (input) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/v1/wallet?premium=1')) return Response.json(wallet)
    if (url.endsWith('/v1/ads/surveys')) throw new Error('optional endpoint offline')
    if (url.endsWith('/v1/ads/rewarded')) return Response.json({ left_today: 7 })
    throw new Error(`unexpected URL: ${url}`)
  }
  try {
    const plugin = await ClixadAuthPlugin({ client: {} })
    const usage = await plugin.auth.usage(async () => ({ type: 'api', key: 'test-token' }))
    assert.equal(calls.length, 3)
    assert.equal(byName(usage, '今日免费限额').display, '144,933')
    assert.equal(byName(usage, '今日激励广告').display, '剩余 7 次')
    assert.equal(usage.error, undefined)
  } finally {
    globalThis.fetch = originalFetch
    if (originalGateway == null) delete process.env.CLIXAD_GATEWAY_URL
    else process.env.CLIXAD_GATEWAY_URL = originalGateway
  }
})

test('a wallet 401 marks only that account as needing sign-in', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 401 })
  try {
    const plugin = await ClixadAuthPlugin({ client: {} })
    const usage = await plugin.auth.usage(async () => ({ type: 'api', key: 'expired-test-token' }))
    assert.equal(usage.signIn, 'expired')
    assert.deepEqual(usage.windows, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('package exposes only the advanced provider panel, not a separate page or menu', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.magpie.page, undefined)
  assert.equal(pkg.magpie.actions, undefined)
  assert.deepEqual(pkg.magpie.panels, [{ slot: 'provider', file: 'ui/earn.html' }])
  const html = readFileSync(new URL('../ui/earn.html', import.meta.url), 'utf8')
  assert.match(html, /https:\/\/app\.clixad\.io\//)
  assert.match(html, /<script src="[^"]+" type="module"><\/script>/)
  assert.doesNotMatch(html, /clixad\.onrender\.com\/.*token/i)
})
