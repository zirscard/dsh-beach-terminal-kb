/**
 * 冥滩终端 · 记忆引擎（Memory engine）—— Host half 的纯函数层。
 *
 * 把 Claude 的四层记忆模型落到插件目录（不是库源，库源始终只读）：
 *
 *   转录层  DSH 会话转录（只读，从 ~/.dsh/sessions 读）
 *   笔记层  .kb-memory.json 里的 notes（agent 写的要点，一条一笔记）
 *   表示层  （P1 预留：wiki 主题页）
 *   注入层  MEMORY.md（从 active 笔记派生的索引，≤200 行 / 25KB）
 *
 * dreaming = 离线整合（参照 agentdream / Anthropic Dreams 的形状，零 LLM、确定性）：
 *   load(只读) → consolidate（合并重复/替换过期/立场反转）→ verify（拿转录对账，带引文）
 *              → insights（浮现跨会话规律）→ 写 staged job + report
 *
 * 铁律：
 *   - 绝不改输入库：dream 产出的是 staged operations，accept 前先备份原 store。
 *   - dry-run 默认：只有显式 accept 才落盘。
 *   - 每条记忆必须带 source 与时间戳；无 source 不写入。
 *   - 确定性：相同输入必得相同输出（operation id 是内容哈希，跨次重跑稳定）。
 */

import { readFile, writeFile, mkdir, readdir, stat, unlink } from 'node:fs/promises'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import zlib from 'node:zlib'

let PLUGIN_DIR
try { PLUGIN_DIR = dirname(fileURLToPath(import.meta.url)) } catch { PLUGIN_DIR = process.cwd() }

/**
 * 状态文件目录覆盖（测试用）—— 与 index.js 同口径：
 * 设 BTBK_STATE_DIR 就把记忆文件挪到别处，测试不会覆盖用户的真实记忆库。
 */
const STATE_DIR = process.env.BTBK_STATE_DIR ? resolve(process.env.BTBK_STATE_DIR) : PLUGIN_DIR

const MEMORY_FILE = join(STATE_DIR, '.kb-memory.json')
const DREAMS_DIR = join(STATE_DIR, '.kb-dreams')
const BACKUP_DIR = join(STATE_DIR, '.kb-memory-backup')

/** 注入层索引上限：前 200 行或前 25KB，先到者为准（Claude Code auto memory 的硬上限）。 */
export const INJECTED_LINE_CAP = 200
export const INJECTED_BYTE_CAP = 25 * 1024

/** 笔记类型（Claude Code 的 type 枚举）。 */
export const NOTE_TYPES = ['user', 'feedback', 'project', 'reference']
/** 来源种类（封闭集合，模型不能伪造来源）。 */
export const SOURCE_KINDS = ['user', 'doc', 'tool_output', 'prior_session', 'agent_inference']

// ---------------------------------------------------------------------------
// store：.kb-memory.json
// ---------------------------------------------------------------------------

function emptyStore() {
  return { version: 1, notes: [] }
}

export function loadStore() {
  if (!existsSync(MEMORY_FILE)) return emptyStore()
  try {
    const parsed = JSON.parse(readFileSync(MEMORY_FILE, 'utf8'))
    if (parsed && Array.isArray(parsed.notes)) {
      return { version: 1, notes: parsed.notes.filter(n => n && typeof n.id === 'string') }
    }
    return emptyStore()
  } catch {
    return emptyStore()
  }
}

function saveStore(store) {
  writeFileSync(MEMORY_FILE, JSON.stringify({ version: 1, notes: store.notes || [] }, null, 2))
}

function backupStore() {
  mkdir(BACKUP_DIR, { recursive: true }).catch(() => {})
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = join(BACKUP_DIR, `memory-${stamp}.json`)
  try {
    writeFileSync(backup, readFileSync(MEMORY_FILE, 'utf8'))
    return backup
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function nowIso() {
  return new Date().toISOString()
}

function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, 12)
}

/** 分词：拉丁词 + CJK 单字与 2-gram（中文没有空格，靠 2-gram 提高召回）。 */
function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const latin = s.match(/[a-z0-9][a-z0-9_-]{1,}/g) || []
  const cjk = s.match(/[\u4e00-\u9fa5]/g) || []
  const grams = []
  for (let i = 0; i + 2 <= cjk.length; i += 1) grams.push(cjk.slice(i, i + 2).join(''))
  return new Set([...latin, ...cjk, ...grams])
}

function jaccard(a, b) {
  const A = tokenize(a)
  const B = tokenize(b)
  if (!A.size || !B.size) return 0
  let inter = 0
  for (const t of A) if (B.has(t)) inter += 1
  const union = A.size + B.size - inter
  return union ? inter / union : 0
}

/** 从 content 数组提取纯文本（过滤 reasoning，只留 text）。 */
function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter(part => part && typeof part.text === 'string' && part.type !== 'reasoning')
    .map(part => part.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 归一化标题 → 主题键（去日期/编号/停用词）。 */
function subjectOf(note) {
  const t = String(note.title || '').toLowerCase().replace(/\s+/g, ' ').trim()
  return t.replace(/\b\d{4}-\d{2}-\d{2}\b/g, '').replace(/[()（）\[\]【】]/g, ' ').replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// 笔记 CRUD
// ---------------------------------------------------------------------------

export function listNotes(library, filters = {}) {
  let notes = loadStore().notes
  if (library) notes = notes.filter(n => n.library === library)
  if (filters.type) notes = notes.filter(n => n.type === filters.type)
  if (filters.status) notes = notes.filter(n => n.status === filters.status)
  if (filters.query) {
    const q = filters.query.toLowerCase()
    notes = notes.filter(n => (n.title + ' ' + n.text).toLowerCase().includes(q))
  }
  notes.sort((a, b) => (b.importance || 0) - (a.importance || 0))
  return notes
}

export function getNote(library, id) {
  const note = loadStore().notes.find(n => n.id === id)
  if (!note) return null
  if (library && note.library !== library) return null
  return note
}

export function writeNote(library, input) {
  const title = String(input.title || '').trim()
  const text = String(input.text || '').trim()
  if (!library) throw new Error('library is required (kbRoot must be set)')
  if (!title) throw new Error('title is required')
  if (!text) throw new Error('text is required')
  if (!input.source) throw new Error('source is required (a memory without source is not admitted)')
  const type = NOTE_TYPES.includes(input.type) ? input.type : 'project'
  const sourceKind = SOURCE_KINDS.includes(input.sourceKind) ? input.sourceKind : 'agent_inference'

  const store = loadStore()
  const existing = input.id ? store.notes.find(n => n.id === input.id) : null
  const importance = clampInt(input.importance, 5, 1, 10)
  const confidence = clampNum(input.confidence, 0.8, 0, 1)

  if (existing) {
    // 更新：只在真变更时刷新 modified（刷新时间戳会让注入缓存失效，别当心跳用）。
    if (existing.title === title && existing.text === text) return existing
    existing.title = title
    existing.text = text
    existing.type = type
    existing.source = input.source
    existing.sourceKind = sourceKind
    existing.confidence = confidence
    existing.importance = importance
    existing.tags = Array.isArray(input.tags) ? input.tags.map(String).slice(0, 12) : existing.tags
    existing.modified = nowIso()
    saveStore(store)
    return existing
  }

  const note = {
    id: input.id || `mem-${Date.now()}-${randomUUID().slice(0, 6)}`,
    type,
    title,
    text,
    source: input.source,
    sourceKind,
    confidence,
    importance,
    status: 'active',
    supersedes: [],
    supersededBy: null,
    tags: Array.isArray(input.tags) ? input.tags.map(String).slice(0, 12) : [],
    library,
    created: nowIso(),
    modified: nowIso(),
  }
  store.notes.push(note)
  saveStore(store)
  return note
}

export function forgetNote(library, id) {
  const store = loadStore()
  const idx = store.notes.findIndex(n => n.id === id && (!library || n.library === library))
  if (idx === -1) return false
  store.notes.splice(idx, 1)
  saveStore(store)
  return true
}

function clampInt(v, dflt, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.round(n)))
}
function clampNum(v, dflt, min, max) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, n))
}

// ---------------------------------------------------------------------------
// 注入层：MEMORY.md（派生物，可从 notes 重建）
// ---------------------------------------------------------------------------

export function buildInjected(notes) {
  const active = notes
    .filter(n => n.status === 'active')
    .sort((a, b) => (b.importance || 0) - (a.importance || 0) || String(b.modified).localeCompare(String(a.modified)))
  const lines = ['# MEMORY', '', '> 注入层索引（dreaming 派生物）：一条一行；正文在笔记里按需取。']
  let bytes = Buffer.byteLength(lines.join('\n'))
  let count = 0
  const included = []
  for (const n of active) {
    const line = `- [${n.type}] ${n.title} — ${firstSentence(n.text)}`
    const nextBytes = bytes + Buffer.byteLength(line) + 1
    if (count >= INJECTED_LINE_CAP || nextBytes > INJECTED_BYTE_CAP) break
    lines.push(line)
    included.push(n.id)
    bytes = nextBytes
    count += 1
  }
  return {
    text: lines.join('\n'),
    included,
    total: active.length,
    lines: count,
    bytes,
    truncated: count < active.length,
  }
}

function firstSentence(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  const cut = s.search(/[。！？!?]/)
  return cut === -1 ? s.slice(0, 80) : s.slice(0, cut + 1).slice(0, 80)
}

// ---------------------------------------------------------------------------
// 转录层：读 DSH 会话（session.v4.jsonl.zstd，多帧 zstd）
// 复用 dsh-relationship-graph/session-index.js 的解帧口径。
// ---------------------------------------------------------------------------

function decompressAll(buffer) {
  const parts = []
  let offset = 0
  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  while (offset < buffer.length) {
    let frame
    try { frame = zlib.zstdDecompressSync(buffer.subarray(offset)) } catch { break }
    parts.push(frame)
    let next = offset + 1
    while (next < buffer.length - 4) {
      if (buffer[next] === MAGIC[0] && buffer[next + 1] === MAGIC[1] && buffer[next + 2] === MAGIC[2] && buffer[next + 3] === MAGIC[3]) break
      next += 1
    }
    if (next >= buffer.length - 4) break
    offset = next
  }
  return parts.length ? Buffer.concat(parts) : Buffer.alloc(0)
}

/** 快速读会话 header（只解压首个 zstd 帧）：拿 cwd，避免解压无关工作区的全部会话。 */
function readHeaderFast(buffer) {
  try {
    const first = zlib.zstdDecompressSync(buffer)
    const line = first.toString('utf8').split('\n', 1)[0]
    const rec = JSON.parse(line)
    return rec && rec.type === 'session' ? rec : null
  } catch {
    return null
  }
}

/** 会话目录里的 transcript 文件：user 发言 + assistant 文本（reasoning 不采，避免噪声）。 */
export async function loadTranscripts(root, opts = {}) {
  const home = opts.home || process.env.HOME || '/tmp'
  const sessionsRoot = resolve(home, '.dsh', 'sessions')
  if (!existsSync(sessionsRoot)) return []
  const limit = clampInt(opts.limit, 30, 1, 200)
  const maxBytes = opts.maxBytes || 4 * 1024 * 1024 // 跳过超大归档

  const out = []
  let workspaces = []
  try { workspaces = await readdir(sessionsRoot, { withFileTypes: true }) } catch { return [] }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsDir = resolve(sessionsRoot, ws.name)
    let sessions = []
    try { sessions = await readdir(wsDir, { withFileTypes: true }) } catch { continue }
    for (const sess of sessions) {
      if (!sess.isDirectory()) continue
      const file = resolve(wsDir, sess.name, 'session.v4.jsonl.zstd')
      if (!existsSync(file)) continue
      let info = null
      try { info = await stat(file) } catch { continue }
      if (info.size > maxBytes) continue
      let raw
      try { raw = await readFile(file) } catch { continue }
      // 快速路径：只解压首帧读 cwd，不匹配就跳过（避免解压 900+ 个无关会话）。
      const header = readHeaderFast(raw)
      if (!header) continue
      if (root && header.cwd && !isWithinRoot(header.cwd, root)) continue
      const text = decompressAll(raw).toString('utf8')
      if (!text) continue
      const transcript = parseTranscript(text, root, file)
      if (!transcript) continue
      out.push(transcript)
    }
  }
  out.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
  return out.slice(0, limit)
}

/**
 * 把一条 session.v4.jsonl 解析成 { sessionId, cwd, title, updatedAt, turns:[{role,text}] }。
 * 只收 user 与 assistant 的文本（verify 对账的最小语料）；tool 结果、system 注入不进 turns。
 */
function parseTranscript(text, root, file) {
  const lines = text.split('\n')
  let header = null
  let title = ''
  const turns = []
  for (const line of lines) {
    if (!line) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (!header) {
      if (rec.type === 'session') {
        header = rec
        if (root && rec.cwd && !isWithinRoot(rec.cwd, root)) return null
      }
      continue
    }
    if (rec.type === 'session/title' && rec.data && rec.data.title && !title) {
      if (rec.data.source && rec.data.source.kind === 'user') title = String(rec.data.title)
      else if (!title) title = String(rec.data.title)
    } else if (rec.type === 'user/message') {
      const body = textOf(rec.data && rec.data.content)
      if (body && !isRuntimeInjection(body)) turns.push({ role: 'user', text: body })
    } else if (rec.type === 'assistant/message') {
      const body = textOf(rec.data && rec.data.message && rec.data.message.content)
      if (body) turns.push({ role: 'assistant', text: body })
    }
  }
  if (!header) return null
  return {
    sessionId: header.id || '',
    cwd: header.cwd || '',
    title,
    updatedAt: header.createdAt || 0,
    file,
    turns,
  }
}

function isWithinRoot(cwd, root) {
  const r = resolve(String(root))
  const c = resolve(String(cwd))
  return c === r || c.startsWith(r.endsWith('/') ? r : r + '/')
}

function isRuntimeInjection(text) {
  const t = text.trim()
  if (!t) return true
  return /^(Current runtime context|Current DSH file policy|<system-reminder>|\[model changed:|The following skills are available|You are an AI agent powered by)/.test(t)
}

// ---------------------------------------------------------------------------
// dreaming
// ---------------------------------------------------------------------------

const GENERIC_TOKENS = new Set(['项目', '模块', '工作', '插件', '文件', '问题', '数据', '需要', '使用', '进行', '这个', '那个', '记忆', '记忆系统', '看板', '系统', '实现', '方式', '内容'])

function subjectTokens(note) {
  const tokens = [...tokenize(note.title)]
    .filter(t => t.length >= 2 && !GENERIC_TOKENS.has(t))
    .slice(0, 6)
  return tokens
}

/** 生成稳定的 operation id（内容哈希，跨次重跑不变）。 */
function opId(type, payload) {
  return `${type}-${sha1(JSON.stringify(payload))}`
}

/**
 * 跑一次 dream（dry-run）：返回 job { id, createdAt, library, operations, stats }。
 * 不落盘，不修改 store。accept 才应用。
 */
export async function dream(options = {}) {
  const library = options.library || ''
  const store = loadStore()
  const notes = library ? store.notes.filter(n => n.library === library) : store.notes
  const active = notes.filter(n => n.status === 'active')
  const operations = []

  // 1) consolidate：合并重复（近重复笔记 Jaccard 阈值）
  mergeDuplicates(active, operations)
  // 2) consolidate：替换过期 / 立场反转（同主题、新值胜）
  replaceStale(active, operations)
  // 3) verify：拿转录对账（有转录源才做；没转录源则跳过并计数）
  let transcriptCount = 0
  if (options.transcripts !== false) {
    const transcripts = options.transcripts || await loadTranscripts(library, { limit: options.maxSessions || 30 })
    transcriptCount = transcripts.length
    verifyAgainstTranscripts(active, transcripts, operations)
  }
  // 4) insights：跨会话/跨笔记浮现的规律
  recurringSubjects(active, operations)

  // 去重（同一 note 可能同时命中 merge 与 replace）：按 operation id 去重，且每个 note 只被一个破坏性 op 引用为 primary。
  const deduped = dedupeOps(operations, active)

  const stats = {
    merged: countOf(deduped, 'merge'),
    replaced: countOf(deduped, 'replace'),
    corrected: countOf(deduped, 'correct'),
    insights: countOf(deduped, 'insight'),
    total: deduped.length,
    transcripts: transcriptCount,
    notesActive: active.length,
  }

  return {
    id: `dream-${Date.now()}-${randomUUID().slice(0, 6)}`,
    createdAt: nowIso(),
    library,
    operations: deduped,
    stats,
  }
}

function countOf(ops, type) {
  return ops.filter(o => o.type === type).length
}

function mergeDuplicates(active, operations) {
  const seen = new Set()
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i]
      const b = active[j]
      if (a.type !== b.type) continue
      // 近重复判据：正文「一方几乎被另一方包含」（中文里短句长度差会压垮 Jaccard），
      // 或 标题相似 + 正文相似。dry-run + accept 保证误判由人兜底。
      const containment = containmentRatio(a.text, b.text)
      const textSim = jaccard(a.text, b.text)
      const titleSim = jaccard(a.title, b.title)
      const isDup = containment >= 0.85 || (titleSim >= 0.4 && textSim >= 0.5)
      if (!isDup) continue
      // 近重复：保留 importance 高者（或 newer），另一条 supersede。
      const keep = (a.importance > b.importance) || (a.importance === b.importance && a.modified >= b.modified) ? a : b
      const drop = keep === a ? b : a
      if (seen.has(drop.id)) continue
      seen.add(drop.id)
      operations.push({
        id: opId('merge', { a: a.id, b: b.id }),
        type: 'merge',
        noteId: keep.id,
        otherIds: [drop.id],
        before: drop.text,
        after: keep.text,
        evidence: [],
        confidence: Number(Math.max(containment, textSim).toFixed(2)),
        reason: `与 ${keep.id} 近重复（containment ${containment.toFixed(2)} / textJaccard ${textSim.toFixed(2)}）；保留 importance 更高/更新的一条，另一条标记 superseded。`,
      })
    }
  }
}

function containmentRatio(x, y) {
  const X = tokenize(x)
  const Y = tokenize(y)
  if (!X.size || !Y.size) return 0
  let inter = 0
  for (const t of X) if (Y.has(t)) inter += 1
  return inter / Math.min(X.size, Y.size)
}

function replaceStale(active, operations) {
  const bySubject = new Map()
  for (const n of active) {
    const s = subjectOf(n)
    if (!s) continue
    if (!bySubject.has(s)) bySubject.set(s, [])
    bySubject.get(s).push(n)
  }
  for (const [, group] of bySubject) {
    if (group.length < 2) continue
    // 同主题多值：按 modified 排序，最新者胜；其余标记 superseded。
    const sorted = [...group].sort((a, b) => String(b.modified).localeCompare(String(a.modified)))
    const newest = sorted[0]
    for (const old of sorted.slice(1)) {
      if (old.text === newest.text) continue
      const reversal = isNegated(old.text) && !isNegated(newest.text)
      operations.push({
        id: opId('replace', { old: old.id, new: newest.id }),
        type: 'replace',
        noteId: newest.id,
        otherIds: [old.id],
        before: old.text,
        after: newest.text,
        evidence: [],
        confidence: reversal ? 0.9 : 0.7,
        reason: reversal
          ? `立场反转：${old.id} 是旧立场（${old.text}），${newest.id} 是新立场；保留新立场并留一行历史。`
          : `同主题「${subjectOf(newest)}」存在多个值，以最新一条为准，旧条目标记 superseded。`,
      })
    }
  }
}

function isNegated(text) {
  return /^(不|别|勿|禁|禁止|不再|弃用|改用|不要|无需|不用)/.test(String(text || '').trim())
}

const REFUTE_MARKERS = ['不', '别', '勿', '禁', '不再', '弃用', '改用', '换成', '错了', '不对', '实际上', '反而', '已经不用', '不要', '无需']

function verifyAgainstTranscripts(active, transcripts, operations) {
  if (!transcripts.length) return
  // 建一份纯文本语料（带出处），供逐条笔记对账。
  const corpus = []
  for (const tr of transcripts) {
    for (let i = 0; i < tr.turns.length; i += 1) {
      corpus.push({ sessionId: tr.sessionId, line: i + 1, role: tr.turns[i].role, text: tr.turns[i].text })
    }
  }
  for (const note of active) {
    const keys = subjectTokens(note)
    if (!keys.length) continue
    const hits = corpus.filter(c => keys.filter(k => c.text.toLowerCase().includes(k)).length >= 2)
    if (!hits.length) continue
    const refuting = hits.filter(c => REFUTE_MARKERS.some(m => c.text.includes(m)))
    const supporting = hits.length - refuting.length
    if (refuting.length && supporting === 0 && refuting[0]) {
      const ev = refuting[0]
      operations.push({
        id: opId('correct', { note: note.id, session: ev.sessionId, line: ev.line }),
        type: 'correct',
        noteId: note.id,
        otherIds: [],
        before: note.text,
        after: note.text,
        evidence: [{ sessionId: ev.sessionId, line: ev.line, quote: ev.text.slice(0, 240), kind: 'refutes' }],
        confidence: 0.6,
        reason: `转录里有 ${refuting.length} 处与「${note.title}」相反的表述（如第 ${ev.line} 行），可能已过时；请人工核对后改写。`,
      })
    }
  }
}

function recurringSubjects(active, operations) {
  const tagCount = new Map()
  const subjCount = new Map()
  for (const n of active) {
    for (const t of n.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1)
    const s = subjectOf(n)
    if (s) subjCount.set(s, (subjCount.get(s) || 0) + 1)
  }
  for (const [tag, count] of tagCount) {
    if (count >= 3 && tag.length >= 2 && !GENERIC_TOKENS.has(tag)) {
      operations.push({
        id: opId('insight', { tag }),
        type: 'insight',
        noteId: null,
        otherIds: [],
        before: '',
        after: `「${tag}」在 ${count} 条笔记里反复出现 —— 值得沉淀为一个 wiki 主题页。`,
        evidence: [],
        confidence: 0.5,
        reason: `反复出现（≥3 条笔记共用标签「${tag}」）。`,
      })
    }
  }
}

function dedupeOps(ops, active) {
  const byId = new Map()
  const consumed = new Set() // 已被 merge/replace 引用为「被吞并」的 note，不再做 primary
  for (const op of ops) {
    if (op.type === 'merge' || op.type === 'replace') {
      for (const oid of op.otherIds) consumed.add(oid)
    }
  }
  for (const op of ops) {
    if (byId.has(op.id)) continue
    if ((op.type === 'merge' || op.type === 'replace' || op.type === 'correct') && consumed.has(op.noteId)) continue
    byId.set(op.id, op)
  }
  return [...byId.values()]
}

// ---------------------------------------------------------------------------
// dream job：落盘 + accept / discard
// ---------------------------------------------------------------------------

async function ensureDirs() {
  await mkdir(DREAMS_DIR, { recursive: true }).catch(() => {})
  await mkdir(BACKUP_DIR, { recursive: true }).catch(() => {})
}

export async function saveDreamJob(job) {
  await ensureDirs()
  const file = join(DREAMS_DIR, `${job.id}.json`)
  await writeFile(file, JSON.stringify(job, null, 2))
  return job
}

export async function listDreamJobs() {
  await ensureDirs()
  let files = []
  try { files = await readdir(DREAMS_DIR) } catch { return [] }
  const jobs = []
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    try {
      const job = JSON.parse(await readFile(join(DREAMS_DIR, f), 'utf8'))
      if (job && job.id) jobs.push(job)
    } catch { /* 跳过损坏 */ }
  }
  jobs.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
  return jobs
}

export async function getDreamJob(id) {
  const file = join(DREAMS_DIR, `${id}.json`)
  if (!existsSync(file)) return null
  try { return JSON.parse(await readFile(file, 'utf8')) } catch { return null }
}

/** 采纳指定 operation（或全部）：备份原 store 后应用。返回 { applied, backup }。 */
export async function acceptDream(jobId, opIds = null, library = '') {
  const job = await getDreamJob(jobId)
  if (!job) throw new Error(`dream job "${jobId}" not found`)
  const store = loadStore()
  const want = opIds == null ? new Set(job.operations.map(o => o.id)) : new Set(opIds)
  const ops = job.operations.filter(o => want.has(o.id))
  const applied = []

  for (const op of ops) {
    if (op.type === 'merge' || op.type === 'replace') {
      const keep = store.notes.find(n => n.id === op.noteId)
      if (keep) keep.supersedes = [...new Set([...(keep.supersedes || []), ...op.otherIds])]
      for (const oid of op.otherIds) {
        const drop = store.notes.find(n => n.id === oid)
        if (drop) { drop.status = 'superseded'; drop.supersededBy = op.noteId; drop.modified = nowIso() }
      }
      applied.push(op.id)
    } else if (op.type === 'correct') {
      const note = store.notes.find(n => n.id === op.noteId)
      if (note) {
        note.status = 'stale'
        note.modified = nowIso()
        note.source = `${note.source}（dreaming 标注待复核：${job.id}）`
      }
      applied.push(op.id)
    }
    // insight 不自动落盘（需人工转成笔记），这里只记录为已读。
  }

  if (applied.length) {
    backupStore()
    saveStore(store)
  }
  job.applied = [...(job.applied || []), ...applied]
  job.appliedAt = nowIso()
  await saveDreamJob(job)
  return { applied, backup: true }
}

export async function discardDream(jobId) {
  const file = join(DREAMS_DIR, `${jobId}.json`)
  if (!existsSync(file)) return false
  try { await unlink(file); return true } catch { return false }
}
