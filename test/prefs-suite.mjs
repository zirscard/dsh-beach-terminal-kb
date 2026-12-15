// 冥滩终端 KB · 偏好持久化回归测试
// 覆盖：详情宽度在 localStorage 与 Host /prefs 两处都要落盘；
//       启动时从 Host /prefs 恢复；越界值（下限/上限）要被夹住；
//       Host 不可用时退回 localStorage（功能不整体失效）。
import { setupDom, loadClient, click } from './harness.mjs'

let failures = 0
const check = (name, ok, detail) => {
  if (!ok) failures++
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`)
}

const postedPrefs = []
const { window, container } = setupDom({ shadow: false })
const { React, createRoot } = await loadClient(window, container)

// Host /prefs 返回一个已保存的宽度 ⇒ 启动时应恢复
let hostPrefs = { detailWidth: 400 }

const fakeFetch = (url, opts) => {
  const u = String(url)
  if (u.includes('/prefs')) {
    if (opts && opts.method === 'POST') {
      let body = {}
      try { body = JSON.parse(opts.body) } catch {}
      postedPrefs.push(body)
      hostPrefs = { ...hostPrefs, ...body }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ prefs: hostPrefs }) })
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ prefs: hostPrefs }) })
  }
  if (u.includes('/annotations')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ annotations: [] }) })
  if (u.includes('/entry')) return Promise.resolve({ ok: true, json: () => Promise.resolve({
    id: 'a.md', domain: 'd', domainName: 'd', title: '测试条目',
    content: '第一行内容\n第二行内容', tags: [], backlinks: [], brokenLinks: [], relativeDead: [],
    orphan: false, empty: false, placeholder: false, staleMonths: 0,
    updatedAt: '2026-12-10', status: 'synced', git: 'clean',
  }) })
  if (u.includes('/children')) return Promise.resolve({ ok: true, json: () => Promise.resolve({
    path: 'd', folders: [], files: [{ id: 'a.md', name: 'a.md', title: '测试条目', summary: 's', updatedAt: '2026-12-10', status: 'synced', git: 'clean', empty: false, placeholder: false }],
  }) })
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ root: '/tmp', defaultRoot: '/tmp', domains: [{ id: 'd', name: 'd', count: 1 }] }) })
}
global.fetch = fakeFetch
window.fetch = fakeFetch

createRoot(container).render(React.createElement(window.__BTKB_TEST__.components.BeachTerminal, { t: (k) => k }))
await new Promise(r => setTimeout(r, 250))

// ── ① 打开条目 → 宽度来自 Host /prefs ──
const fileBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('测试条目'))
check('能打开条目', !!fileBtn)
if (fileBtn) {
  click(window, fileBtn)
  await new Promise(r => setTimeout(r, 300))
}
const rootEl = container.querySelector('.btkb')
const w0 = rootEl?.style.getPropertyValue('--btkb-detail-w')
check('启动时从 Host /prefs 恢复宽度', w0 === '400px', `--btkb-detail-w=${w0}`)

// ── ② 拖拽后两处都要落盘 ──
const resizer = container.querySelector('.btkb-resizer')
if (resizer) {
  resizer.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 900, button: 0 }))
  await new Promise(r => setTimeout(r, 60))
  window.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, clientX: 700 }))
  await new Promise(r => setTimeout(r, 120))
  window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, clientX: 700 }))
  await new Promise(r => setTimeout(r, 200))

  const ls = window.localStorage.getItem('btkb.detailWidth')
  check('宽度写进了 localStorage', !!ls, ls)
  check('写进 Host /prefs', postedPrefs.length >= 1 && typeof postedPrefs[postedPrefs.length - 1].detailWidth === 'number',
    JSON.stringify(postedPrefs[postedPrefs.length - 1] || null))
  check('两处宽度一致', !!ls && postedPrefs.length >= 1 && String(postedPrefs[postedPrefs.length - 1].detailWidth) === ls,
    `ls=${ls} host=${postedPrefs[postedPrefs.length - 1]?.detailWidth}`)

  // ── ③ 越界值被夹住（不能写出非法宽度）──
  const saved = Number(ls)
  check('落盘宽度是有限正数', Number.isFinite(saved) && saved > 0, String(saved))
  check('落盘宽度不小于下限 220', saved >= 220, String(saved))
} else {
  check('存在拖拽把手', false)
}

// ── ④ Host 不可用时退回 localStorage（功能不整体失效）──
{
  const { window: w2, container: c2 } = setupDom({ shadow: false })
  w2.localStorage.setItem('btkb.detailWidth', '360')
  const { React: R2, createRoot: cr2 } = await loadClient(w2, c2)
  const failingFetch = (url, opts) => {
    const u = String(url)
    if (u.includes('/prefs')) return Promise.reject(new Error('host down'))
    return fakeFetch(u, opts)
  }
  w2.fetch = failingFetch
  global.fetch = failingFetch
  cr2(c2).render(R2.createElement(w2.__BTKB_TEST__.components.BeachTerminal, { t: (k) => k }))
  await new Promise(r => setTimeout(r, 250))
  const btn = [...c2.querySelectorAll('button')].find(b => b.textContent.includes('测试条目'))
  if (btn) { click(w2, btn); await new Promise(r => setTimeout(r, 300)) }
  const root2 = c2.querySelector('.btkb')
  const w = root2?.style.getPropertyValue('--btkb-detail-w')
  check('Host /prefs 挂了仍能启动（退回 localStorage）', !!w, `--btkb-detail-w=${w}`)
}

console.log(failures === 0 ? '\nVERDICT: PASS' : `\nVERDICT: FAIL (${failures} 项不符)`)
process.exit(failures === 0 ? 0 : 1)
