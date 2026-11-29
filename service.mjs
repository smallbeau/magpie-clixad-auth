import http from 'node:http'
import { spawn } from 'node:child_process'

export const EARN_ORIGIN = 'https://app.clixad.io'
export const EARN_PORT = 47831

// 只允许打开固定的官方站点；本地服务不接受任意 URL，避免变成开放跳转器。
export function openEarnPage(launch = openInDefaultBrowser) {
  launch(EARN_ORIGIN + '/')
}

export function openInDefaultBrowser(url) {
  const command = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin'
      ? ['open', [url]]
      : ['xdg-open', [url]]
  const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore' })
  child.on('error', () => {})
  child.unref()
}

function html(body) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Clixad 答题</title></head><body style="font:16px system-ui;max-width:640px;margin:48px auto;padding:0 20px;line-height:1.6">${body}</body></html>`
}

export function createEarnServer({ open = openEarnPage } = {}) {
  return http.createServer((req, res) => {
    const path = new URL(req.url || '/', 'http://127.0.0.1').pathname
    if (req.method === 'GET' && path === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ ok: true, entry: EARN_ORIGIN + '/' }))
      return
    }
    if (req.method === 'GET' && path === '/open') {
      try {
        open()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html('<h1>已打开 Clixad 答题页</h1><p>请在系统浏览器的 app.clixad.io 页面核对账号并作答。</p><p><a href="/open">再次打开官方答题页</a></p>'))
      } catch {
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html(`<h1>请手动打开</h1><p>${EARN_ORIGIN}/</p>`))
      }
      return
    }
    if (req.method === 'GET' && path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html('<h1>Clixad 答题</h1><p><a href="/open">在系统浏览器打开 app.clixad.io</a></p>'))
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
  })
}

export function startEarnServer(port = EARN_PORT) {
  const server = createEarnServer()
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') return // 同一端口已有另一个插件实例在服务，静默跳过
    console.error(`[clixad] 答题入口服务未能监听 ${port}: ${err.code || err.message}`)
  })
  server.listen(port, '127.0.0.1', () => {
    console.log(`[clixad] 答题入口服务已就绪：http://127.0.0.1:${port}`)
  })
  // 插件宿主退出时不因此端口滞留；服务只绑定 loopback。
  server.unref()
  return server
}
