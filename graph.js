/**
 * 冥滩终端 KB · 知识图谱层（graph.js）
 *
 * 为什么单独一层：这个库的链接主语法**不是** [[wikilink]]（实测仅 30 个文件用），
 * 而是 Markdown 相对路径（实测 612 个文件用），加上 4010 个文件带 frontmatter。
 * 只认 wikilink 的图谱在这里几乎是空的 ⇒ 必须两种语法都收。
 *
 * 图谱产出（全部机读，UI 与 agent 工具共用）：
 *   nodes    条目节点（含域、标签、frontmatter 关键字段、度数）
 *   edges    边（source → target，kind 区分 wikilink / markdown / frontmatter 引用）
 *   orphans  无入边且无出边的条目（孤立点）
 *   hubs     度数最高的节点（枢纽）
 *   clusters 弱连通分量（社区）——按域聚合，另标注跨域连通
 *   stats    规模与口径统计（每种语法的贡献、覆盖率、悬挂边）
 *
 * 口径纪律：
 *   - 边只连「真实存在」的条目；指向不存在目标的是 dangling（单独计数，不进图）
 *   - frontmatter 里的 project_id / doc_class 等**作为属性**，不当作边（避免造出假的连接）
 *   - 一切统计都带分母，不写「命中 47 条」而写「47/612」
 */

import { stat } from 'node:fs/promises'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'

/** 参与图谱的扩展名。 */
const GRAPH_EXT = new Set(['.md', '.markdown', '.txt'])

/** frontmatter 里取作属性的键（不建边，只作标签/分组依据）。 */
const FM_ATTR_KEYS = ['project_id', 'doc_class', 'workpaper_type', 'status', 'schema']

/** 从 YAML frontmatter 里抠出 key: value（够用的浅解析，不引 YAML 依赖）。 */
export function parseFrontmatter(text) {
  if (!text.startsWith('---')) return {}
  const end = text.indexOf('\n---', 3)
  if (end === -1) return {}
  const block = text.slice(3, end)
  const out = {}
  for (const line of block.split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][\w-]*)\s*:\s*(.*)$/)
    if (!m) continue
    let v = m[2].trim()
    if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}

/** 抽 wikilink 目标。 */
export function parseWikiLinks(text) {
  const out = []
  const re = /\[\[([^\]]+)\]\]/g
  let m
  while ((m = re.exec(text))) {
    let t = m[1].trim().split('|')[0].trim().split('#')[0].trim()
    if (t) out.push(t)
  }
  return out
}

/** 抽 Markdown 相对链接目标（只收指向库内文件的，跳过外链与锚点）。 */
export function parseMarkdownLinks(text) {
  const out = []
  const re = /\]\(\s*([^)\s]+)/g
  let m
  while ((m = re.exec(text))) {
    const t = m[1].trim()
    if (!t) continue
    // 外链与纯锚点不是内部链接
    if (/^(https?:|mailto:|#)/i.test(t)) continue
    // 「/xxx.md」在 Obsidian 里是**库根绝对路径**，是合法内链（不能当外链丢掉）
    const isRootAbsolute = t.startsWith('/')
    const bare = t.split('#')[0].trim()
    if (!bare) continue
    // 没扩展名又没斜杠的（如 [x](foo)）不是文件链接
    if (!isRootAbsolute && !/\.[A-Za-z0-9]{1,8}$/.test(bare) && !bare.includes('/')) continue
    out.push(isRootAbsolute ? bare.slice(1) : bare)
  }
  return out
}

/** 标签：frontmatter 的 tags + 正文里的 #标签。 */
export function parseTags(text, fm) {
  const tags = new Set()
  if (fm.tags) {
    const raw = String(fm.tags).replace(/^\[|\]$/g, '')
    for (const t of raw.split(/[,\s]+/)) {
      const clean = t.trim().replace(/^#/, '')
      if (clean) tags.add(clean)
    }
  }
  const re = /(?:^|\s)#([A-Za-z0-9\u4e00-\u9fff_\-/]+)/g
  let m
  for (const line of text.split('\n')) {
    if (line.trim().startsWith('```')) continue
    while ((m = re.exec(line))) tags.add(m[1])
  }
  return [...tags]
}

/**
 * 这个 wikilink 目标是不是「真链接」？
 * 排除正文里当术语讲的字面量，例如「`[[wikilink]]`」「`[[wikilink|别名]]`」——
 * 它们长得像链接但不是链接（实测库里这类占 59560 个，不排除会把图谱彻底污染）。
 */
const NOT_A_LINK = new Set(['wikilink', 'wikilinks', 'link', 'links', 'note', 'notes', 'file', 'files', 'tag', 'tags', 'todo', 'image', 'embed', 'canvas'])

/**
 * 本库特有的「伪链接」形态：
 *   · M3 锚点标记 `[[段落 204]]` / `[[段落 3(fallback)]]` —— 指向提取文本里的段落，
 *     不是条目之间的链接。实测模型产出的提取文本里，一个文件能有 4808 个这种标记。
 *   · 目录/状态类占位 `[[ :space: ]]`、`[[todo]]` 之类。
 */
const NON_LINK_PATTERNS = [
  /^段落\s*\d+/,          // M3 段落锚点
  /^段落/,
  /^table\s*\d+/i,
  /^figure\s*\d+/i,
]

function isRealTarget(t) {
  const s = String(t || '').trim()
  if (!s) return false
  if (NOT_A_LINK.has(s.toLowerCase())) return false
  for (const re of NON_LINK_PATTERNS) if (re.test(s)) return false
  // 全是符号/标点的（如 ":space:"）不是链接
  if (!/[\w\u4e00-\u9fff]/.test(s)) return false
  return true
}

/** 路径是否存在（用于区分「指向非笔记文件」与「真断链」）。 */
const diskCache = new Map()
async function existsOnDisk(p) {
  if (diskCache.has(p)) return diskCache.get(p)
  let ok = false
  try { const st = await stat(p); ok = st.isFile() || st.isDirectory() } catch { ok = false }
  diskCache.set(p, ok)
  return ok
}

/** 目标名归一：去掉扩展名与首尾空白，转小写。 */
function norm(base) {
  const b = String(base || '').trim()
  if (!b) return ''
  const noExt = b.replace(/\.(md|markdown|txt|html|json|ya?ml)$/i, '')
  return noExt.toLowerCase()
}

/**
 * 建图。
 * @param {string} root 库源根
 * @param {string[]} fileIds 参与图谱的条目相对路径（已按扫描范围过滤）
 * @param {Map<string, string>} contentOf id → 正文内容
 * @returns 图谱对象
 */
export async function buildGraph(root, fileIds, contentOf) {
  const ids = new Set(fileIds)
  // basename → 多个 id（同名多份时，边只连到「最合适」的那份：同目录优先，其次最短路径）
  const byBase = new Map()
  for (const id of ids) {
    const b = norm(basename(id))
    if (!b) continue
    if (!byBase.has(b)) byBase.set(b, [])
    byBase.get(b).push(id)
  }
  const pickTarget = (base, fromId) => {
    const list = byBase.get(norm(base))
    if (!list || list.length === 0) return null
    if (list.length === 1) return list[0]
    // 同目录优先：比较「目录部分」而不是整串（fromId='dup/src.md' 与 'dup/t.md' 同目录 ⇒ 命中）
    const fromDir = dirname(fromId)
    const sameDir = list.find(x => dirname(x) === fromDir)
    if (sameDir) return sameDir
    return list.slice().sort((a, b) => a.length - b.length)[0]
  }

  const nodes = new Map()
  const edges = []
  const dangling = []
  const nonNoteLinks = []
  let wikiEdges = 0, mdEdges = 0

  for (const id of ids) {
    const raw = contentOf.get(id)
    if (raw === undefined) continue
    const fm = parseFrontmatter(raw)
    const tags = parseTags(raw, fm)
    nodes.set(id, {
      id,
      domain: id.includes('/') ? id.split('/')[0] : '__root__',
      title: fm.title || basename(id).replace(/\.[^.]+$/, ''),
      tags,
      frontmatter: Object.fromEntries(FM_ATTR_KEYS.filter(k => fm[k] !== undefined).map(k => [k, fm[k]])),
      out: 0, in: 0, degree: 0,
    })
  }

  const addEdge = (fromId, targetId, kind) => {
    if (!targetId || !nodes.has(targetId)) return
    if (fromId === targetId) return
    // 同一对节点只留一条边：两种语法指向同一目标时不算两条关系（否则度数虚高、枢纽失真）
    const existing = edges.find(e => e.from === fromId && e.to === targetId)
    if (existing) {
      // 两种语法指向同一目标 ⇒ 该关系被写了两遍（记为 dual，统计里单列）
      if (existing.kind !== kind) existing.kind = 'dual'
      return
    }
    edges.push({ from: fromId, to: targetId, kind })
    nodes.get(fromId).out++
    nodes.get(targetId).in++
    // degree = 不同邻居数（out+in 的去重），不是边数 ⇒ 双向关系算 1 度，不是 2 度
    nodes.get(fromId).degree = new Set([
      ...edges.filter(e => e.from === fromId).map(e => e.to),
      ...edges.filter(e => e.to === fromId).map(e => e.from),
    ]).size
    nodes.get(targetId).degree = new Set([
      ...edges.filter(e => e.from === targetId).map(e => e.to),
      ...edges.filter(e => e.to === targetId).map(e => e.from),
    ]).size
  }

  for (const id of ids) {
    const raw = contentOf.get(id)
    if (raw === undefined) continue
    // 去掉代码块与行内代码：示例/术语里的 `[[xxx]]` 不是链接
    // （实测：只去围栏代码块时，模型产出里 38893 条行内代码里的「[[段落 204]]」全被当成死链）
    const body = raw
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`[^`\n]*`/g, '')

    for (const t of parseWikiLinks(body)) {
      // `[[wikilink]]` 这类**字面量**（出现在正文里当术语讲）不是链接 ⇒ 排除
      if (!isRealTarget(t)) continue
      const target = pickTarget(t, id)
      if (target) { addEdge(id, target, 'wikilink'); wikiEdges++ }
      else addDangling(dangling, id, t, 'wikilink')
    }
    for (const t of parseMarkdownLinks(body)) {
      // Obsidian 的 markdown 链接解析顺序（实测对齐）：
      //   ① 含 '/' 的路径：先按**文件所在目录**，再按**库根**；
      //      以 '/' 开头的是**库根绝对路径**。
      //   ② 不含 '/' 的**裸文件名**：先按文件所在目录，再做**全库同名查找**
      //      （Obsidian 的 shortest-path 行为）—— 只试前两者会漏掉大量真实链接。
      // 解析出候选绝对路径（按 Obsidian 顺序：文件所在目录 → 库根）
      const cands = []
      if (t.includes('/')) {
        cands.push(resolve(dirname(join(root, id)), t), resolve(join(root, t)))
      } else {
        cands.push(resolve(dirname(join(root, id)), t))
      }
      let target = null
      let nonNote = null
      for (const c of cands) {
        const rel = relative(root, c).split(sep).join('/')
        if (rel.startsWith('..')) continue            // 指向库外 ⇒ 不算库内链接
        if (ids.has(rel)) { target = rel; break }
        if (!nonNote && existsOnDisk(c)) nonNote = rel // 指向非笔记文件（.txt/.json/.xlsx…）
      }
      if (!target && !t.includes('/')) {
        // 全库同名查找（Obsidian shortest-path）
        const cand = byBase.get(norm(t))
        if (cand && cand.length) {
          const fromDir = dirname(id)
          target = cand.find(x => dirname(x) === fromDir) || cand.slice().sort((a, b) => a.length - b.length)[0]
        }
      }
      if (target) { addEdge(id, target, 'markdown'); mdEdges++ }
      else if (nonNote) { nonNoteLinks.push({ from: id, target: t, file: nonNote }) }
      else addDangling(dangling, id, t, 'markdown')
    }
  }

  // 孤立点：既无入边也无出边（**悬挂出边不算有连接** —— 指向不存在目标的条目没有真实关系）
  const connected = new Set()
  for (const e of edges) { connected.add(e.from); connected.add(e.to) }
  const orphans = [...nodes.keys()].filter(id => !connected.has(id))

  // 枢纽：度数最高
  const hubs = [...nodes.values()].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id)).slice(0, 20)
    .map(n => ({ id: n.id, degree: n.degree, in: n.in, out: n.out, domain: n.domain }))

  // 弱连通分量（并查集）
  const parent = new Map([...nodes.keys()].map(id => [id, id]))
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) } return x }
  const union = (a, b) => { const ra = find(a); const rb = find(b); if (ra !== rb) parent.set(ra, rb) }
  for (const e of edges) union(e.from, e.to)
  const compMap = new Map()
  for (const id of nodes.keys()) {
    const r = find(id)
    if (!compMap.has(r)) compMap.set(r, [])
    compMap.get(r).push(id)
  }
  const clusters = [...compMap.entries()]
    .map(([rootId, members]) => ({
      id: rootId,
      size: members.length,
      domains: [...new Set(members.map(m => nodes.get(m).domain))],
      members: members.length > 40 ? members.slice(0, 40) : members,
      truncated: members.length > 40,
    }))
    .sort((a, b) => b.size - a.size)

  // 跨域连通：有边连到别的域的条目数
  let crossDomainNodes = 0
  for (const n of nodes.values()) {
    if (n.out > 0 || n.in > 0) {
      const sameDomain = edges.filter(e => e.from === n.id && nodes.get(e.to).domain === n.domain).length
      const total = n.out + n.in
      if (total - sameDomain > 0) crossDomainNodes++
    }
  }

  const byDomain = new Map()
  for (const n of nodes.values()) {
    if (!byDomain.has(n.domain)) byDomain.set(n.domain, { domain: n.domain, nodes: 0, edges: 0 })
    byDomain.get(n.domain).nodes++
  }
  for (const e of edges) {
    const d = nodes.get(e.from).domain
    if (byDomain.has(d)) byDomain.get(d).edges++
  }

  return {
    nodes: [...nodes.values()],
    nodeIndex: nodes,
    edges,
    orphans,
    hubs,
    clusters,
    dangling,
    nonNoteLinks,
    stats: {
      nodes: nodes.size,
      edges: edges.length,
      byKind: {
        wikilink: edges.filter(e => e.kind === 'wikilink').length,
        markdown: edges.filter(e => e.kind === 'markdown').length,
        // 两种语法都指向同一目标 ⇒ 该关系被写了两遍（单列，不摊进上面两项）
        dual: edges.filter(e => e.kind === 'dual').length,
      },
      // 口径都带分母
      wikilinkCoverage: { withLinks: nodes.size ? countWithKind(nodes, edges, 'wikilink') : 0, total: nodes.size },
      markdownCoverage: { withLinks: nodes.size ? countWithKind(nodes, edges, 'markdown') : 0, total: nodes.size },
      dangling: dangling.length,
      // 指向非笔记文件且文件确实存在（Obsidian 视为外部文件链接，不算断链，也不进图）
      nonNoteLinks: nonNoteLinks.length,
      orphans: orphans.length,
      clusters: clusters.length,
      crossDomainNodes,
      domains: [...byDomain.values()].sort((a, b) => b.nodes - a.nodes),
    },
  }
}

/** 悬挂边登记：同一文件里同一目标只留一条，但记出现次数（原文可能写了很多遍）。 */
function addDangling(list, from, target, kind) {
  const hit = list.find(d => d.from === from && d.target === target && d.kind === kind)
  if (hit) { hit.occurrences++; return }
  list.push({ from, target, kind, occurrences: 1 })
}

function countWithKind(nodes, edges, kind) {
  const s = new Set()
  for (const e of edges) if (e.kind === kind) { s.add(e.from); s.add(e.to) }
  return s.size
}

/**
 * 导出为 Obsidian JSON Canvas（.canvas）—— Obsidian 原生可编辑的画布。
 *
 * 为什么值得做：图谱最自然的下游不是「看一眼」，而是「拿着去改」。
 * .canvas 是 Obsidian 官方格式（https://jsoncanvas.org/），
 * 节点用 file 类型指向真实条目，Obsidian 打开即是一张可拖拽的思维导图。
 *
 * 坐标：力导向布局的结果（调用方给 positions）→ 无位置时按域分列摆开。
 */
export function buildCanvas(graph, positions, root) {
  const nodes = []
  const edges = []
  const pos = positions || new Map()
  // 域分列：无布局时按域排成网格
  const domains = [...new Set(graph.nodes.map(n => n.domain))]
  const dIndex = new Map(domains.map((d, i) => [d, i]))
  let i = 0
  for (const n of graph.nodes) {
    const p = pos.get(n.id)
    const col = dIndex.get(n.domain) ?? 0
    nodes.push({
      id: hex16(i++),
      type: 'file',
      file: n.id,
      x: p ? Math.round(p.x) : col * 320,
      y: p ? Math.round(p.y) : (graph.nodes.indexOf(n) % 8) * 160,
      width: 280,
      height: 120,
      ...(n.degree >= 3 ? { color: '2' } : {}),
    })
  }
  const idOf = new Map(graph.nodes.map((n, k) => [n.id, hex16(k)]))
  let ei = 0
  for (const e of graph.edges) {
    const from = idOf.get(e.from)
    const to = idOf.get(e.to)
    if (!from || !to) continue
    edges.push({ id: hex16(0x40000000 + ei++), fromNode: from, toNode: to })
  }
  return { nodes, edges }
}

/** 16 位十六进制 id（JSON Canvas 规范要求）。 */
function hex16(n) {
  return n.toString(16).padStart(16, '0').slice(-16)
}

/**
 * 力导向布局（ Fruchterman–Reingold 简化版 + 空间网格加速斥力）。
 *
 * 为什么用空间网格：朴素斥力是 O(n²)，本库条目上万 ⇒ 必须把「远处的点」忽略掉。
 * 网格把平面切成格子，只与邻格及次邻格的点算斥力 ⇒ 近似 O(n·k)。
 *
 * @param {object} graph buildGraph 的产物
 * @param {string[]} subsetIds 要布局的节点 id（不传则全量；建议只布局要显示的那部分）
 * @param {object} opts { width, height, iterations }
 * @returns Map<id, {x,y}> 像素坐标
 */
export function layoutGraph(graph, subsetIds, opts = {}) {
  const width = opts.width || 1200
  const height = opts.height || 800
  const iterations = opts.iterations || 220
  const ids = (subsetIds || graph.nodes.map(n => n.id)).filter(id => graph.nodeIndex && graph.nodeIndex.has(id))
  const n = ids.length
  const pos = new Map()
  if (n === 0) return pos

  const index = new Map(ids.map((id, i) => [id, i]))
  const adj = new Map(ids.map(id => [id, []]))
  for (const e of graph.edges) {
    if (index.has(e.from) && index.has(e.to)) {
      adj.get(e.from).push(e.to)
      adj.get(e.to).push(e.from)
    }
  }

  // 初始位置：度大的排内圈，避免「一开始全叠在圆周上」
  const ordered = ids.slice().sort((a, b) => (graph.nodeIndex.get(b).degree) - (graph.nodeIndex.get(a).degree))
  const R = Math.min(width, height) * 0.42
  ordered.forEach((id, i) => {
    const a = (i / ordered.length) * Math.PI * 2
    const r = R * Math.sqrt((i + 0.5) / ordered.length)
    pos.set(id, { x: width / 2 + Math.cos(a) * r, y: height / 2 + Math.sin(a) * r })
  })

  const area = width * height
  const k = Math.sqrt(area / n) * 0.72
  let temp = Math.min(width, height) * 0.12
  const disp = new Map(ids.map(id => [id, { x: 0, y: 0 }]))

  for (let it = 0; it < iterations; it++) {
    // ── 斥力（空间网格：只与邻格算）──
    const cell = Math.max(k, 24)
    const grid = new Map()
    ids.forEach((id, i) => {
      const p = pos.get(id)
      const key = `${Math.floor(p.x / cell)}:${Math.floor(p.y / cell)}`
      if (!grid.has(key)) grid.set(key, [])
      grid.get(key).push(i)
    })
    disp.forEach(d => { d.x = 0; d.y = 0 })
    for (const [key, cellItems] of grid) {
      const [cx, cy] = key.split(':').map(Number)
      const near = []
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        const g = grid.get(`${cx + dx}:${cy + dy}`)
        if (g) near.push(...g)
      }
      for (const i of cellItems) {
        const a = pos.get(ids[i])
        for (const j of near) {
          if (i === j) continue
          const b = pos.get(ids[j])
          let dx = a.x - b.x, dy = a.y - b.y
          let d2 = dx * dx + dy * dy
          if (d2 === 0) { dx = (Math.random() - 0.5) * 0.1; dy = (Math.random() - 0.5) * 0.1; d2 = dx * dx + dy * dy }
          const f = (k * k) / d2
          const d = disp.get(ids[i])
          const dist = Math.sqrt(d2)
          d.x += (dx / dist) * f
          d.y += (dy / dist) * f
        }
      }
    }
    // ── 引力（只对有连接的邻居）──
    for (const e of graph.edges) {
      if (!index.has(e.from) || !index.has(e.to)) continue
      const a = pos.get(e.from), b = pos.get(e.to)
      const dx = a.x - b.x, dy = a.y - b.y
      const dist = Math.max(0.01, Math.sqrt(dx * dx + dy * dy))
      const f = (dist * dist) / k * 0.6
      const da = disp.get(e.from), db = disp.get(e.to)
      da.x -= (dx / dist) * f; da.y -= (dy / dist) * f
      db.x += (dx / dist) * f; db.y += (dy / dist) * f
    }
    // ── 移动（带温度退火）──
    for (const id of ids) {
      const p = pos.get(id), d = disp.get(id)
      const len = Math.max(0.01, Math.sqrt(d.x * d.x + d.y * d.y))
      const lim = Math.min(len, temp)
      p.x = Math.max(0, Math.min(width, p.x + (d.x / len) * lim))
      p.y = Math.max(0, Math.min(height, p.y + (d.y / len) * lim))
    }
    temp = Math.max(0.5, temp * 0.98)
  }
  return pos
}
