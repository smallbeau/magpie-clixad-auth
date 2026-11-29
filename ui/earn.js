await magpie.ready

// provider 面板位于“高级”区域；桌面端直接访问本插件的 loopback 服务。
for (const link of document.querySelectorAll('[data-earn-link]')) {
  link.href = 'http://127.0.0.1:47831/open'
}
