import test from 'node:test'
import assert from 'node:assert/strict'
import { createEarnServer, EARN_ORIGIN } from '../service.mjs'

async function request(server, path) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    return await fetch(`http://127.0.0.1:${port}${path}`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

test('local entry opens only the fixed official site', async () => {
  const opened = []
  const server = createEarnServer({ open: () => opened.push('open') })
  const res = await request(server, '/open')
  assert.equal(res.status, 200)
  assert.match(await res.text(), /已打开 Clixad 答题页/)
  assert.deepEqual(opened, ['open'])
})

test('local health check and unknown routes do not open a browser', async () => {
  const opened = []
  const server = createEarnServer({ open: () => opened.push('open') })
  const health = await request(server, '/health')
  assert.deepEqual(await health.json(), { ok: true, entry: EARN_ORIGIN + '/' })
  const missing = await request(server, '/open?url=https%3A%2F%2Fevil.invalid')
  // 查询参数不会成为跳转目标；仍只打开固定的 Clixad 官网。
  assert.equal(missing.status, 200)
  assert.deepEqual(opened, ['open'])
})
