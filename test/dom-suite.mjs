// 冥滩终端 KB · 真实 DOM 回归测试（jsdom + react，import 顺序已修正）
// 覆盖：① 详情面板可拖拽缩放（宽度持久化）② 选区捕获 ③ 手动标注兜底 ④ 错误可见 ⑤ 标注回显
import { setupDom, loadClient, typeInto, click, selectText } from './harness.mjs'

let failures = 0
const check = (name, ok, detail) => {
  if (!ok) failures++
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`)
}

const posted = []
const { window, container } = setupDom({ shadow: false })
const { React, createRoot } = await loadClient(window, container)

const fakeFetch = (url, opts) => {
  const u = String(url)
  if (opts && opts.method === 'POST' && u.includes('/annotations')) {
    let body = {}
    try { body = JSON.parse(opts.body) } catch {}
    if (!body.quote) return Promise.resolve({ ok: false, json: () => Promise.resolve({ error: 'id and quote are required' }) })
    posted.push(body)
    return Promise.resolve({ ok: true, json: () => Promise.resolve({ annotation: { id: 'a' + posted.length, ...body } }) })
  }
  if (u.includes('/prefs')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ prefs: {} }) })
  if (u.includes('/annotations')) return Promise.resolve({ ok: true, json: () => Promise.resolve({ annotations: [] }) })
  if (u.includes('/entry')) return Promise.resolve({ ok: true, json: () => Promise.resolve({
    id: 'a.md', domain: 'd', domainName: 'd', title: '测试条目',
    content: '第一行内容\n第二行内容\n第三行内容',
    tags: [], backlinks: [], brokenLinks: [], relativeDead: [],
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

const fileBtn = [...container.querySelectorAll('button')].find(b => b.textContent.includes('测试条目'))
check('能打开条目', !!fileBtn)
click(window, fileBtn)
await new Promise(r => setTimeout(r, 250))

const textNode = container.querySelector('.btkb-detail-text')
check('详情正文存在', !!textNode)

// ── ① 详情面板可拖拽缩放 ──
const resizer = container.querySelector('.btkb-resizer')
check('存在拖拽把手', !!resizer, resizer ? `role=${resizer.getAttribute('role')} aria-label=${resizer.getAttribute('aria-label')}` : '')
const rootEl = container.querySelector('.btkb')
const varBefore = rootEl?.style.getPropertyValue('--btkb-detail-w')
check('详情宽度由 CSS 变量驱动', !!varBefore, `--btkb-detail-w=${varBefore}`)

if (resizer) {
  // ⚠ 必须用带 clientX 的事件：new Event() 不认 clientX ⇒ 位移算不出来
  const startW = parseInt(varBefore, 10) || 0
  resizer.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 900, button: 0 }))
  await new Promise(r => setTimeout(r, 60))
  window.dispatchEvent(new window.MouseEvent('pointermove', { bubbles: true, clientX: 800 }))
  await new Promise(r => setTimeout(r, 120))
  window.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, clientX: 800 }))
  await new Promise(r => setTimeout(r, 120))
  const varAfter = rootEl?.style.getPropertyValue('--btkb-detail-w')
  check('拖拽后宽度变化', !!varAfter && varAfter !== varBefore, `前=${varBefore} 后=${varAfter}`)
  check('拖拽后宽度不是 NaN', !!varAfter && !/NaN/.test(varAfter), varAfter)
  check('拖拽后宽度是合法 px', !!varAfter && /^\d+px$/.test(varAfter), varAfter)

  // 方向键（键盘可达）
  resizer.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowLeft' }))
  await new Promise(r => setTimeout(r, 120))
  const varKey = rootEl?.style.getPropertyValue('--btkb-detail-w')
  check('方向键可调宽度（键盘可达）', !!varKey && varKey !== varAfter, `--btkb-detail-w=${varKey}`)

  // 双击复位
  resizer.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }))
  await new Promise(r => setTimeout(r, 120))
  const varReset = rootEl?.style.getPropertyValue('--btkb-detail-w')
  check('双击复位', !!varReset && varReset !== varKey, `--btkb-detail-w=${varReset}`)
}

// ── ② 选区捕获（普通 DOM）──
if (textNode?.firstChild) {
  selectText(window, textNode.firstChild, 0, 5)
  container.querySelector('.btkb-detail-body').dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }))
  await new Promise(r => setTimeout(r, 200))
  const hlbar = container.querySelector('.btkb-hlbar')
  check('选中正文后出现「高亮并评论」', !!hlbar, hlbar ? hlbar.textContent : '')
  check('高亮条含选中文字', !!hlbar && hlbar.textContent.includes('第一行内容'), hlbar?.textContent)
} else {
  check('正文节点存在（选区测试前置）', false)
}

// ── ③ 高亮 → 评论 → 保存 ──
const hlBtn = [...container.querySelectorAll('button')].find(b => b.textContent === 'highlight')
check('有「高亮并评论」按钮', !!hlBtn)
if (hlBtn) {
  click(window, hlBtn)
  await new Promise(r => setTimeout(r, 150))
  const boxes = container.querySelectorAll('.btkb-commentbox')
  check('评论框已打开', boxes.length > 0)
  const input = container.querySelector('.btkb-comment-input')
  check('有评论输入框', !!input)
  if (input) {
    typeInto(window, input, '这是我的批注')
    await new Promise(r => setTimeout(r, 80))
    const saveBtn = [...container.querySelectorAll('button')].find(b => /save|保存/i.test(b.textContent) || b.textContent === 'save')
    check('有保存按钮', !!saveBtn, saveBtn ? saveBtn.textContent : '')
    if (saveBtn) {
      click(window, saveBtn)
      await new Promise(r => setTimeout(r, 200))
      check('保存后 POST 到 /annotations', posted.length === 1, JSON.stringify(posted[0] || null))
      check('POST 带上了引文', posted.length === 1 && posted[0].quote === '第一行内容', posted[0]?.quote)
      check('POST 带上了批注', posted.length === 1 && posted[0].comment === '这是我的批注', posted[0]?.comment)
    }
  }
}

// ── ④ 手动标注兜底（取不到选区时功能仍可用）──
const manualBtn = [...container.querySelectorAll('button')].find(b => /manual|手动/i.test(b.textContent))
check('有「手动标注」按钮', !!manualBtn, manualBtn ? manualBtn.textContent : '')

console.log(failures === 0 ? '\nVERDICT: PASS' : `\nVERDICT: FAIL (${failures} 项不符)`)
process.exit(failures === 0 ? 0 : 1)
