/**
 * 冥滩终端 KB · LLM Wiki 关联层（llmwiki.js）
 *
 * LLM Wiki 是什么：不是某个产品，而是 Karpathy 的「LLM Wiki 模式」——
 *   LLM 持续维护一份编译出来的 wiki（不是每次提问都从原文 RAG），
 *   目录形状是：
 *     raw/   不可变的源材料
 *     wiki/  LLM 维护的知识页（按 topic 分子目录）+ index.md + log.md
 *
 * 关联长什么样（实测样例页 `examples/claude-code-statusline-landscape.md`）：
 *   知识页顶部的 blockquote 里带三个标记（**不是 frontmatter**）：
 *     > Sources: claude-pace project research, 2026-03-19; 2026-03-24
 *     > Raw: [raw/ai-coding-tools/2026-03-19-....md](../../raw/ai-coding-tools/....md)
 *     > Updated: 2026-03-24
 *   index 页是 markdown 表格，第一列是条目相对链接。
 *
 * 本层做什么：把这些「源 → 知识页 → 索引」的关联抽成机读结构，
 * 让知识库面板能回答「这条知识是从哪来的」「哪些源还没被编译」「索引漏了谁」。
 *
 * 口径纪律：
 *   - 只认上面三种标记（Raw/Sources/Updated），不猜、不按目录名硬套
 *   - `> Raw:` 指向的文件必须真实存在才算「已关联」；否则记为悬挂关联（单独计数）
 *   - index 页按「表格第一列是相对链接」识别；列出但文件不存在 ⇒ 索引悬挂
 *   - 一切统计带分母
 */

import { stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'

/** 标记的字段名（大小写不敏感）。 */
// 形式一：`> Raw: 值`；形式二：`> **Raw:** 值`（加粗标记，冒号在 ** 里面）
const RAW_RE = /^>\s*\*\*Raw:?\*\*:?\s*(.+)$|^\s*>\s*Raw\s*:\s*(.+)$/i
const SOURCES_RE = /^>\s*\*\*Sources?:?\*\*:?\s*(.+)$|^\s*>\s*Sources?\s*:\s*(.+)$/i
const UPDATED_RE = /^>\s*\*\*Updated:?\*\*:?\s*(.+)$|^\s*>\s*Updated\s*:\s*(.+)$/i

/** 剥离围栏代码块（``` 与 ~~~）与行内代码 —— 里面的「标记」是示例，不是真标记。 */
export function stripCode(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '')
}

/** 从 blockquote 里取字段值。 */
function field(text, re) {
  for (const line of text.split('\n')) {
    const m = line.match(re)
    if (m) return (m[1] || m[2] || '').trim()
  }
  return ''
}

/**
 * 抽一个知识页的 LLM Wiki 元数据。
 * @returns {null|{sources: string, rawPath: string|null, updated: string}}
 */
export function parseLlmWikiMeta(text) {
  if (!text) return null
  // ⚠ 必须先剥离代码块：**文档里引用示例时会把标记抄在围栏里**，
  //   不剥离就会把示例当成真的 wiki 页（实测：讲 LLM Wiki 的文档自己被认成了 wiki 页）。
  const body = stripCode(text)
  const raw = field(body, RAW_RE)
  const sources = field(body, SOURCES_RE)
  const updated = field(body, UPDATED_RE)
  // 三个标记一个都没有 ⇒ 不是 LLM Wiki 页（不硬套）
  if (!raw && !sources && !updated) return null
  let rawPath = null
  if (raw) {
    const m = raw.match(/\[[^\]]*\]\(([^)]+)\)/)
    rawPath = m ? m[1].trim() : raw.trim()
    // 纯文本路径（没写成链接）也接受
    if (!m && /^[\w./\- ]+\.md$/i.test(rawPath)) rawPath = rawPath
  }
  return { sources, rawPath, updated }
}

/** 抽 index 页表格里的条目链接（第一列）。 */
export function parseIndexEntries(text) {
  const out = []
  if (!text) return out
  for (const line of stripCode(text).split('\n')) {
    const t = line.trim()
    if (!t.startsWith('|')) continue
    // 跳过表头与分隔行
    if (/^\|[\s:-]+\|/.test(t)) continue
    if (/^\|\s*(Article|条目|文章|Title|标题)\s*\|/i.test(t)) continue
    const cells = t.split('|').slice(1, -1)
    if (!cells.length) continue
    const first = cells[0]
    const m = first.match(/\[([^\]]*)\]\(([^)]+)\)/)
    if (m) out.push({ title: m[1].trim(), path: m[2].trim() })
  }
  return out
}

/** 判断一个相对路径是不是 index 页（文件名 index.md / README.md / index.md 变体）。 */
export function isIndexPage(relPath) {
  const base = basename(relPath).toLowerCase()
  return base === 'index.md' || base === 'readme.md' || base === '_index.md'
}

/**
 * 建 LLM Wiki 关联图。
 *
 * @param {string} root 库源根
 * @param {Map<string,string>} contentOf id → 正文
 * @param {Set<string>} existingIds 库内真实存在的条目 id（用来判断悬��）
 * @returns 关联结构：pages（知识页）、sources（源）、indexes（索引页）、edges、stats
 */
export function buildLlmWikiGraph(root, contentOf, existingIds) {
  const pages = new Map()   // id → { id, sources, rawPath, rawId, updated, rawAlive }
  const sources = new Map() // 源 id → { id, linkedFrom: [] }
  const indexes = new Map() // index id → { id, entries: [{title, path, alive}] }
  const edges = []

  const resolveRel = (fromId, target) => {
    if (!target) return null
    const raw = target.split('#')[0].trim()
    if (!raw) return null
    if (/^https?:/i.test(raw)) return null
    // 相对该页所在目录
    const cand = [resolve(dirname(join(root, fromId)), raw), resolve(join(root, raw))]
    for (const c of cand) {
      const rel = relative(root, c).split(sep).join('/')
      if (!rel.startsWith('..')) return rel
    }
    return null
  }

  for (const [id, text] of contentOf) {
    const meta = parseLlmWikiMeta(text)
    if (meta) {
      const rawId = meta.rawPath ? resolveRel(id, meta.rawPath) : null
      const rawAlive = rawId ? existingIds.has(rawId) : false
      pages.set(id, {
        id,
        sources: meta.sources,
        rawPath: meta.rawPath,
        rawId,
        rawAlive,
        updated: meta.updated,
      })
      if (rawId) {
        if (!sources.has(rawId)) sources.set(rawId, { id: rawId, linkedFrom: [] })
        sources.get(rawId).linkedFrom.push(id)
        edges.push({ from: id, to: rawId, kind: 'llmwiki-raw', alive: rawAlive })
      }
    }
    if (isIndexPage(id)) {
      const entries = parseIndexEntries(text)
      if (entries.length) {
        indexes.set(id, {
          id,
          entries: entries.map(e => {
            const target = resolveRel(id, e.path)
            return { ...e, targetId: target, alive: target ? existingIds.has(target) : false }
          }),
        })
      }
    }
  }

  // 索引 → 条目 的边（只有真实存在的才算连上）
  for (const idx of indexes.values()) {
    for (const e of idx.entries) {
      if (e.targetId && e.alive) edges.push({ from: idx.id, to: e.targetId, kind: 'llmwiki-index' })
    }
  }

  // 源文件是不是「已被编译」的 wiki 页：sources 里指向 raw/ 的
  const rawSources = [...sources.values()].filter(s => s.id.startsWith('raw/') || /(^|\/)raw\//.test(s.id))

  // 索引完整性：列了但文件不存在 / 文件存在但索引没列
  const listed = new Set()
  for (const idx of indexes.values()) for (const e of idx.entries) if (e.targetId) listed.add(e.targetId)
  const indexedPages = [...pages.keys()].filter(p => listed.has(p))
  const unlistedPages = [...pages.keys()].filter(p => !listed.has(p))
  const danglingIndex = []
  for (const idx of indexes.values()) for (const e of idx.entries) if (!e.alive) danglingIndex.push({ index: idx.id, target: e.targetId || e.path, title: e.title })

  return {
    pages: [...pages.values()],
    sources: [...sources.values()],
    indexes: [...indexes.values()],
    edges,
    stats: {
      pages: pages.size,
      // 被引用到的源路径总数（**含指向不存在文件的** —— 悬挂关联本身是要报出来的）
      sources: sources.size,
      // 其中源文件真实存在的
      aliveSources: [...sources.values()].filter(s => existingIds.has(s.id)).length,
      // 指向不存在文件的源（悬挂关联）
      missingSources: [...sources.values()].filter(s => !existingIds.has(s.id)).length,
      rawSources: rawSources.length,
      indexes: indexes.size,
      edges: edges.length,
      // 分母：被 index 列出的 wiki 页 / 全部 wiki 页
      indexedPages: indexedPages.length,
      unlistedPages: unlistedPages.length,
      danglingIndex: danglingIndex.length,
      pagesWithRaw: [...pages.values()].filter(p => p.rawId).length,
      pagesWithSources: [...pages.values()].filter(p => p.sources).length,
      aliveRaw: [...pages.values()].filter(p => p.rawAlive).length,
    },
    danglingIndex,
    unlistedPages,
  }
}
