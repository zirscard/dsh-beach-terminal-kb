// 共享的 jsdom+react 测试底座
// ⚠ 关键：必须先建立 DOM 全局，再动态 import react-dom —— 否则 React 在模块加载时
// 算出 canUseDOM=false，走 IE polyfill 分支并因 attachEvent 崩溃（假失败）。
import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// ⚠ 路径必须与本机无关（发布时会被泄漏扫描拦下）：默认相对本文件位置解析
// ⚠ 必须用 fileURLToPath：URL.pathname 对非 ASCII 路径是百分号编码的（路径里有中文会 ENOENT）
export const CLIENT = process.env.BTKB_CLIENT || fileURLToPath(new URL('../client.js', import.meta.url))

export function setupDom({ shadow = false, hostCss = '' } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true, url: 'http://localhost/',
  })
  const { window } = dom
  global.window = window
  global.document = window.document
  try { Object.defineProperty(global, 'navigator', { value: window.navigator, configurable: true }) } catch {}
  global.HTMLElement = window.HTMLElement
  global.Node = window.Node
  global.Element = window.Element
  global.Event = window.Event
  global.MouseEvent = window.MouseEvent
  global.KeyboardEvent = window.KeyboardEvent
  global.InputEvent = window.InputEvent
  global.getSelection = () => window.getSelection()
  global.requestAnimationFrame = (fn) => setTimeout(fn, 0)
  global.cancelAnimationFrame = (id) => clearTimeout(id)

  if (hostCss) {
    const st = window.document.createElement('style')
    st.textContent = hostCss
    window.document.head.appendChild(st)
  }

  const container = window.document.createElement('div')
  if (shadow) {
    const host = window.document.createElement('div')
    window.document.body.appendChild(host)
    const sh = host.attachShadow({ mode: 'open' })
    sh.appendChild(container)
    container.__shadow = sh
  } else {
    window.document.body.appendChild(container)
  }
  return { window, container }
}

/** 加载 client.js（它自己导出 __BTKB_TEST__ 供测试用）。 */
export async function loadClient(window, container) {
  const React = (await import('react')).default
  const { createRoot } = await import('react-dom/client')
  const src = readFileSync(CLIENT, 'utf8')
  const reactShim = {
    createElement: React.createElement,
    // client.js 的 h 包装会用 cloneElement 补 key ⇒ 桩必须提供
    cloneElement: React.cloneElement,
    useState: React.useState, useCallback: React.useCallback,
    useEffect: React.useEffect, useRef: React.useRef, Fragment: React.Fragment,
  }
  window.__ModuleLoader__ = { load: (m) => { window.__mod = m } }
  const factory = new Function('require', 'window', 'document', src)
  factory((n) => { if (n === 'react') return reactShim; throw new Error('require ' + n) }, window, window.document)
  window.__mod.factory((n) => { if (n === 'react') return reactShim; throw new Error('require ' + n) })
  return { React, createRoot }
}

/** 模拟真实用户输入：React 19 的受控输入要绕过它自己的 value tracker。 */
export function typeInto(window, el, text) {
  const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
  setter.call(el, text)
  el.dispatchEvent(new window.Event('input', { bubbles: true }))
}

export function click(window, el) {
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }))
}

export function selectText(window, node, start, end) {
  const range = window.document.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)
  const sel = window.getSelection()
  sel.removeAllRanges()
  sel.addRange(range)
  return sel
}

/** 派发带 clientX 的鼠标事件（拖拽用；new Event() 不认 clientX）。 */
export function mouse(window, el, type, opts = {}) {
  const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, ...opts })
  el.dispatchEvent(ev)
  return ev
}
