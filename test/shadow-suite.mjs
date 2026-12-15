// 冥滩终端 KB · Shadow DOM 回归测试
//
// 为什么需要这一套：宿主（DSH）可能把插件面板渲染在 **shadow root** 里。
// 此时 `document.getSelection()` 与 `window.getSelection()` 可能拿不到面板内部的选区，
// 而 `event.target.getRootNode().getSelection()` 才有 —— 选区捕获若只认 document/window，
// 「高亮并评论」就会静默失效（不报错、只是没反应）。
// ⇒ 本套件把整个面板挂进 shadow root，验证：
//   ① 面板确实渲染在 shadow root 里（不是逃到 document.body）
//   ② 选区仍能被捕获（高亮条出现、且引文正确）
//   ③ 跨 shadow 边界的 UI 区域选区不会被误当成正文引文
import { setupDom, loadClient, click, selectText } from './harness.mjs'

let failures = 0
const check = (n, ok, d) => { if (!ok) failures++; console.log(`${ok ? '✅' : '❌'} ${n}${d ? ' — ' + d : ''}`) }

// ── 起一个带 shadow root 的宿主 ──
const { window, container } = setupDom({ shadow: true })
const shadowRoot = container.__shadow
check('宿主提供了 shadow root', !!shadowRoot)

// 宿主（DSH）给普通区域加了 user-select:none —— 面板在 shadow 里时更容易踩到
const { React, createRoot } = await loadClient(window, container)

// 造一份最小假数据：点开一个条目，正文在 .btkb-detail-text 里
// 假 fetch 的形状必须与 dom-suite 一致（否则是假失败）
const fakeFetch = (url, opts) => {
  const u = String(url)
  const json = (data) => Promise.resolve({ ok: true, json: () => Promise.resolve(data) })
  if (u.includes('/prefs')) return json({ prefs: {} })
  if (u.includes('/annotations')) return json({ annotations: [] })
  if (u.includes('/entry')) return json({
    id: 'a.md', domain: 'd', domainName: 'd', title: 'shadow 测试条目',
    content: '第一行内容\n第二行内容\n第三行内容',
    tags: [], backlinks: [], brokenLinks: [], relativeDead: [],
    orphan: false, empty: false, placeholder: false, staleMonths: 0,
    updatedAt: '2026-12-10', status: 'synced', git: 'clean',
  })
  if (u.includes('/children')) return json({
    path: 'd', folders: [],
    files: [{ id: 'a.md', name: 'a.md', title: 'shadow 测试条目', summary: 's', updatedAt: '2026-12-10', status: 'synced', git: 'clean', empty: false, placeholder: false }],
  })
  return json({ root: '/tmp', defaultRoot: '/tmp', domains: [{ id: 'd', name: 'd', count: 1 }] })
}
global.fetch = fakeFetch
window.fetch = fakeFetch

createRoot(container).render(React.createElement(window.__BTKB_TEST__.components.BeachTerminal, { t: (k) => k }))
await new Promise(r => setTimeout(r, 300))

// ── ① 面板渲染在 shadow root 里 ──
const inShadow = !!shadowRoot.querySelector('.btkb')
check('面板渲染在 shadow root 内', inShadow, `shadow 内有 .btkb：${inShadow}`)
check('面板没有逃到 document.body', !window.document.body.querySelector('.btkb'), 'body 里出现了 .btkb')

// ── ② 打开条目 ──
const fileBtn = [...shadowRoot.querySelectorAll('button')].find(b => b.textContent.includes('shadow 测试条目'))
check('能打开条目', !!fileBtn)
if (fileBtn) {
  click(window, fileBtn)
  await new Promise(r => setTimeout(r, 300))
}

const textNode = shadowRoot.querySelector('.btkb-detail-text')
check('详情正文在 shadow root 内', !!textNode)

// ── ③ 选区捕获：只有 shadow root 能看到的选区也要能被取到 ──
// ⚠ jsdom 的 document 级选区不支持 shadow root 内的 range（jsdom 限制，不是插件 bug），
//   所以这里**直接构造**「只有 shadowRoot.getSelection() 有选区」的情形
//   —— 这正是宿主把面板渲染进 shadow root 时的真实情况：
//   document.getSelection() 可能拿不到，而 event.target.getRootNode().getSelection() 才有。
//   插件若只认 document/window，「高亮并评论」就会静默失效。
const mkSelection = (node, start, end) => {
  const rng = window.document.createRange()
  rng.setStart(node, start)
  rng.setEnd(node, end)
  return {
    rangeCount: 1,
    toString: () => rng.toString(),
    getRangeAt: () => rng,
  }
}

if (textNode?.firstChild) {
  // document/window 级选区「取不到」（rangeCount 0）
  const emptySel = { rangeCount: 0, toString: () => '', getRangeAt: () => { throw new Error('不该走到这里') } }
  window.getSelection = () => emptySel
  window.document.getSelection = () => emptySel
  // shadow root 上挂一个带真实 Range 的选区
  shadowRoot.getSelection = () => mkSelection(textNode.firstChild, 0, 5)

  shadowRoot.querySelector('.btkb-detail-body').dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }))
  await new Promise(r => setTimeout(r, 250))
  const hlbar = shadowRoot.querySelector('.btkb-hlbar')
  check('只有 shadow root 选得到时，仍出现「高亮并评论」', !!hlbar, hlbar ? hlbar.textContent : '(没出现)')
  check('引文取自 shadow 内的正文', !!hlbar && hlbar.textContent.includes('第一行内容'), hlbar?.textContent)
} else {
  check('正文节点存在（选区测试前置）', false)
}

// ── ④ shadow 内 UI 区域的选区不该被当成正文引文 ──
const hlBtn = [...shadowRoot.querySelectorAll('button')].find(b => b.textContent === 'highlight')
const detailText = shadowRoot.querySelector('.btkb-detail-text')
if (hlBtn?.firstChild && detailText?.firstChild) {
  const emptySel = { rangeCount: 0, toString: () => '', getRangeAt: () => { throw new Error('不该走到这里') } }
  window.getSelection = () => emptySel
  window.document.getSelection = () => emptySel
  // 选区落在 UI 按钮上（不在 .btkb-detail-text 内）⇒ 守卫应拒绝 ⇒ 引文**保持原样**
  const quoteBefore = (shadowRoot.querySelector('.btkb-hlbar') || {}).textContent || ''
  shadowRoot.getSelection = () => mkSelection(hlBtn.firstChild, 0, 3)
  shadowRoot.querySelector('.btkb-detail-body').dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }))
  await new Promise(r => setTimeout(r, 250))
  const hlbar2 = shadowRoot.querySelector('.btkb-hlbar')
  const txt = hlbar2 ? hlbar2.textContent : ''
  check('shadow 内 UI 区域选区不会覆盖正文引文（引文保持不变）',
    !!quoteBefore && txt === quoteBefore, `前=${quoteBefore} 后=${txt}`)
} else {
  check('UI 节点存在（前置）', false)
}

console.log(failures === 0 ? '\nVERDICT: PASS' : `\nVERDICT: FAIL (${failures} 项不符)`)
process.exit(failures === 0 ? 0 : 1)
