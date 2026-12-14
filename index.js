/**
 * 冥滩终端 · 知识库查看器 —— Host half.
 *
 * 数据层通用化：不硬编码任何领域/条目定义。插件只做「扫描本地库 → 装载」：
 * 从 kbRoot（Config 注入，可在运行时换源）递归扫描受支持的文件，把
 * 「顶层目录 = 域、子目录 = 树节点、文件 = 条目」动态生成知识结构。
 *
 * 大库友好：列表只读文件前 PREVIEW_BYTES 字节提取标题/摘要，正文按需单读。
 * 更新状态：条目带 git 工作区状态。
 * 标注：正文高亮 + 评论持久化到 .kb-annotations.json（不改知识库文件）。
 * 巡检：探查缺陷（空文件/占位/断链/相对路径死链）flag + 对「非缺陷能收敛」
 * 的发现（孤立/陈旧/标题不一致）自动评论（origin=auto，同样不改原文）。
 * 引用：[[wikilink]] 反向链接（backlinks）。
 */

import { readFile, readdir, stat, open } from 'node:fs/promises'
import { readFileSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { buildGraph, layoutGraph, buildCanvas } from './graph.js'
import { buildLlmWikiGraph } from './llmwiki.js'
import { getRegistry, listInstalled, searchRegistry, installPlugin, uninstallPlugin, findVaultRoot } from './obsidian.js'
import {
  listNotes, getNote, writeNote, forgetNote, buildInjected,
  dream, saveDreamJob, listDreamJobs, getDreamJob, acceptDream, discardDream,
} from './memory.js'
import { join, relative, basename, sep, dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'

const execFileP = promisify(execFile)

/** 知识条目状态：synced = 已连接（来自磁盘）。 */
const STATUS = Object.freeze({ synced: 'synced', unsynced: 'unsynced' })

/** 视为知识条目的文件扩展名（可自行增补）。 */
const SUPPORTED_EXT = ['.md', '.markdown', '.txt', '.html', '.htm', '.json', '.yaml', '.yml']

/** 可能携带 [[wikilink]] 的文件类型（建引用索引时读全文）。 */
const WIKI_EXT = ['.md', '.markdown', '.txt']

/** 列表页读前 N 字节提取标题/摘要（不读全文）。 */
const PREVIEW_BYTES = 8192

/** git 状态缓存有效期。 */
const GIT_TTL = 5000

/** 引用索引缓存有效期。 */
const WIKI_TTL = 60000

/** 陈旧判定：超过 N 个月未更新。 */
const STALE_MONTHS = 12

/** 插件目录（软链会解析到真实路径），换源/标注状态文件放在这里。 */
let PLUGIN_DIR
try {
  PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
} catch {
  PLUGIN_DIR = process.cwd()
}
/**
 * 状态文件目录覆盖（测试用）。
 *
 * 为什么需要：状态文件（换源/标注/偏好）默认写在**插件目录**里，
 * 而测试也会 import 这个模块 —— 一次「POST 换源」的测试就会把用户的真实库源覆盖掉。
 * 设 BTBK_STATE_DIR 就能把状态文件全部挪到别处，测试与真实配置互不干扰。
 */
const STATE_DIR = process.env.BTBK_STATE_DIR ? resolve(process.env.BTBK_STATE_DIR) : PLUGIN_DIR
const STATE_FILE = join(STATE_DIR, '.kb-source.json')
const ANNOTATIONS_FILE = join(STATE_DIR, '.kb-annotations.json')
const BASELINE_FILE = join(STATE_DIR, '.kb-baseline.json')
/** 界面偏好（如详情面板宽度）：存在插件目录里 ⇒ 不受浏览器 origin/端口变化影响。 */
const PREFS_FILE = join(STATE_DIR, '.kb-prefs.json')

/** 深度扫描上限：超过此大小的文件只登记不读（沉默即无知，必须报 skipped）。 */
const DEEP_READ_MAX = 2 * 1024 * 1024
/**
 * 参与知识图谱的扩展名。
 *
 * **只收 Markdown** —— 这是 Obsidian 的语义：Obsidian 只把 .md/.markdown 当笔记，
 * .txt 不是笔记、也不进它的图谱。实测本库模型产出里的提取文本是 .txt，
 * 若把它们算进来会产生 22000+ 条「假悬挂」（Obsidian 自己一条都不报）。
 */
const GRAPH_EXT = new Set(['.md', '.markdown'])

/** 自动评论单次写入上限：超过就计数上报（不静默截断）。 */
const AUTO_COMMENT_CAP = 200

/** 默认排除的目录（缓存 / 工作树 / 版本库产物，不是知识条目）。 */
const DEFAULT_EXCLUDE = ['.git', 'node_modules', '__pycache__', '.pytest_cache', '.ocr_cache', '.agents', '.dsh-lab', '.v1-work']

/** 默认不做「点目录」扫描；可由基线配置显式打开（如 .scratch 的票卡、.rsi 的记忆）。 */
const DEFAULT_INCLUDE_HIDDEN = []

/** 缺陷族默认解释（why=为什么算缺陷、action=建议动作）。基线配置可覆盖。 */
const FAMILY_META = Object.freeze({
  empty: {
    label: '空文件',
    severity: 'high',
    why: '条目 0 字节：要么内容被清空，要么生成器没落盘 —— 读它的人会拿到空信息。',
    action: '重跑生产者；若确实是「故意留空」，改名移出可扫目录并在索引里说明。',
  },
  placeholder: {
    label: '占位串',
    severity: 'medium',
    why: '字段值位仍是 TODO/待补/占位 ⇒ 结论未落地，但下游读到的是假值。',
    action: '补真值；确实拿不到就显式写「缺失原因 + 谁负责」，不要留占位串。',
  },
  'broken-links': {
    label: '断链',
    severity: 'high',
    why: '[[wikilink]] 指向库内不存在的条目 ⇒ 引用链断裂，读者点不过去。',
    action: '修目标名或补建目标条目；同名多份时先确认指向哪一份。',
  },
  'relative-dead': {
    label: '相对路径死链',
    severity: 'high',
    why: 'Markdown 相对链接指向不存在的文件 ⇒ 证据链在这一环断掉。',
    action: '按文件所在目录校正路径；跨库引用改成库内绝对相对路径。',
  },
  'json-parse': {
    label: 'JSON 不可解析',
    severity: 'high',
    why: 'JSON 条目解析失败 ⇒ 机器侧读不到，这条等于不存在。',
    action: '用解析器定位报错行修复；确为片段文件就改扩展名。',
  },
})

/** 象限：缺陷与「探针」的关系（探针 = 工作区缺陷巡检这类整改探针）。 */
const QUADRANT = Object.freeze({
  blind: 'probe-blind',       // 探针视野外且未被登记 ⇒ 探针没深入过
  missed: 'probe-missed',     // 探针视野内但未被登记 ⇒ 探针漏了
  known: 'probe-known',       // 已被探针登记
  nobase: 'no-baseline',      // 无可比基线（未配置探针视野）
})

/** 区域（zone）：决定「这条缺陷该不该现在修」。 */
const ZONE = Object.freeze({ active: 'active', archive: 'archive', generated: 'generated', vendor: 'vendor', scratch: 'scratch' })

function isSupported(name) {
  const lower = name.toLowerCase()
  return SUPPORTED_EXT.some(ext => lower.endsWith(ext))
}

function isWiki(name) {
  const lower = name.toLowerCase()
  return WIKI_EXT.some(ext => lower.endsWith(ext))
}

// ---------------------------------------------------------------------------
// 基线配置（.kb-baseline.json）—— 探针视野 / 既有标记 / 扫描区域 / 缺陷族解释
// ---------------------------------------------------------------------------

/**
 * 基线配置 = 「跟谁比」的契约。
 * - scan:     扫描区域（点目录开关、排除目录、归档/生成物区）
 * - probe:    整改探针的视野（scope）与它自己的产物（reports）⇒ 用来算「探针没深入」
 * - markings: 人/探针留下的既有标记（路径 + 状态）⇒ 用来算「探针已知」
 * - families: 缺陷族解释覆盖（why/action/severity）
 * 缺文件时全部退化为「无基线」，插件仍可用（只报告事实，不下结论）。
 */
function loadBaseline() {
  const base = {
    scan: {
      includeHidden: DEFAULT_INCLUDE_HIDDEN,
      exclude: DEFAULT_EXCLUDE,
      archiveRoots: [],
      generatedRoots: [],
      vendorRoots: ['vendor', '_deps'],
    },
    probe: { name: '', scope: [], reports: [] },
    families: {},
    markings: [],
  }
  try {
    if (!existsSync(BASELINE_FILE)) return base
    const raw = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
    if (!raw || typeof raw !== 'object') return base
    if (raw.scan && typeof raw.scan === 'object') {
      if (Array.isArray(raw.scan.includeHidden)) base.scan.includeHidden = raw.scan.includeHidden.filter(x => typeof x === 'string')
      if (Array.isArray(raw.scan.exclude)) base.scan.exclude = [...new Set([...base.scan.exclude, ...raw.scan.exclude.filter(x => typeof x === 'string')])]
      if (Array.isArray(raw.scan.archiveRoots)) base.scan.archiveRoots = raw.scan.archiveRoots
      if (Array.isArray(raw.scan.generatedRoots)) base.scan.generatedRoots = raw.scan.generatedRoots
      if (Array.isArray(raw.scan.vendorRoots)) base.scan.vendorRoots = raw.scan.vendorRoots.filter(x => typeof x === 'string')
    }
    if (raw.probe && typeof raw.probe === 'object') {
      if (typeof raw.probe.name === 'string') base.probe.name = raw.probe.name
      if (Array.isArray(raw.probe.scope)) base.probe.scope = raw.probe.scope.filter(x => typeof x === 'string')
      if (Array.isArray(raw.probe.reports)) base.probe.reports = raw.probe.reports.filter(x => typeof x === 'string')
      if (Array.isArray(raw.probe.markingSources)) base.probe.markingSources = raw.probe.markingSources.filter(x => typeof x === 'string')
    }
    if (raw.families && typeof raw.families === 'object') base.families = raw.families
    if (Array.isArray(raw.markings)) base.markings = raw.markings
  } catch {
    /* 损坏的基线文件按「无基线」处理，不阻塞扫描 */
  }
  return base
}

/** 写回基线文件（保留未识别的顶层键，只改本次改动的段）。 */
function saveBaseline(next) {
  try {
    let raw = {}
    if (existsSync(BASELINE_FILE)) {
      try {
        const parsed = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'))
        if (parsed && typeof parsed === 'object') raw = parsed
      } catch { raw = {} }
    }
    raw.scan = next.scan
    raw.probe = next.probe
    raw.families = next.families
    raw.markings = next.markings
    writeFileSync(BASELINE_FILE, JSON.stringify(raw, null, 2))
    return true
  } catch {
    return false
  }
}

/** 读界面偏好（只读；不存在或损坏都返回空对象）。 */
function loadPrefs() {
  try {
    if (!existsSync(PREFS_FILE)) return {}
    const raw = JSON.parse(readFileSync(PREFS_FILE, 'utf8'))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

/** 写界面偏好（只写插件目录，不碰知识库原文）。 */
function savePrefs(patch) {
  try {
    const next = { ...loadPrefs(), ...patch }
    writeFileSync(PREFS_FILE, JSON.stringify(next, null, 2))
    return true
  } catch {
    return false
  }
}

/** 缺陷族的解释（基线覆盖优先）。 */function familyMeta(family, cfg) {
  const over = cfg?.families?.[family]
  return { ...(FAMILY_META[family] || { label: family, severity: 'medium', why: '未登记的缺陷族。', action: '先人工确认。' }), ...(over || {}) }
}

/** 域口径：顶层目录 = 域；根目录散落文件归入「根目录」域（与 scanTopLevel 一致）。 */
function domainOfId(id) {
  const parts = id.split('/')
  return parts.length > 1 ? parts[0] : '__root__'
}

/** 路径落在哪个区域。 */
function zoneOf(id, cfg) {
  const parts = id.split('/')
  const top = parts[0]
  if (cfg.scan.archiveRoots.includes(top)) return ZONE.archive
  if (cfg.scan.generatedRoots.includes(top)) return ZONE.generated
  if (cfg.scan.vendorRoots.some(v => parts.includes(v))) return ZONE.vendor
  if (top.startsWith('.')) return ZONE.scratch
  return ZONE.active
}

/** 路径是否在探针视野内。 */
function inProbeScope(id, scope) {
  if (!scope || scope.length === 0) return null
  return scope.some(s => id === s || id.startsWith(s + '/'))
}

/** 把 glob 模式编译成匹配器（支持任意位置的 * 与 ?）。 */
function globMatcher(pattern) {
  const src = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  let re = null
  try { re = new RegExp('^' + src + '$') } catch { re = null }
  if (!re) return () => false
  return id => re.test(id)
}

/** glob 模式下「含通配符之前的那个目录」= 列举范围。 */
function globDir(pattern) {
  const star = pattern.indexOf('*')
  if (star === -1) return dirname(pattern)
  const cut = pattern.lastIndexOf('/', star)
  return cut === -1 ? '' : pattern.slice(0, cut)
}

/**
 * 抽「路径式 token」：从探针产物里回收它提过的路径。
 * 目的是回答「探针有没有提过这条」，不是精确解析 —— 路径式 token 足够，
 * 且宁可多收（多收只会让「已知」偏保守，不会漏报）。
 */
function extractPathTokens(text) {
  const out = new Set()
  const re = /[\u4e00-\u9fa5A-Za-z0-9_.\-]+(?:\/[\u4e00-\u9fa5A-Za-z0-9_.\-]+)+/g
  let m
  while ((m = re.exec(text))) {
    let t = m[0].replace(/[.,;:)\]}]+$/, '')
    t = t.replace(/:\d+$/, '')
    if (t.length < 4) continue
    if (!/[\u4e00-\u9fa5A-Za-z]/.test(t)) continue
    out.add(t)
  }
  return out
}

/** 已知路径集合：探针产物提及 + 人工标记。 */
function buildKnownSet(kbRoot, cfg) {
  const known = new Set()
  const sources = []
  const reportSources = []
  const markingSources = []
  for (const pattern of cfg.probe.reports || []) {
    const match = globMatcher(pattern)
    const wildcard = pattern.includes('*')
    const ids = []
    if (wildcard) {
      const dir = globDir(pattern)
      let entries = []
      try { entries = readdirSync(join(kbRoot, dir)) } catch { entries = [] }
      for (const name of entries) {
        const id = join(dir, name).split(sep).join('/')
        if (match(id)) ids.push(id)
      }
    } else {
      ids.push(pattern)
    }
    for (const id of ids) {
      let text = ''
      try { text = readFileSync(join(kbRoot, id), 'utf8') } catch { continue }
      const tokens = extractPathTokens(text)
      for (const t of tokens) known.add(t)
      sources.push(id)
      reportSources.push(id)
    }
  }
  for (const m of cfg.markings || []) {
    if (!m || typeof m.path !== 'string' || !m.path) continue
    known.add(m.path.replace(/^\.\//, '').replace(/:\d+$/, ''))
  }
  // 既有标记源（票卡 / 人工登记）：它们引用过的路径也算「已知」
  for (const pattern of cfg.probe.markingSources || []) {
    const match = globMatcher(pattern)
    const wildcard = pattern.includes('*')
    const ids = []
    if (wildcard) {
      const dir = globDir(pattern)
      let entries = []
      try { entries = readdirSync(join(kbRoot, dir)) } catch { entries = [] }
      for (const name of entries) {
        const id = join(dir, name).split(sep).join('/')
        if (match(id)) ids.push(id)
      }
    } else {
      ids.push(pattern)
    }
    for (const id of ids) {
      let text = ''
      try { text = readFileSync(join(kbRoot, id), 'utf8') } catch { continue }
      for (const t of extractPathTokens(text)) known.add(t)
      sources.push(id)
      markingSources.push(id)
    }
  }
  return { known, sources, reportSources, markingSources }
}
/** 某条缺陷路径是否「探针已知」（精确命中或以已知 token 结尾）。 */
function isKnownPath(id, known) {
  if (known.has(id)) return true
  for (const k of known) {
    if (id.endsWith('/' + k)) return true
  }
  return false
}

/** 去除 HTML 标签，得到纯文本。 */
function stripHtml(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 从 Markdown 提取标题与摘要（首段）。 */
function extractFromMd(text) {
  const lines = text.split('\n')
  let title = ''
  let firstPara = ''
  let inCode = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!title && /^#\s+/.test(line)) { title = line.replace(/^#\s+/, '').trim(); continue }
    if (line.startsWith('```')) { inCode = !inCode; continue }
    if (inCode || line.length === 0) continue
    if (/^#+/.test(line) || /^[-*]\s/.test(line) || /^[-*_]{3,}$/.test(line) || /^\|/.test(line) || /^>/.test(line)) continue
    if (!firstPara) firstPara = line
  }
  return { title, summary: firstPara.slice(0, 140) }
}

/** 从 HTML 提取标题与摘要（h1 + lede/首段）。 */
function extractFromHtml(html) {
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)
  const title = h1 ? stripHtml(h1[1]) : (html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '').trim()
  const lede = html.match(/<p[^>]*class="[^"]*lede[^"]*"[^>]*>([\s\S]*?)<\/p>/i)
  const text = stripHtml(html)
  const summary = (lede ? stripHtml(lede[1]) : text.split('\n')[0] || '').slice(0, 140)
  return { title, summary }
}

function fmtDate(mtime) {
  const d = new Date(mtime)
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function monthsSince(mtime) {
  return Math.floor((Date.now() - mtime.getTime()) / (1000 * 60 * 60 * 24 * 30.44))
}

/** 读文件前 maxBytes 字节。 */
async function readPrefix(filePath, maxBytes) {
  let fh
  try {
    fh = await open(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0)
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    if (fh) await fh.close()
  }
}

/** 列出某目录的立即子项（真实目录 + 受支持文件），跳过隐藏项与软链。 */
async function listImmediate(dir) {
  const dirs = []
  const files = []
  let entries
  try { entries = await readdir(dir, { withFileTypes: true }) } catch { return { dirs, files } }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    if (e.isDirectory()) dirs.push(e.name)
    else if (e.isFile() && isSupported(e.name)) files.push(e.name)
  }
  dirs.sort((a, b) => a.localeCompare(b))
  files.sort((a, b) => a.localeCompare(b))
  return { dirs, files }
}

/** 递归统计某目录下受支持文件数（不读内容）。 */
async function countFiles(dir) {
  let n = 0
  const { dirs, files } = await listImmediate(dir)
  n += files.length
  for (const d of dirs) n += await countFiles(join(dir, d))
  return n
}

/** 递归收集某目录下全部受支持文件绝对路径。 */
async function collectAllFiles(dir) {
  const out = []
  const { dirs, files } = await listImmediate(dir)
  for (const f of files) out.push(join(dir, f))
  for (const d of dirs) out.push(...await collectAllFiles(join(dir, d)))
  return out
}

/** 收集库源下全部受支持文件（含根目录散落文件）。 */
async function collectAllFilesAll(root) {
  const out = []
  const { files: rootFiles, dirs } = await listImmediate(root)
  for (const f of rootFiles) out.push(join(root, f))
  for (const d of dirs) out.push(...await collectAllFiles(join(root, d)))
  return out
}

/**
 * 深度扫描用的文件收集：受基线配置控制（点目录开关 + 排除目录）。
 * 与 listImmediate 的差别：这里可以显式纳入点目录（如 .scratch 的票卡），
 * 并把排除目录（缓存/工作树）挡在外面。
 */
async function collectAllFilesForScan(root, cfg, errors = null) {
  const include = new Set(cfg.scan.includeHidden || [])
  const exclude = new Set(cfg.scan.exclude || [])
  const out = []
  const walk = async (dir) => {
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch {
      // 目录读不出来 ⇒ 整棵子树看不见 ⇒ 必须计数上报（沉默不能证明无事）
      if (errors) errors.readdirFailures++
      return
    }
    for (const e of entries) {
      const name = e.name
      if (exclude.has(name)) continue
      if (name.startsWith('.') && !include.has(name)) continue
      if (e.isDirectory()) { await walk(join(dir, name)); continue }
      if (!e.isFile() || !isSupported(name)) continue
      out.push(join(dir, name))
    }
  }
  await walk(root)
  return out
}

// ---------------------------------------------------------------------------
// git 工作区状态（「对话更新的文件」观察）
// ---------------------------------------------------------------------------

let gitCache = { root: null, map: null, at: 0 }

function gitCodeToStatus(code) {
  if (code[0] === '?' && code[1] === '?') return 'untracked'
  if (code[0] !== ' ' && code[1] !== ' ') return 'modified'
  if (code[0] !== ' ') return 'staged'
  if (code[1] !== ' ') return 'modified'
  return 'clean'
}

async function gitStatusMap(root) {
  const now = Date.now()
  if (gitCache.root === root && gitCache.map && now - gitCache.at < GIT_TTL) return gitCache.map
  const map = new Map()
  try {
    const { stdout: topOut } = await execFileP('git', ['-C', root, 'rev-parse', '--show-toplevel'], { maxBuffer: 1024 * 1024 })
    const repoRoot = topOut.trim()
    if (!repoRoot) throw new Error('not a repo')
    const { stdout } = await execFileP('git', ['-C', root, 'status', '--porcelain'], { maxBuffer: 128 * 1024 * 1024 })
    for (const line of stdout.split('\n')) {
      if (line.length < 4) continue
      const code = line.slice(0, 2)
      let p = line.slice(3).trim()
      const arrow = p.indexOf(' -> ')
      if (arrow !== -1) p = p.slice(arrow + 4)
      const abs = join(repoRoot, p)
      const rel = relative(root, abs).split(sep).join('/')
      if (rel.startsWith('..')) continue
      map.set(rel, code)
    }
  } catch {
    // 非 git 仓库或 git 不可用 → 空 map（全部 clean）
  }
  gitCache = { root, map, at: now }
  return map
}

function gitStatusOf(gitMap, id) {
  if (!gitMap) return 'clean'
  const code = gitMap.get(id)
  return code ? gitCodeToStatus(code) : 'clean'
}

// ---------------------------------------------------------------------------
// 标注（高亮 + 评论）
// ---------------------------------------------------------------------------

function loadAnnotations() {
  try {
    if (!existsSync(ANNOTATIONS_FILE)) return { annotations: [] }
    const d = JSON.parse(readFileSync(ANNOTATIONS_FILE, 'utf8'))
    return Array.isArray(d.annotations) ? d : { annotations: [] }
  } catch {
    return { annotations: [] }
  }
}

function saveAnnotations(data) {
  try {
    writeFileSync(ANNOTATIONS_FILE, JSON.stringify(data, null, 2))
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// [[wikilink]] 引用索引（反向链接 / 断链 / 孤立）
// ---------------------------------------------------------------------------

let wikiCache = { root: null, index: null, at: 0 }

/** OCR 页码/段落标记（不是 wikilink）：[[第 N 页]]、[[段落 N]]、[[第 N 部分]] 等。 */
const PAGE_MARKER_RE = /^(第\s*[\d一二三四五六七八九十百]+\s*(页|部分|章|节|段)|段落\s*\d+|节\s*\d+|图\s*\d+|表\s*\d+)/

function isPageMarker(target) {
  return PAGE_MARKER_RE.test(target.trim())
}

function parseWikiLinks(text) {
  const out = []
  const re = /\[\[([^\]]+)\]\]/g
  let m
  while ((m = re.exec(text))) {
    let t = m[1].trim()
    t = t.split('|')[0].trim()
    t = t.split('#')[0].trim()
    if (t && !isPageMarker(t)) out.push(t)
  }
  return out
}

/** 归一化 wikilink 目标：去路径、去扩展名、小写。 */
function normalizeTarget(target) {
  let t = target.replace(/\\/g, '/').split('/').pop() || ''
  t = t.replace(/\.(md|markdown|txt)$/i, '')
  return t.trim().toLowerCase()
}

async function buildWikiIndex(root, fileList = null) {
  const now = Date.now()
  const cacheKey = fileList ? String(fileList.length) + ':' + String(fileList[0]) : 'auto'
  if (wikiCache.root === root && wikiCache.key === cacheKey && wikiCache.index && now - wikiCache.at < WIKI_TTL) return wikiCache.index
  const index = { entryNames: new Map(), backlinksByTarget: new Map(), linksBySource: new Map() }
  const allFiles = fileList || await collectAllFilesAll(root)
  for (const fp of allFiles) {
    const id = relative(root, fp).split(sep).join('/')
    const base = normalizeTarget(basename(fp))
    if (base) {
      if (!index.entryNames.has(base)) index.entryNames.set(base, new Set())
      index.entryNames.get(base).add(id)
    }
    if (!isWiki(basename(fp))) continue
    let raw
    try { raw = await readFile(fp, 'utf8') } catch { continue }
    const links = parseWikiLinks(raw)
    if (links.length === 0) continue
    const targets = new Set()
    for (const l of links) {
      const nt = normalizeTarget(l)
      if (!nt) continue
      targets.add(nt)
      if (!index.backlinksByTarget.has(nt)) index.backlinksByTarget.set(nt, new Set())
      index.backlinksByTarget.get(nt).add(id)
    }
    index.linksBySource.set(id, targets)
  }
  wikiCache = { root, key: cacheKey, index, at: now }
  return index
}

/** 解析并检测 markdown 相对路径死链（[text](path)）。 */
async function findRelativeDeadLinks(filePath, text) {
  const dead = []
  if (!text.includes('](')) return dead
  const re = /\]\(\s*([^)\s]+)/g
  let m
  while ((m = re.exec(text))) {
    const p = m[1].trim()
    if (/^(https?:|#|\/)/.test(p)) continue
    try {
      const st = await stat(join(dirname(filePath), p))
      if (!st.isFile() && !st.isDirectory()) dead.push(p)
    } catch {
      dead.push(p)
    }
  }
  return dead
}

/** 从文件前 PREVIEW_BYTES 字节提取条目摘要（不含正文）。 */
async function buildFileSummary(filePath, kbRoot, gitMap, cfg = loadBaseline()) {
  try {
    const [raw, st] = await Promise.all([readPrefix(filePath, PREVIEW_BYTES), stat(filePath)])
    const isHtml = /\.html?$/i.test(filePath)
    const { title, summary } = isHtml ? extractFromHtml(raw) : extractFromMd(raw)
    const id = relative(kbRoot, filePath).split(sep).join('/')
    return {
      id,
      name: basename(filePath),
      title: title || basename(filePath),
      summary: summary || '（无摘要）',
      updatedAt: fmtDate(st.mtime),
      status: STATUS.synced,
      git: gitStatusOf(gitMap, id),
      empty: st.size === 0,
      placeholder: hasValuePositionPlaceholder(raw, cfg),
    }
  } catch {
    return null
  }
}

/** 顶层扫描：域 + 计数（不读内容）。根目录散落文件归入「根目录」域。 */
async function scanTopLevel(kbRoot) {
  const domains = []
  if (!kbRoot) return { domains }
  const { dirs, files } = await listImmediate(kbRoot)
  if (files.length > 0) {
    domains.push({ id: '__root__', name: '根目录', count: files.length })
  }
  for (const d of dirs) {
    const count = await countFiles(join(kbRoot, d))
    if (count > 0) domains.push({ id: d, name: d, count })
  }
  return { domains }
}

/** 安全化相对路径：拒绝 `..` / `.`，返回规范相对路径（无前导斜杠）。 */
function safeRel(relPath) {
  const parts = (relPath || '').split('/').filter(p => p !== '' && p !== '.')
  if (parts.some(p => p === '..')) return null
  return parts.join('/')
}

/** 列出某相对路径的立即子项（文件夹 + 文件摘要），供 UI 树懒加载。 */
async function listChildren(kbRoot, relPath) {
  const result = { path: relPath || '__root__', folders: [], files: [] }
  if (!kbRoot) return result
  const rel = relPath === '__root__' || relPath === '' ? '' : safeRel(relPath)
  if (rel === null) { result.error = 'invalid path'; return result }
  const base = rel === '' ? kbRoot : join(kbRoot, rel)
  const { dirs, files } = await listImmediate(base)
  const gitMap = await gitStatusMap(kbRoot)
  for (const d of dirs) {
    result.folders.push({ name: d, path: rel === '' ? d : `${rel}/${d}` })
  }
  for (const f of files) {
    const s = await buildFileSummary(join(base, f), kbRoot, gitMap)
    if (s) result.files.push(s)
  }
  return result
}

/** 计算单条目的引用相关字段（反向链接 / 断链 / 孤立）。 */
function wikiFactsFor(index, id, basenameOfFile) {
  const base = normalizeTarget(basenameOfFile)
  const backlinks = base ? [...(index.backlinksByTarget.get(base) || [])].filter(x => x !== id) : []
  const targets = index.linksBySource.get(id)
  const brokenLinks = []
  if (targets) {
    for (const t of targets) {
      if (!index.entryNames.has(t)) brokenLinks.push(t)
    }
  }
  return { backlinks, brokenLinks, orphan: backlinks.length === 0 }
}

/** 读单个条目全文（带 git 状态、引用、缺陷）。 */
/** 扫描集文件列表缓存（按根目录）：让 readEntry 的引用索引与态势扫描同源。 */
let scanFileCache = { root: null, at: 0, files: null }

async function scanFilesFor(kbRoot) {
  const now = Date.now()
  if (scanFileCache.root === kbRoot && scanFileCache.files && now - scanFileCache.at < 60000) return scanFileCache.files
  const cfg = loadBaseline()
  const files = await collectAllFilesForScan(kbRoot, cfg)
  scanFileCache = { root: kbRoot, at: now, files }
  return files
}

async function readEntry(kbRoot, id, cfg = loadBaseline()) {
  if (!kbRoot) return null
  const rel = safeRel(id)
  if (rel === null) return null
  const filePath = join(kbRoot, rel)
  try {
    const [raw, st] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
    const isHtml = /\.html?$/i.test(filePath)
    const { title, summary, content } = isHtml ? { ...extractFromHtml(raw), content: stripHtml(raw) } : { ...extractFromMd(raw), content: raw }
    const parts = rel.split('/')
    const domain = parts.length > 1 ? parts[0] : '__root__'
    const gitMap = await gitStatusMap(kbRoot)
    const index = await buildWikiIndex(kbRoot, await scanFilesFor(kbRoot))
    const { backlinks, brokenLinks, orphan } = wikiFactsFor(index, rel, basename(filePath))
    const relativeDead = await findRelativeDeadLinks(filePath, raw)
    return {
      id: rel,
      domain,
      domainName: domain === '__root__' ? '根目录' : domain,
      title: title || basename(filePath),
      content,
      tags: [],
      backlinks,
      brokenLinks,
      relativeDead,
      orphan,
      empty: st.size === 0,
      placeholder: hasValuePositionPlaceholder(raw, cfg),
      staleMonths: monthsSince(st.mtime),
      updatedAt: fmtDate(st.mtime),
      status: STATUS.synced,
      git: gitStatusOf(gitMap, rel),
    }
  } catch {
    return null
  }
}

/** 扁平扫描（按域，可选只扫指定域），供工具/搜索用；只读摘要，不含正文与 git。 */
async function scanFlatDomains(kbRoot, domainFilter) {
  const domains = []
  if (!kbRoot) return domains
  const { dirs, files: rootFiles } = await listImmediate(kbRoot)
  if (rootFiles.length > 0 && (domainFilter === '' || domainFilter === '__root__')) {
    const entries = []
    for (const f of rootFiles) {
      const s = await buildFileSummary(join(kbRoot, f), kbRoot, null)
      if (s) entries.push(s)
    }
    domains.push({ id: '__root__', name: '根目录', entries })
  }
  for (const d of dirs) {
    if (domainFilter !== '' && domainFilter !== d) continue
    const files = await collectAllFiles(join(kbRoot, d))
    const entries = []
    for (const f of files) {
      const s = await buildFileSummary(f, kbRoot, null)
      if (s) entries.push(s)
    }
    if (entries.length > 0) domains.push({ id: d, name: d, entries })
  }
  return domains
}

function summarize(domain, entry) {
  return {
    id: entry.id, domain: domain.id, domainName: domain.name,
    title: entry.title, summary: entry.summary,
    updatedAt: entry.updatedAt, status: entry.status,
  }
}

function matches(entry, query) {
  const q = query.trim().toLowerCase()
  if (q === '') return true
  return entry.title.toLowerCase().includes(q) || entry.summary.toLowerCase().includes(q)
}

function json(status, obj) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })
}

// ---------------------------------------------------------------------------
// 自动评论（非缺陷能收敛 → origin=auto 标注）
// ---------------------------------------------------------------------------

function autoCommentText(rule, c) {
  switch (rule) {
    case 'orphan': return '无反向链接：此条目没有被任何其他条目通过 [[wikilink]] 引用，可能未被纳入索引。'
    case 'stale': return `陈旧：此条目已 ${c.staleMonths} 个月未更新（最近更新 ${c.updatedAt}）。`
    case 'title-mismatch': return `标题不一致：首行标题「${c.title}」与文件名「${c.name}」不一致。`
    default: return ''
  }
}

// ---------------------------------------------------------------------------
// 深度巡检引擎（态势）：全库逐文件读全文，逐族取证，按「探针视野 × 已知标记」定象限
// ---------------------------------------------------------------------------

/** 掩掉代码块与行内代码（保留行数）：示例代码里的 [[..]] / TODO 不是缺陷。 */
function maskCodeLines(text) {
  const lines = text.split('\n')
  let inFence = false
  return lines.map((line) => {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; return '' }
    if (inFence) return ''
    return line.replace(/`[^`]*`/g, '')
  })
}

/** 占位串匹配器：基线可自定义 pattern（正则源码）。exact=值位判定，loose=散文提及（只计数不算缺陷）。 */
function placeholderMatcher(cfg) {
  const over = cfg?.families?.placeholder
  const srcs = (over && Array.isArray(over.patterns) && over.patterns.length)
    ? over.patterns.filter(x => typeof x === 'string')
    // 默认只收「未填标记」：TODO/FIXME/TBD/待补/待完善/待补充。
    // 「待办」「占位」在中文语境里几乎总是状态名/列名/描述词，不是没填的槽位 ⇒ 不收。
    : ['TODO|FIXME|TBD|待补|待完善|待补充']
  const exact = []
  const loose = []
  // 大小写：默认敏感（"todo" 这类合法枚举值不算占位，"TODO" 才算）；可在基线里放宽。
  const ci = cfg?.families?.placeholder?.caseSensitive === false ? 'i' : ''
  for (const s of srcs) {
    try { exact.push(new RegExp('^(?:' + s + ')$', ci)) } catch { /* 非法正则：跳过，不静默当成「无缺陷」 */ }
    try { loose.push(new RegExp(s, ci)) } catch { /* 同上 */ }
  }
  return {
    exact,
    loose,
    isExact: (v) => exact.some(re => re.test(v)),
    isLoose: (v) => loose.some(re => re.test(v)),
  }
}

/** 去掉包裹符号（引号/括号/反引号）。 */
function stripWrap(s) {
  return String(s || '').trim().replace(/^[`"'「『（(]+|[`"'」』）)]+$/g, '').trim()
}

/** 占位串是否在「值位」（非表格行）：键值对 / 整行即占位。散文提及不算缺陷。 */
function placeholderInValue(line, matcher) {
  const t = line.trim()
  if (!matcher.isLoose(t)) return false
  // 键值对：值可在行尾，允许尾随逗号
  const kv = t.match(/[:：=]\s*([^:：=]*?),?\s*$/)
  if (kv && matcher.isExact(stripWrap(kv[1]))) return true
  const bare = stripWrap(t.replace(/^(?:[-*+]\s+)+/, ''))
  if (matcher.isExact(bare)) return true
  return false
}

/** 表格分隔行（| --- | --- |）。 */
function isTableSeparator(line) {
  const t = (line || '').trim()
  if (!t.startsWith('|')) return false
  // GFM 允许尾管省略：`| --- | ---` 也算分隔行
  const body = t.replace(/\|$/, '')
  if (!/^[\s:\-|]+$/.test(body)) return false
  return body.includes('-')
}

/** wikilink 目标是否像一个「条目名」：排除 OCR 表格引用 / 日期 / 片段引用 / JSON 片段 / 残留文本。 */
function plausibleWikiTarget(t) {
  if (!t) return false
  if (/\s/.test(t)) return false
  if (/^[:：]/.test(t)) return false
  if (/^["'“”‘\[{]/.test(t)) return false
  if (/["'“”‘\]]/.test(t)) return false
  if (/[,;]/.test(t)) return false
  if (!/[\p{L}]/u.test(t)) return false
  if (t === '…' || t === '...') return false
  // JSON 里的 [[..]] 是数据不是引用（如 "fields": [["a","b"]]）⇒ 不当断链
  if (/^\[.*\]$/.test(t)) return false
  if (/^\{.*\}$/.test(t)) return false
  return true
}

/** 相对链接目标是否值得判死链：排除纯数字 / 纯符号 / 无扩展名无斜杠的散文碎片。 */
function plausibleRelativeTarget(t) {
  if (!t) return false
  if (/^\d+$/.test(t)) return false
  if (/^[.\-/\\]+$/.test(t)) return false
  // 像文件路径才判：要么带扩展名，要么带目录分隔符
  const last = t.split('/').pop() || ''
  if (!t.includes('/') && !/\.[A-Za-z0-9]{1,8}$/.test(last)) return false
  return true
}

/** 整文件是否含「值位占位」（与缺陷族同一判据）：供列表/详情徽标用，避免两套口径。 */
function hasValuePositionPlaceholder(raw, cfg) {
  const pm = placeholderMatcher(cfg)
  const masked = maskCodeLines(raw)
  let tableStructured = false
  let pendingHeaderCells = null
  let headerCells = null
  for (let i = 0; i < masked.length; i++) {
    const line = masked[i]
    const trimmed = line.trim()
    if (trimmed.startsWith('|')) {
      const cells = trimmed.split('|').slice(1, -1).map(c => stripWrap(c))
      if (isTableSeparator(trimmed)) { tableStructured = true; headerCells = pendingHeaderCells; pendingHeaderCells = null; continue }
      if (!tableStructured) { pendingHeaderCells = cells; continue }
      for (let ci = 0; ci < cells.length; ci++) {
        if (!pm.isExact(cells[ci])) continue
        if (headerCells && headerCells[ci] && stripWrap(headerCells[ci]) === cells[ci]) continue
        return true
      }
      continue
    }
    if (!pm.isLoose(line)) { tableStructured = false; headerCells = null; pendingHeaderCells = null; continue }
    if (placeholderInValue(line, pm)) return true
    tableStructured = false
    headerCells = null
    pendingHeaderCells = null
  }
  return false
}

/** 造一条缺陷记录（带证据 + 解释）。 */
function mkDefect(family, line, snippet, meta, extra = {}) {
  return {
    family,
    label: meta.label,
    severity: meta.severity,
    line: line ?? null,
    snippet: (snippet ?? '').trim().slice(0, 160),
    why: meta.why,
    action: meta.action,
    ...extra,
  }
}

/**
 * 扫一个文件，产出该文件的缺陷（每族至多一条，带行号证据）与被抑制的噪声计数。
 * 噪声不静默：每类抑制都计数上报（沉默不能证明无事）。
 */
async function scanOneFile(kbRoot, fp, cfg, index, byBase) {
  const id = relative(kbRoot, fp).split(sep).join('/')
  const name = basename(fp)
  // ⚠ 文件可能在 readdir 与 stat 之间被删（并发写/清理任务）⇒ stat 会抛 ENOENT。
  //    这里必须兜住，否则整个扫描抛错中断（实测：并发写时扫描整个死掉）。
  let st
  try {
    st = await stat(fp)
  } catch {
    return {
      id, name, size: 0, skipped: true, reason: 'vanished',
      defects: [], suppressed: { placeholderProse: 0, placeholderCellNoHit: 0, placeholderColumnName: 0, wikilinkShape: 0, relativeNonPath: 0, relativeRootRelative: 0 },
      domain: domainOfId(id),
    }
  }
  const defects = []
  const suppressed = { placeholderProse: 0, placeholderCellNoHit: 0, placeholderColumnName: 0, wikilinkShape: 0, relativeNonPath: 0, relativeRootRelative: 0 }
  let skipped = false
  const size = st.size

  if (st.size === 0) {
    defects.push(mkDefect('empty', null, '', familyMeta('empty', cfg)))
    return { id, name, size, skipped, defects, suppressed, domain: domainOfId(id) }
  }
  if (st.size > DEEP_READ_MAX) {
    skipped = true
    // 仍要记指纹：否则它会被漂移比对误判成「期间被删」
    return { id, name, size, mtimeMs: st.mtimeMs, skipped, reason: 'too-large', defects, suppressed, domain: domainOfId(id) }
  }

  let raw = ''
  try { raw = await readFile(fp, 'utf8') } catch {
    return { id, name, size, skipped: true, reason: 'read-failed', defects, suppressed, domain: domainOfId(id) }
  }
  const masked = maskCodeLines(raw)
  const rawLines = raw.split('\n')
  const offsets = new Array(rawLines.length)
  let acc = 0
  for (let i = 0; i < rawLines.length; i++) { offsets[i] = acc; acc += rawLines[i].length + 1 }

  // 占位串（值位才算缺陷）
  // 表格：必须有分隔行才算「结构化表」；无表头结构的片段表（归档拆解件常见）不按值位判，
  // 否则会把「列名叫待办」当成没填的值（假红）。
  const pm = placeholderMatcher(cfg)
  let phCount = 0
  let tableStructured = false
  const recordPlaceholder = (i, line) => {
    phCount++
    if (phCount === 1) {
      defects.push(mkDefect('placeholder', i + 1, line, familyMeta('placeholder', cfg), { occurrences: 1 }))
    } else {
      const d = defects[defects.length - 1]
      if (d.family === 'placeholder') d.occurrences = phCount
    }
  }
  // 表格结构判定：markdown 表是「表头行 → 分隔行 → 数据行」。
  // 关键：分隔行在表头行之后 ⇒ 必须先记住「分隔行之前那一行」才是列名集合。
  let headerCells = null
  let pendingHeaderCells = null
  for (let i = 0; i < masked.length; i++) {
    const line = masked[i]
    const trimmed = line.trim()
    if (trimmed.startsWith('|')) {
      const cells = trimmed.split('|').slice(1, -1).map(c => stripWrap(c))
      if (isTableSeparator(trimmed)) {
        // 分隔行：它之前那一行是表头
        tableStructured = true
        headerCells = pendingHeaderCells
        pendingHeaderCells = null
        continue
      }
      if (!tableStructured) {
        // 还没遇到分隔行：这一行只可能是表头候选，先记住
        pendingHeaderCells = cells
        suppressed.placeholderCellNoHit++
        continue
      }
      let hit = false
      for (let ci = 0; ci < cells.length; ci++) {
        if (!pm.isExact(cells[ci])) continue
        // 该格若与表头列名相同 ⇒ 它是「这一列本来就是待办/占位」的定义行，不是没填的值
        if (headerCells && headerCells[ci] && stripWrap(headerCells[ci]) === cells[ci]) { suppressed.placeholderColumnName++; continue }
        hit = true
        break
      }
      if (hit) recordPlaceholder(i, line)
      else suppressed.placeholderCellNoHit++
      continue
    }
    // 非表格行
    if (!pm.isLoose(line)) { tableStructured = false; headerCells = null; pendingHeaderCells = null; continue }
    if (placeholderInValue(line, pm)) recordPlaceholder(i, line)
    else suppressed.placeholderProse++
    tableStructured = false
    headerCells = null
    pendingHeaderCells = null
  }

  // JSON 可解析性
  if (/\.json$/i.test(fp)) {
    try { JSON.parse(raw) } catch (e) {
      defects.push(mkDefect('json-parse', null, String(e.message).slice(0, 120), familyMeta('json-parse', cfg)))
    }
  }

  // wikilink 断链（只在掩码后的正文里找）
  const brokenSet = new Map()
  for (let i = 0; i < masked.length; i++) {
    const line = masked[i]
    if (!line.includes('[[')) continue
    const re = /\[\[([^\]]+)\]\]/g
    let m
    while ((m = re.exec(line))) {
      let t = m[1].trim().split('|')[0].trim().split('#')[0].trim()
      if (!t || isPageMarker(t)) continue
      if (!plausibleWikiTarget(t)) {
        // 默认：目标须像条目名（不含空格）⇒ 本库里的 OCR 表格引用（[[表格1 行1]]）不算断链。
        // 若某库的条目名确实带空格，可在基线里开 allowSpaceTargets（仍要求像文件名）。
        const allowSpace = cfg?.families?.['broken-links']?.allowSpaceTargets === true
        if (!(allowSpace && /\.[A-Za-z0-9]{1,8}$/.test(t))) { suppressed.wikilinkShape++; continue }
      }
      const nt = normalizeTarget(t)
      if (nt && !index.entryNames.has(nt)) brokenSet.set(t, { target: t, line: i + 1, snippet: line })
    }
  }
  if (brokenSet.size > 0) {
    const first = [...brokenSet.values()][0]
    defects.push(mkDefect('broken-links', first.line, first.snippet, familyMeta('broken-links', cfg), {
      targets: [...brokenSet.keys()].slice(0, 10),
      occurrences: brokenSet.size,
    }))
  }

  // 相对路径死链
  // 语义兜底：先按「文件所在目录」解析；再按「库源根」解析（很多文档用根相对写法）。
  // 两者都落空才判死链 —— 否则会把根相对写法误报成死链（假红）。
  const relSet = new Map()
  for (let i = 0; i < masked.length; i++) {
    const line = masked[i]
    if (!line.includes('](')) continue
    const re = /\]\(\s*([^)\s]+)/g
    let m
    while ((m = re.exec(line))) {
      const t = m[1].trim()
      if (/^(https?:|#|\/)/.test(t)) continue
      if (!plausibleRelativeTarget(t)) { suppressed.relativeNonPath++; continue }
      let alive = false
      try {
        const stt = await stat(join(dirname(fp), t))
        alive = stt.isFile() || stt.isDirectory()
      } catch { alive = false }
      if (!alive) {
        try {
          const stt2 = await stat(join(kbRoot, t))
          alive = stt2.isFile() || stt2.isDirectory()
        } catch { alive = false }
        if (alive) { suppressed.relativeRootRelative++; continue }
      }
      if (!alive) relSet.set(t, { target: t, line: i + 1, snippet: line })
    }
  }
  if (relSet.size > 0) {
    const first = [...relSet.values()][0]
    // 可理解性增强：目标「其实存在，只是相对层级/位置写错」时给出候选位置。
    const candidates = []
    for (const r of relSet.values()) {
      const base = (r.target.split('/').pop() || '').split('#')[0]
      const hits = byBase ? byBase.get(base) : null
      if (!hits) continue
      for (const h of hits) {
        if (h === id) continue
        if (!candidates.includes(h)) candidates.push(h)
      }
    }
    const hint = candidates.length > 0
      ? `目标其实存在，只是相对层级/位置写错；候选位置：${candidates.slice(0, 3).join('、')}`
      : '库内没有任何同名文件 ⇒ 目标可能已被删除或改名。'
    defects.push(mkDefect('relative-dead', first.line, first.snippet, familyMeta('relative-dead', cfg), {
      targets: [...relSet.keys()].slice(0, 10),
      candidates: candidates.slice(0, 5),
      hint,
      occurrences: relSet.size,
    }))
  }

  // 「只读前 8KB 会漏掉」的深度标记：证据行是否落在预览窗口之外
  for (const d of defects) {
    if (d.line && d.line <= masked.length && offsets[d.line - 1] >= PREVIEW_BYTES) d.beyondPreview = true
  }
  return { id, name, size, mtimeMs: st.mtimeMs, skipped, defects, suppressed, domain: domainOfId(id) }
}

/**
 * 扫描期间库变了多少？—— 精确比对（不靠 IO 错误计数，那个口径会漏掉「内容被改」）。
 * 成本：一次目录遍历 + 一轮 stat（实测 6 万文件 ≈ 1 秒，相对 12–16 秒的扫描可接受）。
 * @param before Map<id, {mtimeMs, size}> 扫描开始时读到的条目指纹
 */
async function measureDrift(kbRoot, cfg, before) {
  const errors = { readdirFailures: 0 }
  const files = await collectAllFilesForScan(kbRoot, cfg, errors)
  const after = new Map()
  for (const fp of files) {
    const id = relative(kbRoot, fp).split(sep).join('/')
    try {
      const st = await stat(fp)
      after.set(id, { mtimeMs: st.mtimeMs, size: st.size })
    } catch { /* 期间被删 ⇒ 记进 removed */ }
  }
  let added = 0, removed = 0, modified = 0
  for (const [id, v] of after) {
    const b = before.get(id)
    if (!b) { added++; continue }
    if (b.mtimeMs !== v.mtimeMs || b.size !== v.size) modified++
  }
  for (const id of before.keys()) if (!after.has(id)) removed++
  return {
    added, removed, modified,
    total: added + removed + modified,
    readdirFailures: errors.readdirFailures,
  }
}

/**
 * 知识图谱：两种链接语法都收（wikilink + markdown 相对路径），frontmatter 作属性。
 *
 * 口径纪律：
 *   - 边只连真实存在的条目；指向不存在目标的是 dangling（单独计数，不进图）
 *   - frontmatter 的 project_id / doc_class 等只作属性，不建边（避免造出假的连接）
 *   - 统计一律带分母
 */
let graphCache = { root: null, key: null, at: 0, data: null, positions: null }

async function getGraph(kbRoot, cfg, opts = {}) {
  const domain = opts.domain || ''
  const maxNodes = Math.max(50, Math.min(4000, Number(opts.maxNodes) || 1200))
  // 范围：默认只画「知识区」（活跃 + 在途），**排除生成区与归档区** ——
  // 生成物里是提取文本与表格（带 M3 段落锚点），归档区是历史快照；
  // 把它们画进「知识图谱」会把图谱的信号冲掉。被排除的量会如实上报，不静默丢弃。
  const scope = opts.scope || 'knowledge'
  const scopeZones = scope === 'all' ? null : new Set(scope === 'active' ? ['active'] : ['active', 'scratch'])
  // Obsidian 默认**不索引点开头的目录**（.scratch / .rsi / .git …）⇒
  // 那些目录里的文件在 Obsidian 里不存在，指向它们的链接在 Obsidian 里也是未解析。
  // 图谱默认跟 Obsidian 对齐（hidden='exclude'）；includeHidden=true 才把隐藏目录纳入。
  const includeHidden = opts.hidden === 'include'
  const errors = { readdirFailures: 0 }
  const allFiles = await collectAllFilesForScan(kbRoot, cfg, errors)
  const relOf = (fp) => relative(kbRoot, fp).split(sep).join('/')
  const isHiddenPath = (rel) => rel.split('/').some(seg => seg.startsWith('.'))
  const domainScoped = (domain ? allFiles.filter(fp => relOf(fp).startsWith(domain + '/')) : allFiles)
    .filter(fp => includeHidden || !isHiddenPath(relOf(fp)))
  const scoped = scopeZones ? domainScoped.filter(fp => scopeZones.has(zoneOf(relOf(fp), cfg))) : domainScoped
  const excludedByScope = domainScoped.length - scoped.length

  const contentOf = new Map()
  const idOf = new Map()
  for (const fp of scoped) {
    const id = relative(kbRoot, fp).split(sep).join('/')
    idOf.set(id, fp)
  }
  // 只读参与图谱的文本条目；二进制/超大跳过（它们不会有链接）
  for (const [id, fp] of idOf) {
    try {
      const st = await stat(fp)
      if (st.size > DEEP_READ_MAX) continue
      if (!GRAPH_EXT.has(extname(fp).toLowerCase())) continue
      contentOf.set(id, await readFile(fp, 'utf8'))
    } catch { /* 期间被删 ⇒ 跳过 */ }
  }

  const graph = await buildGraph(kbRoot, [...idOf.keys()], contentOf)
  // 布局只对「有连接」的节点做（孤立点没有位置意义）
  const linked = new Set()
  for (const e of graph.edges) { linked.add(e.from); linked.add(e.to) }
  const layoutIds = [...linked].slice(0, maxNodes)
  const positions = layoutGraph(graph, layoutIds, { width: 1400, height: 900 })

  return {
    root: kbRoot,
    domain,
    scope,
    excludedByScope,
    graph,
    positions: Object.fromEntries(positions),
    // 布局覆盖了多少（没覆盖的节点在图上没坐标）
    layoutCoverage: { positioned: positions.size, connected: linked.size, total: graph.nodes.length },
    errors,
  }
}

/**
 * 全库深度巡检 + 态势聚合。
 * 覆盖三件事：① 缺陷是否真（去噪 + 取证）② 缺陷在哪（域/区）③ 探针有没有深入（象限）。
 */
async function scanPosture(kbRoot, cfg) {
  // 快照语义：结果永远标注「基于哪个时刻的库」，并报告扫描期间库发生的变动。
  // 没有这个，任何结论都无法回答「这是在写了一半的库上算出来的吗」。
  const startedAt = new Date().toISOString()
  const scanErrors = { readdirFailures: 0, readFailures: 0, vanished: 0 }
  const files = await collectAllFilesForScan(kbRoot, cfg, scanErrors)
  const index = await buildWikiIndex(kbRoot, files)
  const byBase = new Map()
  for (const fp of files) {
    const id = relative(kbRoot, fp).split(sep).join('/')
    const base = basename(fp)
    if (!byBase.has(base)) byBase.set(base, [])
    byBase.get(base).push(id)
  }
  const { known, sources, reportSources, markingSources } = buildKnownSet(kbRoot, cfg)
  const defects = []
  const suppressedTotal = { placeholderProse: 0, placeholderCellNoHit: 0, placeholderColumnName: 0, wikilinkShape: 0, relativeNonPath: 0, relativeRootRelative: 0 }
  const zoneCounts = { active: 0, archive: 0, generated: 0, vendor: 0, scratch: 0 }
  const domainStats = new Map()
  let skippedLarge = 0
  const skippedFiles = []
  let inScopeEntries = 0
  let outScopeEntries = 0
  let beyondPreview = 0
  const fingerprints = new Map()   // 扫描时读到的每个条目指纹（用于事后漂移比对）

  for (const fp of files) {
    const id = relative(kbRoot, fp).split(sep).join('/')
    const zone = zoneOf(id, cfg)
    zoneCounts[zone] = (zoneCounts[zone] || 0) + 1
    const scopeHit = inProbeScope(id, cfg.probe.scope)
    if (scopeHit === true) inScopeEntries++
    else if (scopeHit === false) outScopeEntries++

    const res = await scanOneFile(kbRoot, fp, cfg, index, byBase)
    if (res.mtimeMs) fingerprints.set(res.id, { mtimeMs: res.mtimeMs, size: res.size })
    if (res.skipped) {
      if (res.reason === 'read-failed') scanErrors.readFailures++
      else if (res.reason === 'vanished') scanErrors.vanished++
      else skippedLarge++
      if (skippedFiles.length < 50) skippedFiles.push({ id: res.id, size: res.size, reason: res.reason || 'read-failed' })
    }
    for (const k of Object.keys(suppressedTotal)) suppressedTotal[k] += res.suppressed[k] || 0

    const knownHit = isKnownPath(id, known)
    let stat = domainStats.get(res.domain)
    if (!stat) { stat = { domain: res.domain, domainName: res.domain === '__root__' ? '根目录' : res.domain, entries: 0, defects: 0, blind: 0, missed: 0, known: 0, nobase: 0, families: {} }; domainStats.set(res.domain, stat) }
    stat.entries++

    for (const d of res.defects) {
      const quadrant = cfg.probe.scope.length === 0
        ? QUADRANT.nobase
        : (knownHit ? QUADRANT.known : (scopeHit ? QUADRANT.missed : QUADRANT.blind))
      const rec = {
        id,
        path: id,
        domain: res.domain,
        zone,
        family: d.family,
        label: d.label,
        severity: d.severity,
        line: d.line,
        snippet: d.snippet,
        targets: d.targets || null,
        candidates: d.candidates || null,
        hint: d.hint || null,
        occurrences: d.occurrences || 1,
        beyondPreview: !!d.beyondPreview,
        why: d.why,
        action: d.action,
        probe: { inScope: scopeHit, known: knownHit, quadrant },
      }
      if (rec.beyondPreview) beyondPreview++
      defects.push(rec)
      stat.defects++
      stat.families[d.family] = (stat.families[d.family] || 0) + 1
      if (quadrant === QUADRANT.blind) stat.blind++
      else if (quadrant === QUADRANT.missed) stat.missed++
      else if (quadrant === QUADRANT.known) stat.known++
      else stat.nobase++
    }
  }

  const quadrants = { [QUADRANT.blind]: 0, [QUADRANT.missed]: 0, [QUADRANT.known]: 0, [QUADRANT.nobase]: 0 }
  const families = {}
  const zones = {}
  for (const d of defects) {
    quadrants[d.probe.quadrant] = (quadrants[d.probe.quadrant] || 0) + 1
    families[d.family] = (families[d.family] || 0) + 1
    zones[d.zone] = (zones[d.zone] || 0) + 1
  }
  // 排序：先「现在该不该修」（区域），再「探针有没有深入」（象限），再严重度。
  const zoneRank = { active: 0, scratch: 1, generated: 2, vendor: 3, archive: 4 }
  const quadRank = { [QUADRANT.blind]: 0, [QUADRANT.missed]: 1, [QUADRANT.known]: 2, [QUADRANT.nobase]: 3 }
  const sevRank = { high: 0, medium: 1, low: 2 }
  defects.sort((a, b) => {
    const z = (zoneRank[a.zone] ?? 9) - (zoneRank[b.zone] ?? 9)
    if (z !== 0) return z
    const q = (quadRank[a.probe.quadrant] ?? 9) - (quadRank[b.probe.quadrant] ?? 9)
    if (q !== 0) return q
    const s = (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9)
    if (s !== 0) return s
    return a.id.localeCompare(b.id)
  })

  const finishedAt = new Date().toISOString()
  // 精确漂移：扫描期间库真的变了多少处（新增/删除/改内容）
  let drift = { added: 0, removed: 0, modified: 0, total: 0, readdirFailures: 0 }
  try {
    drift = await measureDrift(kbRoot, cfg, fingerprints)
  } catch {
    drift.total = (scanErrors.vanished || 0) + (scanErrors.readFailures || 0)
    drift.readdirFailures = scanErrors.readdirFailures || 0
  }
  return {
    root: kbRoot,
    scannedAt: finishedAt,
    snapshot: {
      startedAt,
      finishedAt,
      durationMs: Math.max(0, new Date(finishedAt).getTime() - new Date(startedAt).getTime()),
      // 扫描期间库变了多少处（0 = 期间库是静止的，结果可直接当基线）
      drift,
      churn: drift.total,
      // 期间库在动 ⇒ 结果只是那一刻的快照，不是稳定结论
      concurrent: drift.total > 0,
      note: drift.total > 0
        ? `扫描期间库发生变化（新增 ${drift.added} · 删除 ${drift.removed} · 改内容 ${drift.modified}），结果是那一刻的快照`
        : '扫描期间库无变化，结果可直接当基线',
    },
    totals: {
      entries: files.length,
      skippedLarge,
      defects: defects.length,
      beyondPreview,
      zones: zoneCounts,
    },
    scanErrors,
    skippedFiles,
    probe: {
      name: cfg.probe.name || '（未配置探针基线）',
      scope: cfg.probe.scope,
      scopeEntries: cfg.probe.scope.length ? inScopeEntries : null,
      outOfScopeEntries: cfg.probe.scope.length ? outScopeEntries : null,
      knownPaths: known.size,
      reports: reportSources,
      markingSourceCount: markingSources.length,
      markingSources: markingSources.slice(0, 10),
      sourceCount: sources.length,
    },
    quadrants,
    families,
    zones,
    domains: [...domainStats.values()].sort((a, b) => b.defects - a.defects || b.entries - a.entries),
    suppressed: suppressedTotal,
    defects,
  }
}

/** 态势结果缓存（TTL 120s）：全库深扫不便宜，别每次点按钮都重扫。 */
let postureCache = { root: null, at: 0, data: null }
const POSTURE_TTL = 120 * 1000

async function getPosture(kbRoot, force = false) {
  const now = Date.now()
  if (!force && postureCache.root === kbRoot && postureCache.data && now - postureCache.at < POSTURE_TTL) {
    return { ...postureCache.data, cached: true }
  }
  const cfg = loadBaseline()
  const data = await scanPosture(kbRoot, cfg)
  postureCache = { root: kbRoot, at: now, data }
  return { ...data, cached: false }
}

/** 巡检（兼容接口）：用与态势层同一套判据，避免旧口径（只读前 8KB、散文占位当缺陷）误导。 */
async function inspectLibrary(kbRoot) {
  const cfg = loadBaseline()
  const allFiles = await collectAllFilesForScan(kbRoot, cfg)
  const index = await buildWikiIndex(kbRoot, allFiles)
  // 候选位置要靠「同名文件索引」⇒ 必须与扫描同源地构造，否则 hint 会给出「库内无同名文件」的错误诊断
  const byBase = new Map()
  for (const fp of allFiles) {
    const id = relative(kbRoot, fp).split(sep).join('/')
    const base = basename(fp)
    if (!byBase.has(base)) byBase.set(base, [])
    byBase.get(base).push(id)
  }
  const data = loadAnnotations()
  const existing = new Set(data.annotations.filter(a => a.origin === 'auto').map(a => a.file + '\u0000' + a.rule))
  const defects = []
  let autoCommented = 0
  let autoCapped = 0
  for (const fp of allFiles) {
    const res = await scanOneFile(kbRoot, fp, cfg, index, byBase)
    if (res.defects.length > 0) {
      defects.push({
        id: res.id,
        name: res.name,
        title: res.name,
        domain: res.domain,
        kinds: res.defects.map(d => d.family),
        defects: res.defects.map(d => ({ family: d.family, label: d.label, severity: d.severity, line: d.line, snippet: d.snippet, why: d.why, action: d.action, candidates: d.candidates || null, hint: d.hint || null })),
      })
    }
    // 非缺陷能收敛 → 自动评论（陈旧）。当前仅「陈旧」干净可用：
    // 「孤立」在无 wikilink 生态的库上恒真、「标题不一致」在结构化文件名的库上过噪，暂不自动评论。
    let st
    try {
      st = await stat(fp)
    } catch {
      continue // 文件在扫描期间被删 ⇒ 跳过，不让整个巡检崩掉
    }
    const staleMonths = monthsSince(st.mtime)
    if (staleMonths >= STALE_MONTHS && autoCommented < AUTO_COMMENT_CAP) {
      const key = fp + '\u0000stale'
      if (!existing.has(key)) {
        data.annotations.push({
          id: randomUUID(), file: fp, quote: '',
          comment: autoCommentText('stale', { staleMonths, updatedAt: fmtDate(st.mtime) }),
          origin: 'auto', rule: 'stale', createdAt: new Date().toISOString(),
        })
        existing.add(key)
        autoCommented++
      }
    } else if (staleMonths >= STALE_MONTHS) {
      autoCapped++
    }
  }
  saveAnnotations(data)
  defects.sort((a, b) => a.id.localeCompare(b.id))
  return { total: allFiles.length, defects, autoCommented, autoCapped, criteria: 'posture-v2' }
}

// ---------------------------------------------------------------------------
// 工具定义（原始 ToolDefinition；defineTool 产物同构）。
// ---------------------------------------------------------------------------

const entrySchema = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string' }, domain: { type: 'string' }, domainName: { type: 'string' },
    title: { type: 'string' }, summary: { type: 'string' },
    updatedAt: { type: 'string' }, status: { type: 'string' },
  },
  required: ['id', 'domain', 'domainName', 'title', 'summary', 'updatedAt', 'status'],
}

const annotationSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    id: { type: 'string' }, file: { type: 'string' }, quote: { type: 'string' },
    comment: { type: 'string' }, origin: { type: 'string' }, rule: { type: 'string' },
    createdAt: { type: 'string' },
  },
  required: ['id', 'file', 'quote', 'comment'],
}

/**
 * 插件配置：kbRoot 指向使用者的知识库根目录（默认源；运行时可在 UI 换源）。
 * Schemastery 由宿主提供；在 linked（软链）本地安装下不可解析，动态导入 +
 * 优雅降级：发布安装有 Config UI，软链测试退化为读取原始 config.kbRoot。
 */
let Config
try {
  const { default: Schema } = await import('@deepseek-ai/schemastery')
  Config = Schema.object({
    kbRoot: Schema.string().description('知识库根目录绝对路径；插件扫描该目录，顶层目录为域、文件为条目').default(''),
  })
} catch {
  Config = undefined
}

export { Config }
// inject 必须声明 webServer：客户端页面里的 fetch('/api/...') 打到的是本地 web server。
// 少了它 ⇒ ctx.inject(['webServer'], …) 永不回调 ⇒ 面板一律「接入失败」。
export const inject = ['tools', 'webServer']

// 导出扫描内核（供工具链/测试直接对任意库源跑同一套态势计算，不依赖运行时根目录）。
export { scanPosture, loadBaseline, getPosture, getGraph }

export function apply(ctx, config = {}) {
  const defaultRoot = typeof config.kbRoot === 'string' ? config.kbRoot : ''

  // 换源持久化：优先读插件自己的状态文件，否则回落 config.kbRoot。
  let currentRoot = defaultRoot
  /** 状态文件的 mtime:size 指纹，用来发现「库源被外部改了」。 */
  let sourceStamp = null
  if (existsSync(STATE_FILE)) {
    try {
      const saved = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
      if (saved && typeof saved.root === 'string' && saved.root) currentRoot = saved.root
    } catch { /* 忽略损坏的状态文件 */ }
  }
  // 环境变量覆盖（调试/工具链用，不落盘）：BTKB_ROOT 指向的库优先于状态文件。
  if (typeof process.env.BTK_ROOT === 'string' && process.env.BTK_ROOT.trim()) {
    currentRoot = process.env.BTK_ROOT.trim()
  }
  sourceStamp = stateFileStamp()

  function persistRoot(root) {
    try {
      writeFileSync(STATE_FILE, JSON.stringify({ root }, null, 2))
      sourceStamp = stateFileStamp()
      return true
    } catch {
      return false
    }
  }

  /* ---- 库源变更感知 ----------------------------------------------------
   * 为什么需要：库源是模块级状态，只在插件加载时读一次 ⇒ 用户（或另一个会话、
   * 或一次手工编辑）改了 .kb-source.json 之后，运行中的宿主仍拿着旧值。
   * 实测踩到：把库源从 skills 子目录改回工作区根后，插件仍报 61 条，
   * 而真实库是 3.2 万条 —— 差 500 倍，且没有任何提示。
   * 修法：记住状态文件的 mtime+size；每次用库源前若发现变了就重读。
   * 代价：一次 stat（微秒级）。
   */
  function stateFileStamp() {
    try {
      const st = statSync(STATE_FILE)
      return `${st.mtimeMs}:${st.size}`
    } catch {
      return null
    }
  }

  /** 库源可能已被外部改动 ⇒ 需要时重读。返回当前库源。 */
  function currentRootIfFresh() {
    const stamp = stateFileStamp()
    if (stamp !== sourceStamp) {
      const fresh = defaultRoot
      try {
        const saved = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
        if (saved && typeof saved.root === 'string' && saved.root) currentRoot = saved.root
        else currentRoot = fresh
      } catch {
        currentRoot = fresh
      }
      sourceStamp = stamp
    }
    // 环境变量优先级最高（调试用）
    if (typeof process.env.BTK_ROOT === 'string' && process.env.BTK_ROOT.trim()) {
      currentRoot = process.env.BTK_ROOT.trim()
    }
    return currentRoot
  }

  /**
   * LLM Wiki 关联视图：源 → 知识页 → 索引 的机读结构。
   *
   * 识别规则见 llmwiki.js：知识页顶部的 `> Raw:` / `> Sources:` / `> Updated:` 标记，
   * index 页是「表格第一列为条目链接」的 markdown 表。
   */
  async function getLlmWiki(root, cfg) {
    const errors = { readdirFailures: 0 }
    const files = await collectAllFilesForScan(root, cfg, errors)
    const existingIds = new Set(files.map(fp => relative(root, fp).split(sep).join('/')))
    const contentOf = new Map()
    for (const fp of files) {
      const id = relative(root, fp).split(sep).join('/')
      try {
        const st = await stat(fp)
        if (st.size > DEEP_READ_MAX) continue
        if (!GRAPH_EXT.has(extname(fp).toLowerCase())) continue
        contentOf.set(id, await readFile(fp, 'utf8'))
      } catch { /* 期间被删 ⇒ 跳过 */ }
    }
    const wiki = buildLlmWikiGraph(root, contentOf, existingIds)
    return {
      root,
      stats: wiki.stats,
      pages: wiki.pages,
      sources: wiki.sources,
      indexes: wiki.indexes,
      edges: wiki.edges,
      danglingIndex: wiki.danglingIndex,
      unlistedPages: wiki.unlistedPages,
      errors,
    }
  }

  /** 当前库是不是一个 Obsidian vault（往上找 .obsidian）⇒ 插件安装的目标。 */
  async function detectVaultRoot(root) {
    const found = await findVaultRoot(root)
    return found || root
  }

  const kbListDomains = {
    name: 'kb_list_domains',
    description: 'List the domains (top-level folders) of the local knowledge base, each with its entry count. Call this first to discover what is available.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          domains: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: { id: { type: 'string' }, name: { type: 'string' }, count: { type: 'integer' } },
              required: ['id', 'name', 'count'],
            },
          },
        },
        required: ['domains'],
      },
      render: (_a, value) => [{ type: 'text', text: value.domains.map(d => `- ${d.name} (${d.count})`).join('\n') || '(无知识域)' }],
    },
    async execute() {
      const kb = await scanTopLevel(currentRootIfFresh())
      return { domains: kb.domains.map(d => ({ id: d.id, name: d.name, count: d.count })) }
    },
  }

  const kbListEntries = {
    name: 'kb_list_entries',
    description: 'List or search knowledge entries in the local knowledge base. Optionally filter by domain id (fast) and fuzzy-match a query against titles and summaries. Prefer a domain id from kb_list_domains for large libraries.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Optional domain id from kb_list_domains; limits the scan to one domain.' },
        query: { type: 'string', description: 'Optional search text; case-insensitive substring match on titles and summaries.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { entries: { type: 'array', items: entrySchema } }, required: ['entries'] },
      render: (_a, value) => [{ type: 'text', text: value.entries.length === 0 ? '(无匹配条目)' : value.entries.map(e => `- [${e.domainName}] ${e.title} — ${e.summary}`).join('\n') }],
    },
    async execute(args) {
      const query = typeof args.query === 'string' ? args.query : ''
      const domainFilter = typeof args.domain === 'string' ? args.domain : ''
      const domains = await scanFlatDomains(currentRootIfFresh(), domainFilter)
      const result = []
      for (const domain of domains) {
        for (const entry of domain.entries) {
          if (matches(entry, query)) result.push(summarize(domain, entry))
        }
      }
      return { entries: result }
    },
  }

  const kbGetEntry = {
    name: 'kb_get_entry',
    description: 'Get one knowledge entry in full: content, backlinks, defects (empty/placeholder/broken-links/relative-dead) and git status.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Entry id from kb_list_entries (its file path relative to the library root).' } },
      required: ['id'], additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          id: { type: 'string' }, domain: { type: 'string' }, domainName: { type: 'string' },
          title: { type: 'string' }, content: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          backlinks: { type: 'array', items: { type: 'string' } },
          brokenLinks: { type: 'array', items: { type: 'string' } },
          relativeDead: { type: 'array', items: { type: 'string' } },
          orphan: { type: 'boolean' }, empty: { type: 'boolean' }, placeholder: { type: 'boolean' },
          staleMonths: { type: 'integer' }, git: { type: 'string' },
          updatedAt: { type: 'string' }, status: { type: 'string' },
        },
        required: ['id', 'domain', 'domainName', 'title', 'content', 'tags', 'backlinks', 'updatedAt', 'status'],
      },
      render: (_a, value) => [{ type: 'text', text: [`# ${value.title}`, `(${value.domainName} · ${value.updatedAt} · git:${value.git})`, '', value.content, '', `反向链接: ${value.backlinks.join('、') || '—'}`, `断链: ${value.brokenLinks.join('、') || '—'}`].join('\n') }],
    },
    async execute(args) {
      const entry = await readEntry(currentRootIfFresh(), args.id)
      if (!entry) throw new Error(`entry "${args.id}" not found`)
      return entry
    },
  }

  const kbListAnnotations = {
    name: 'kb_list_annotations',
    description: 'List annotations (highlights + comments + auto-comments) in the knowledge base. Optionally filter by entry id and origin (human/auto). This is the feedback layer for review direction; it never modifies library content.',
    parameters: {
      type: 'object',
      properties: {
        entry: { type: 'string', description: 'Optional entry id; filters annotations to one entry.' },
        origin: { type: 'string', description: 'Optional origin filter: "human" (manual highlight+comment) or "auto" (auto-comment from inspection).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { annotations: { type: 'array', items: annotationSchema } }, required: ['annotations'] },
      render: (_a, value) => [{ type: 'text', text: value.annotations.length === 0 ? '(无标注)' : value.annotations.map(a => `- [${a.origin || 'human'}] ${a.comment || a.quote} (${a.file})`).join('\n') }],
    },
    async execute(args) {
      const data = loadAnnotations()
      let list = data.annotations
      if (typeof args.entry === 'string' && args.entry) {
        const file = join(currentRootIfFresh(), args.entry)
        list = list.filter(a => a.file === file)
      }
      if (typeof args.origin === 'string' && args.origin) {
        list = list.filter(a => (a.origin || 'human') === args.origin)
      }
      return { annotations: list }
    },
  }

  const kbListDefects = {
    name: 'kb_list_defects',
    description: 'List verified defects in the knowledge base with evidence (file, line, snippet), severity, explanation and probe relation (quadrant). Use quadrant="probe-blind" to find defects the rectification probe never looked at (outside its scope and not recorded), quadrant="probe-missed" for defects inside its scope but unrecorded. Call kb_posture first for the overview.',
    parameters: {
      type: 'object',
      properties: {
        quadrant: { type: 'string', enum: ['probe-blind', 'probe-missed', 'probe-known', 'no-baseline'], description: 'Filter by relation to the rectification probe.' },
        domain: { type: 'string', description: 'Optional domain (top-level folder) filter.' },
        family: { type: 'string', description: 'Optional defect family filter: empty/placeholder/broken-links/relative-dead/json-parse.' },
        zone: { type: 'string', enum: ['active', 'archive', 'generated', 'vendor', 'scratch'], description: 'Optional zone filter; "active" is what deserves fixing now.' },
        limit: { type: 'integer', description: 'Max defects to return (default 100).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          total: { type: 'integer' },
          returned: { type: 'integer' },
          // DSH 的 schema 子集只接受 additionalProperties: 布尔（带类型的 map 会被拒）⇒ 类型信息放 description
          quadrants: { type: 'object', additionalProperties: true, description: '象限 → 条数（整数）。键：probe-blind / probe-missed / probe-known / no-baseline' },
          defects: {
            type: 'array',
            items: {
              type: 'object', additionalProperties: false,
              properties: {
                id: { type: 'string' }, domain: { type: 'string' }, zone: { type: 'string' },
                family: { type: 'string' }, label: { type: 'string' }, severity: { type: 'string' },
                line: { type: 'integer' }, snippet: { type: 'string' }, targets: { type: 'array', items: { type: 'string' } },
                candidates: { type: 'array', items: { type: 'string' } }, hint: { type: 'string' },
                occurrences: { type: 'integer' }, beyondPreview: { type: 'boolean' },
                why: { type: 'string' }, action: { type: 'string' },
                quadrant: { type: 'string' }, inScope: { type: 'boolean' }, known: { type: 'boolean' },
              },
              required: ['id', 'domain', 'zone', 'family', 'severity', 'why', 'action', 'quadrant'],
            },
          },
        },
        required: ['total', 'returned', 'defects'],
      },
      render: (_a, value) => [{ type: 'text', text: value.defects.length === 0
        ? '(无匹配缺陷)'
        : value.defects.map(d => [
          `- [${d.quadrant}] ${d.id}${d.line ? ':' + d.line : ''} · ${d.label}（${d.severity}）`,
          d.snippet ? `  ${d.snippet}` : '',
          `  判据：${d.why}`,
          `  建议：${d.action}`,
          d.hint ? `  ${d.hint}` : '',
          (d.candidates && d.candidates.length && !d.hint) ? `  候选位置：${d.candidates.join('、')}` : '',
        ].filter(Boolean).join('\n')).join('\n') }],
    },
    async execute(args) {
      const data = await getPosture(currentRootIfFresh())
      const limit = Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 1000) : 100
      let list = data.defects
      if (args.quadrant) list = list.filter(d => d.probe.quadrant === args.quadrant)
      if (args.domain) list = list.filter(d => d.domain === args.domain)
      if (args.family) list = list.filter(d => d.family === args.family)
      if (args.zone) list = list.filter(d => d.zone === args.zone)
      const out = list.slice(0, limit).map(d => ({
        id: d.id, domain: d.domain, zone: d.zone, family: d.family, label: d.label, severity: d.severity,
        line: d.line, snippet: d.snippet, targets: d.targets || undefined,
        candidates: d.candidates || undefined, hint: d.hint || undefined, occurrences: d.occurrences,
        beyondPreview: d.beyondPreview, why: d.why, action: d.action,
        quadrant: d.probe.quadrant, inScope: d.probe.inScope ?? null, known: d.probe.known,
      }))
      return { total: list.length, returned: out.length, quadrants: data.quadrants, defects: out }
    },
  }

  const kbPosture = {
    name: 'kb_posture',
    description: 'Get the defect posture of the knowledge base: full-library deep scan summary (entries, defects by family/zone, suppressed noise counts) and the rectification probe coverage (scope entries vs out-of-scope entries, quadrant counts). Use it to see what state the library is really in before drilling into defects.',
    parameters: {
      type: 'object',
      properties: { refresh: { type: 'boolean', description: 'Force a fresh scan instead of the cached result.' } },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          scannedAt: { type: 'string' },
          totals: { type: 'object', additionalProperties: true },
          probe: { type: 'object', additionalProperties: true },
          quadrants: { type: 'object', additionalProperties: true, description: '象限 → 条数（整数）。键：probe-blind / probe-missed / probe-known / no-baseline' },
          families: { type: 'object', additionalProperties: true, description: '缺陷族 → 条数（整数）。' },
          zones: { type: 'object', additionalProperties: true, description: '区域 → 条数（整数）。' },
          suppressed: { type: 'object', additionalProperties: true, description: '被抑制的噪声类别 → 条数（整数）。' },
          domains: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
        required: ['scannedAt', 'totals', 'quadrants', 'families'],
      },
      render: (_a, value) => [{ type: 'text', text: [
        `# 知识库缺陷态势 · ${value.scannedAt}`,
        `条目 ${value.totals.entries} ｜ 缺陷 ${value.totals.defects} ｜ 跳过(超大) ${value.totals.skippedLarge} ｜ 深处才可见 ${value.totals.beyondPreview}`,
        `探针：${value.probe.name} ｜ 视野内条目 ${value.probe.scopeEntries ?? '—'} ｜ 视野外 ${value.probe.outOfScopeEntries ?? '—'} ｜ 已知路径 ${value.probe.knownPaths}`,
        `象限：盲区 ${value.quadrants['probe-blind']} ｜ 漏记 ${value.quadrants['probe-missed']} ｜ 已知 ${value.quadrants['probe-known']} ｜ 无基线 ${value.quadrants['no-baseline']}`,
        `族：${Object.entries(value.families).map(([k, v]) => k + '=' + v).join(' ') || '—'}`,
        `抑制（噪声未计入缺陷）：${Object.entries(value.suppressed).map(([k, v]) => k + '=' + v).join(' ') || '—'}`,
      ].join('\n') }],
    },
    async execute(args) {
      const data = await getPosture(currentRootIfFresh(), args.refresh === true)
      return {
        scannedAt: data.scannedAt,
        totals: data.totals,
        probe: data.probe,
        quadrants: data.quadrants,
        families: data.families,
        zones: data.zones,
        suppressed: data.suppressed,
        domains: data.domains.slice(0, 40),
      }
    },
  }

  /* 知识图谱：给 agent 与 UI 共用。图谱是这个库真正的「关系视图」——
   * 态势视图告诉你「哪里有缺陷」，图谱告诉你「谁和谁有关系、谁是枢纽、谁是孤岛」。 */
  const kbGraph = {
    name: 'kb_graph',
    description: 'Build the knowledge graph of the knowledge base: nodes are entries, edges are real links (both Obsidian [[wikilinks]] and Markdown relative paths are collected), plus hub entries, orphan entries, connected clusters and dangling links. Use it to understand how the library is structured and which notes are isolated.',
    parameters: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Limit to one top-level domain (folder name). Empty = whole library.' },
        maxNodes: { type: 'integer', description: 'Max nodes to lay out (default 1200, max 4000).' },
        scope: { type: 'string', description: "Which parts of the library to graph: 'knowledge' (default: live + in-flight, excludes generated outputs and archives), 'active' (live only), or 'all' (everything, including generated text with anchor markers)." },
        hidden: { type: 'string', description: "Whether to include dot-prefixed folders (e.g. .scratch, .rsi). 'exclude' (default) matches Obsidian, which does not index hidden folders. 'include' widens the graph to them." },
        detail: { type: 'boolean', description: 'Include the full node list and edge list (large). Default false = summary only.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          root: { type: 'string' },
          stats: { type: 'object', additionalProperties: true },
          hubs: { type: 'array', items: { type: 'object', additionalProperties: true } },
          clusters: { type: 'array', items: { type: 'object', additionalProperties: true } },
          orphans: { type: 'array', items: { type: 'string' } },
          dangling: { type: 'array', items: { type: 'object', additionalProperties: true } },
          nodes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          edges: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
        required: ['root', 'stats'],
      },
      render: (_a, value) => [{ type: 'text', text: [
        `# 知识图谱 · ${value.root}`,
        `节点 ${value.stats.nodes} ｜ 边 ${value.stats.edges} ｜ 连通分量 ${value.stats.clusters}`,
        `链接语法：wikilink ${value.stats.byKind?.wikilink ?? 0} ｜ markdown ${value.stats.byKind?.markdown ?? 0} ｜ 双写 ${value.stats.byKind?.dual ?? 0}`,
        `覆盖率：wikilink ${value.stats.wikilinkCoverage?.withLinks ?? 0}/${value.stats.wikilinkCoverage?.total ?? 0} ｜ markdown ${value.stats.markdownCoverage?.withLinks ?? 0}/${value.stats.markdownCoverage?.total ?? 0}`,
        `孤立点 ${value.stats.orphans} ｜ 悬挂链接 ${value.stats.dangling} ｜ 跨域连通节点 ${value.stats.crossDomainNodes}`,
        `枢纽：${(value.hubs || []).slice(0, 8).map(h => h.id + '(' + h.degree + ')').join(' ') || '—'}`,
      ].join('\n') }],
    },
    async execute(args) {
      const g = await getGraph(currentRootIfFresh(), loadBaseline(), {
        domain: args.domain || '',
        maxNodes: args.maxNodes || 0,
        scope: args.scope || 'knowledge',
        hidden: args.hidden || 'exclude',
      })
      const out = {
        root: g.root,
        stats: g.graph.stats,
        hubs: g.graph.hubs,
        clusters: g.graph.clusters.slice(0, 30).map(c => ({ id: c.id, size: c.size, domains: c.domains })),
        orphans: g.graph.orphans.slice(0, 200),
        dangling: g.graph.dangling.slice(0, 200),
        nodes: [],
        edges: [],
      }
      if (args.detail === true) {
        out.nodes = g.graph.nodes
        out.edges = g.graph.edges
      }
      return out
    },
  }

  /* ------------------------------------------------------------------
   * 记忆工具：Claude 四层记忆（笔记层 + 注入层 + dreaming）。
   * 笔记写入是「propose」——落盘为 active，但注入层是否收录由 importance 决定；
   * dreaming 是 dry-run 默认，accept 才应用（应用前自动备份 store）。
   * ------------------------------------------------------------------ */
  const noteSchema = {
    type: 'object', additionalProperties: false,
    properties: {
      id: { type: 'string' }, type: { type: 'string' }, title: { type: 'string' },
      text: { type: 'string' }, source: { type: 'string' }, sourceKind: { type: 'string' },
      confidence: { type: 'number' }, importance: { type: 'integer' }, status: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      created: { type: 'string' }, modified: { type: 'string' },
    },
    required: ['id', 'type', 'title', 'text', 'status'],
  }

  const kbMemoryList = {
    name: 'kb_memory_list',
    description: 'List the agent\'s memory notes for the current knowledge base (Claude-style four-layer memory: notes + injected index + dreaming). Optionally filter by type (user/feedback/project/reference) or status (active/superseded/stale) or a fuzzy query.',
    parameters: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Optional note type filter.' },
        status: { type: 'string', enum: ['active', 'superseded', 'stale'], description: 'Optional note status filter.' },
        query: { type: 'string', description: 'Optional search text; case-insensitive substring match on title and text.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { notes: { type: 'array', items: noteSchema } }, required: ['notes'] },
      render: (_a, value) => [{ type: 'text', text: value.notes.length === 0 ? '(暂无记忆笔记)' : value.notes.map(n => `- [${n.type}·${n.status}] ${n.title} — ${String(n.text).replace(/\s+/g, ' ').trim().slice(0, 60)}`).join('\n') }],
    },
    async execute(args) {
      const notes = listNotes(currentRootIfFresh(), { type: args.type, status: args.status, query: args.query })
      return { notes }
    },
  }

  /* LLM Wiki 关联视图：这条知识从哪来、哪些源还没编译、索引漏了谁。 */
  const kbLlmWiki = {
    name: 'kb_llm_wiki',
    description: 'Show LLM-wiki style associations in the knowledge base: which source material each compiled wiki page came from (via the > Raw: marker), which pages are listed in the index, and which index entries point at files that do not exist. Use it to trace a claim back to its source and to check index integrity.',
    parameters: {
      type: 'object',
      properties: { limit: { type: 'integer', description: 'Max wiki pages to return (default 200).' } },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          root: { type: 'string' },
          stats: { type: 'object', additionalProperties: true },
          pages: { type: 'array', items: { type: 'object', additionalProperties: true } },
          sources: { type: 'array', items: { type: 'object', additionalProperties: true } },
          indexes: { type: 'array', items: { type: 'object', additionalProperties: true } },
          danglingIndex: { type: 'array', items: { type: 'object', additionalProperties: true } },
          unlistedPages: { type: 'array', items: { type: 'string' } },
        },
        required: ['root', 'stats'],
      },
      render: (_a, value) => [{ type: 'text', text: [
        `# LLM Wiki 关联 · ${value.root}`,
        `知识页 ${value.stats.pages} ｜ 源 ${value.stats.sources}（raw/ 下 ${value.stats.rawSources}）｜ 索引页 ${value.stats.indexes}`,
        `带源引用的页 ${value.stats.pagesWithRaw} ｜ 源文件真实存在 ${value.stats.aliveRaw}`,
        `索引覆盖 ${value.stats.indexedPages}/${value.stats.pages} ｜ 未被索引列出 ${value.stats.unlistedPages} ｜ 索引悬挂 ${value.stats.danglingIndex}`,
        ...(value.pages || []).slice(0, 10).map(p => `- ${p.id}${p.updated ? ' ｜ ' + p.updated : ''}${p.rawId ? ' ｜ 源 ' + p.rawId : ''}${p.rawId && !p.rawAlive ? '（源缺失）' : ''}`),
      ].join('\n') }],
    },
    async execute(args) {
      const g = await getLlmWiki(currentRootIfFresh(), loadBaseline())
      const limit = Math.max(1, Math.min(2000, Number(args.limit) || 200))
      return {
        root: g.root,
        stats: g.stats,
        pages: g.pages.slice(0, limit),
        sources: g.sources.slice(0, limit),
        indexes: g.indexes,
        danglingIndex: g.danglingIndex.slice(0, limit),
        unlistedPages: g.unlistedPages.slice(0, limit),
      }
    },
  }

  /* Obsidian 社区插件：浏览官方清单、看已装、装/卸。 */
  const kbObsidianPlugins = {
    name: 'kb_obsidian_plugins',
    description: 'Browse the official Obsidian community plugin registry and the plugins installed in the current vault. Use action="search" (default) to find plugins by name or id, action="installed" to list what is installed, action="install" to install one from the registry, action="uninstall" to remove an installed one. Installing writes third-party code into the vault, so it must be confirmed deliberately.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'installed', 'install', 'uninstall'], description: 'What to do (default: search).' },
        query: { type: 'string', description: 'Search text for action="search" (matches id, name, author, description).' },
        id: { type: 'string', description: 'Plugin id for action="install" / "uninstall".' },
        limit: { type: 'integer', description: 'Max results (default 50, max 200).' },
        vault: { type: 'string', description: 'Vault root (default: the library source, or the nearest ancestor containing .obsidian).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          vaultRoot: { type: 'string' },
          action: { type: 'string' },
          total: { type: 'integer' },
          results: { type: 'array', items: { type: 'object', additionalProperties: true } },
          installed: { type: 'array', items: { type: 'object', additionalProperties: true } },
          enabled: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
        required: ['action'],
      },
      render: (_a, value) => [{ type: 'text', text: [
        value.error ? `错误：${value.error}` : [
          `# Obsidian 社区插件 · ${value.action}`,
          value.total ? `官方清单共 ${value.total} 个` : '',
          value.vaultRoot ? `vault：${value.vaultRoot}` : '',
          ...(value.results || []).slice(0, 15).map(r => `- ${r.name}（${r.id}）${r.installed ? ' ✔已装' : ''} · ${r.repo}`),
          ...(value.installed || []).length ? [`已装：${value.installed.map(i => i.id + (i.enabled ? '（启用）' : '（未启用）')).join('、')}`] : [],
        ].filter(Boolean).join('\n'),
      ].join('\n') }],
    },
    async execute(args) {
      const action = args.action || 'search'
      const vaultRoot = args.vault || await detectVaultRoot(currentRootIfFresh())
      if (action === 'installed') {
        const inst = await listInstalled(vaultRoot)
        return { action, vaultRoot, installed: inst.installed, enabled: inst.enabled }
      }
      if (action === 'install') {
        const id = args.id || ''
        if (!id) return { action, vaultRoot, error: 'id is required' }
        const list = await getRegistry(STATE_DIR)
        const entry = list.find(x => x.id === id)
        if (!entry) return { action, vaultRoot, error: `插件 ${id} 不在官方清单里（只装清单内的插件）` }
        try {
          const r = await installPlugin(vaultRoot, entry, { enable: true })
          return { action, vaultRoot, results: [{ ...r }], installed: (await listInstalled(vaultRoot)).installed }
        } catch (e) {
          return { action, vaultRoot, error: String((e && e.message) || e) }
        }
      }
      if (action === 'uninstall') {
        const id = args.id || ''
        if (!id) return { action, vaultRoot, error: 'id is required' }
        try {
          const r = await uninstallPlugin(vaultRoot, id)
          return { action, vaultRoot, results: [{ ...r }], installed: (await listInstalled(vaultRoot)).installed }
        } catch (e) {
          return { action, vaultRoot, error: String((e && e.message) || e) }
        }
      }
      const list = await getRegistry(STATE_DIR)
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 50))
      const results = searchRegistry(list, args.query || '', limit)
      const inst = await listInstalled(vaultRoot).catch(() => ({ installed: [] }))
      const installedIds = new Set((inst.installed || []).map(x => x.id))
      return {
        action,
        vaultRoot,
        total: list.length,
        results: results.map(x => ({ ...x, installed: installedIds.has(x.id) })),
        installed: inst.installed || [],
      }
    },
  }

  const kbMemoryGet = {
    name: 'kb_memory_get',
    description: 'Get one memory note in full by id.',
    parameters: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Note id from kb_memory_list.' } },
      required: ['id'], additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { note: noteSchema }, required: ['note'] },
      // DSH 要求每个工具的 output 同时给 schema 与 render（缺 render ⇒ 整个插件 fiber failed）
      render: (_a, value) => [{ type: 'text', text: [
        `# ${value.note.title}`,
        `类型 ${value.note.type} ｜ 状态 ${value.note.status} ｜ 来源 ${value.note.source || '—'}`,
        value.note.text,
      ].join('\n') }],
    },
    async execute(args) {
      const note = getNote(currentRootIfFresh(), args.id)
      if (!note) throw new Error(`memory note "${args.id}" not found`)
      return { note }
    },
  }

  const kbMemoryWrite = {
    name: 'kb_memory_write',
    description: 'Write or update a memory note for the current knowledge base. A note without a source is rejected. Writing does NOT auto-inject it into the preloaded index: whether it enters the injected layer depends on importance. Provide id to update an existing note.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional: update an existing note by id.' },
        type: { type: 'string', enum: ['user', 'feedback', 'project', 'reference'], description: 'Note type (Claude Code taxonomy).' },
        title: { type: 'string', description: 'One-line title.' },
        text: { type: 'string', description: 'One actionable fact / preference / decision.' },
        source: { type: 'string', description: 'Where this came from (required).' },
        sourceKind: { type: 'string', enum: ['user', 'doc', 'tool_output', 'prior_session', 'agent_inference'], description: 'Source kind.' },
        importance: { type: 'integer', description: '1..10; high-importance notes enter the injected index.' },
        confidence: { type: 'number', description: '0..1.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
      },
      required: ['title', 'text', 'source'], additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { note: noteSchema, injected: { type: 'boolean' } }, required: ['note'] },
      // DSH 要求每个工具的 output 同时给 schema 与 render（缺 render ⇒ 整个插件 fiber failed）
      render: (_a, value) => [{ type: 'text', text: [
        `${value.injected ? '已写入并进入注入层' : '已写入'}：${value.note.title}`,
        `类型 ${value.note.type} ｜ 状态 ${value.note.status} ｜ 来源 ${value.note.source || '—'}`,
        value.note.text,
      ].join('\n') }],
    },
    async execute(args) {
      const note = writeNote(currentRootIfFresh(), args)
      const injected = buildInjected(listNotes(currentRootIfFresh()))
      return { note, injected: injected.included.includes(note.id) }
    },
  }

  const kbMemoryInjected = {
    name: 'kb_memory_injected',
    description: 'Read the injected memory index (MEMORY.md) for the current knowledge base: the small preloaded block derived from high-importance active notes, capped at 200 lines / 25KB.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, total: { type: 'integer' }, lines: { type: 'integer' }, truncated: { type: 'boolean' } }, required: ['text', 'total', 'lines', 'truncated'] },
      render: (_a, value) => [{ type: 'text', text: value.text || '(注入层为空)' }],
    },
    async execute() {
      const idx = buildInjected(listNotes(currentRootIfFresh()))
      return { text: idx.text, total: idx.total, lines: idx.lines, truncated: idx.truncated }
    },
  }

  const kbMemoryDream = {
    name: 'kb_memory_dream',
    description: 'Run an offline "dream" (consolidation pass, dry-run) over the current knowledge base memory: merge duplicates, replace stale/reversed values, correct notes against recent DSH session transcripts (with citations), and surface recurring insights. Returns a job of operations; nothing is applied until kb_memory_accept.',
    parameters: {
      type: 'object',
      properties: {
        transcripts: { type: 'boolean', description: 'Verify against DSH session transcripts (default true).' },
        maxSessions: { type: 'integer', description: 'Max recent sessions to read for verification (default 30).' },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          job: { type: 'object', additionalProperties: true },
          operations: { type: 'array', items: { type: 'object', additionalProperties: true } },
          stats: { type: 'object', additionalProperties: true },
        },
        required: ['job', 'operations', 'stats'],
      },
      render: (_a, value) => [{
        type: 'text', text: [
          `# 记忆 dream · ${value.stats.merged} 合并 ｜ ${value.stats.replaced} 替换 ｜ ${value.stats.corrected} 对账修正 ｜ ${value.stats.insights} 洞察`,
          `转录 ${value.stats.transcripts} 条 ｜ 活跃笔记 ${value.stats.notesActive} 条 ｜ job=${value.job.id}`,
          '',
          ...value.operations.map(o => `- [${o.type}] ${o.reason}${o.evidence && o.evidence.length ? ` ｜ 证据 ${o.evidence[0].sessionId}:${o.evidence[0].line}` : ''}`),
        ].join('\n'),
      }],
    },
    async execute(args) {
      const job = await dream({
        library: currentRootIfFresh(),
        transcripts: args.transcripts !== false,
        maxSessions: args.maxSessions,
      })
      await saveDreamJob(job)
      return { job: { id: job.id, createdAt: job.createdAt, library: job.library }, operations: job.operations, stats: job.stats }
    },
  }

  const kbMemoryAccept = {
    name: 'kb_memory_accept',
    description: 'Apply operations from a dream job (backs up the memory store first). Omit opIds to apply all. insight operations are never auto-applied; merge/replace mark the older note superseded, correct marks the note stale for human review.',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'Dream job id from kb_memory_dream.' },
        opIds: { type: 'array', items: { type: 'string' }, description: 'Optional operation ids to apply; omit to apply all.' },
      },
      required: ['jobId'], additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { applied: { type: 'array', items: { type: 'string' } } }, required: ['applied'] },
      render: (_a, value) => [{ type: 'text', text: [
        `已采纳 ${value.applied.length} 条记忆操作`,
        ...(value.applied.length ? value.applied.map(x => '- ' + x) : ['（无）']),
      ].join('\n') }],
    },
    async execute(args) {
      const res = await acceptDream(args.jobId, args.opIds || null, currentRootIfFresh())
      return { applied: res.applied }
    },
  }

  const kbMemoryDiscard = {
    name: 'kb_memory_discard',
    description: 'Mark a dream job as discarded (its operations are not applied).',
    parameters: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'], additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      render: (_a, value) => [{ type: 'text', text: value.ok ? '已丢弃该 dream 作业' : '丢弃失败' }],
    },
    async execute(args) {
      return { ok: await discardDream(args.jobId) }
    },
  }

  /* ------------------------------------------------------------------
   * Web 路由：挂到宿主的**本地 web server** 层（ctx.webServer）。
   *
   * 为什么不是 ctx.connection.fetch：connection 是「远程连接」层（给远程 API 用的），
   * 客户端页面里的 fetch('/api/...') 打到的是本地 web server ⇒ 路由挂在 connection 上
   * 等于没挂 ⇒ 客户端一律「接入失败 / 无法连接」。
   * 官方插件（dsh-taskboard-epic / dsh-relationship-graph / dsh-synapse）都走 webServer。
   * ------------------------------------------------------------------ */
  const ROUTE_PREFIX = '/api/beach-terminal-kb/'

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  const readBody = async (req) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return null
    }
  }

  /** 单条路由处理。rel 是去掉前缀后的相对路径（不含前导斜杠）。 */
  const handleRoute = async (rel, method, url, req, res) => {
    switch (rel) {
      case 'source': {
        if (method === 'POST') {
          const body = await readBody(req)
          if (!body) return sendJson(res, 400, { error: 'invalid JSON body' })
          const newRoot = typeof body.root === 'string' ? body.root.trim() : ''
          if (!newRoot) return sendJson(res, 400, { error: 'root is required' })
          try {
            const st = await stat(newRoot)
            if (!st.isDirectory()) return sendJson(res, 400, { error: 'path is not a directory' })
          } catch {
            return sendJson(res, 400, { error: 'directory not found' })
          }
          currentRoot = newRoot
          const persisted = persistRoot(newRoot)
          return sendJson(res, 200, { root: currentRootIfFresh(), defaultRoot, persisted })
        }
        return sendJson(res, 200, { root: currentRootIfFresh(), defaultRoot })
      }
      case 'kb':
        return sendJson(res, 200, await scanTopLevel(currentRootIfFresh()))
      case 'children': {
        const relPath = url.searchParams.get('path') || '__root__'
        return sendJson(res, 200, await listChildren(currentRootIfFresh(), relPath))
      }
      case 'entry': {
        const id = url.searchParams.get('id') || ''
        const entry = await readEntry(currentRootIfFresh(), id)
        if (!entry) return sendJson(res, 404, { error: 'entry not found' })
        return sendJson(res, 200, entry)
      }
      case 'search': {
        const q = (url.searchParams.get('q') || '').trim()
        const domain = url.searchParams.get('domain') || ''
        if (q === '') return sendJson(res, 200, { entries: [] })
        const domains = await scanFlatDomains(currentRootIfFresh(), domain)
        const result = []
        for (const d of domains) {
          for (const e of d.entries) {
            if (matches(e, q)) result.push(summarize(d, e))
          }
        }
        return sendJson(res, 200, { entries: result.slice(0, 200) })
      }
      case 'changed': {
        const gitMap = await gitStatusMap(currentRootIfFresh())
        const entries = []
        for (const [relPath, code] of gitMap) {
          if (!isSupported(relPath)) continue
          const s = await buildFileSummary(join(currentRootIfFresh(), relPath), currentRootIfFresh(), gitMap)
          if (s) entries.push(s)
        }
        entries.sort((a, b) => a.id.localeCompare(b.id))
        return sendJson(res, 200, { entries })
      }
      case 'posture': {
        const force = method === 'POST' || url.searchParams.get('refresh') === '1'
        try {
          const data = await getPosture(currentRootIfFresh(), force)
          const limit = Number(url.searchParams.get('limit') || 0)
          const payload = limit > 0 ? { ...data, defects: data.defects.slice(0, limit) } : data
          return sendJson(res, 200, payload)
        } catch (e) {
          return sendJson(res, 500, { error: String((e && e.message) ? e.message : e) })
        }
      }
      case 'prefs': {
        if (method === 'POST') {
          const body = await readBody(req)
          if (!body) return sendJson(res, 400, { error: 'invalid JSON body' })
          const patch = {}
          // 只接受已知的数值型偏好，别让任意键落盘
          const w = Number(body.detailWidth)
          if (Number.isFinite(w) && w >= 120 && w <= 4000) patch.detailWidth = Math.round(w)
          const saved = savePrefs(patch)
          return sendJson(res, saved ? 200 : 500, { prefs: loadPrefs(), saved })
        }
        return sendJson(res, 200, { prefs: loadPrefs() })
      }
      case 'markings': {
        const cfg = loadBaseline()
        if (method === 'POST') {
          const body = await readBody(req)
          if (!body) return sendJson(res, 400, { error: 'invalid JSON body' })
          const path = typeof body.path === 'string' ? body.path.trim() : ''
          if (!path) return sendJson(res, 400, { error: 'path is required' })
          const marking = {
            path,
            family: typeof body.family === 'string' ? body.family : null,
            state: typeof body.state === 'string' ? body.state : 'open',
            note: typeof body.note === 'string' ? body.note.slice(0, 400) : '',
            createdAt: new Date().toISOString(),
          }
          const next = { ...cfg, markings: [...(cfg.markings || []).filter(m => m.path !== path), marking] }
          const saved = saveBaseline(next)
          if (!saved) return sendJson(res, 500, { error: 'failed to write baseline file' })
          postureCache = { root: null, at: 0, data: null }
          return sendJson(res, 200, { marking, saved })
        }
        if (method === 'DELETE') {
          const path = url.searchParams.get('path') || ''
          const next = { ...cfg, markings: (cfg.markings || []).filter(m => m.path !== path) }
          const saved = saveBaseline(next)
          if (!saved) return sendJson(res, 500, { error: 'failed to write baseline file' })
          postureCache = { root: null, at: 0, data: null }
          return sendJson(res, 200, { ok: true })
        }
        return sendJson(res, 200, { markings: cfg.markings || [] })
      }
      case 'graph': {
        const url2 = new URL(req.url || '/', 'http://localhost')
        const g = await getGraph(currentRootIfFresh(), loadBaseline(), {
          domain: url2.searchParams.get('domain') || '',
          maxNodes: url2.searchParams.get('maxNodes') || 0,
          scope: url2.searchParams.get('scope') || 'knowledge',
          hidden: url2.searchParams.get('hidden') || 'exclude',
        })
        const view = url2.searchParams.get('view')
        if (view === 'canvas') {
          const canvas = buildCanvas(g.graph, new Map(Object.entries(g.positions)), currentRootIfFresh())
          return sendJson(res, 200, { canvas, root: currentRootIfFresh() })
        }
        return sendJson(res, 200, {
          root: currentRootIfFresh(),
          domain: g.domain,
          stats: g.graph.stats,
          nodes: g.graph.nodes,
          edges: g.graph.edges,
          orphans: g.graph.orphans,
          hubs: g.graph.hubs,
          clusters: g.graph.clusters,
          dangling: g.graph.dangling,
          positions: g.positions,
          layoutCoverage: g.layoutCoverage,
        })
      }
      case 'llmwiki': {
        const g = await getLlmWiki(currentRootIfFresh(), loadBaseline())
        return sendJson(res, 200, g)
      }
      case 'obsidian-plugins': {
        const url2 = new URL(req.url || '/', 'http://localhost')
        const action = url2.searchParams.get('action') || 'search'
        const q = url2.searchParams.get('q') || ''
        const vaultRoot = url2.searchParams.get('vault') || await detectVaultRoot(currentRootIfFresh())
        if (action === 'installed') {
          const inst = await listInstalled(vaultRoot)
          return sendJson(res, 200, { vaultRoot, ...inst })
        }
        if (action === 'install') {
          const id = url2.searchParams.get('id') || ''
          if (!id) return sendJson(res, 400, { error: 'id is required' })
          const list = await getRegistry(STATE_DIR)
          const entry = list.find(x => x.id === id)
          if (!entry) return sendJson(res, 404, { error: `插件 ${id} 不在官方清单里（只装清单内的插件）` })
          try {
            const r = await installPlugin(vaultRoot, entry, { enable: url2.searchParams.get('enable') !== '0' })
            return sendJson(res, 200, { installed: r, vaultRoot })
          } catch (e) {
            return sendJson(res, 500, { error: String((e && e.message) || e) })
          }
        }
        if (action === 'uninstall') {
          const id = url2.searchParams.get('id') || ''
          if (!id) return sendJson(res, 400, { error: 'id is required' })
          try {
            const r = await uninstallPlugin(vaultRoot, id)
            return sendJson(res, 200, { ...r, vaultRoot })
          } catch (e) {
            return sendJson(res, 500, { error: String((e && e.message) || e) })
          }
        }
        // 默认：搜索清单
        const list = await getRegistry(STATE_DIR)
        const results = searchRegistry(list, q, Math.min(200, Number(url2.searchParams.get('limit')) || 50))
        const inst = await listInstalled(vaultRoot).catch(() => ({ installed: [] }))
        const installedIds = new Set((inst.installed || []).map(x => x.id))
        return sendJson(res, 200, {
          vaultRoot,
          total: list.length,
          query: q,
          results: results.map(x => ({ ...x, installed: installedIds.has(x.id) })),
          installed: inst.installed || [],
        })
      }
      case 'inspect': {
        if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
        return sendJson(res, 200, await inspectLibrary(currentRootIfFresh()))
      }
      case 'annotations': {
        if (method === 'POST') {
          const body = await readBody(req)
          if (!body) return sendJson(res, 400, { error: 'invalid JSON body' })
          const entryId = typeof body.id === 'string' ? body.id : ''
          const quote = typeof body.quote === 'string' ? body.quote.trim() : ''
          const comment = typeof body.comment === 'string' ? body.comment.trim() : ''
          if (!entryId || !quote) return sendJson(res, 400, { error: 'id and quote are required' })
          const file = join(currentRootIfFresh(), entryId)
          const data = loadAnnotations()
          const ann = { id: randomUUID(), file, quote, comment, origin: 'human', createdAt: new Date().toISOString() }
          data.annotations.push(ann)
          saveAnnotations(data)
          return sendJson(res, 200, { annotation: ann })
        }
        if (method === 'DELETE') {
          const annId = url.searchParams.get('id') || ''
          const data = loadAnnotations()
          data.annotations = data.annotations.filter(a => a.id !== annId)
          saveAnnotations(data)
          return sendJson(res, 200, { ok: true })
        }
        const entryId = url.searchParams.get('entry') || ''
        const file = join(currentRootIfFresh(), entryId)
        const data = loadAnnotations()
        return sendJson(res, 200, { annotations: data.annotations.filter(a => a.file === file) })
      }
      case 'memory': {
        const notes = listNotes(currentRootIfFresh(), { type: url.searchParams.get('type') || undefined, status: url.searchParams.get('status') || undefined, query: url.searchParams.get('q') || undefined })
        return sendJson(res, 200, { notes })
      }
      case 'memory-entry': {
        const id = url.searchParams.get('id') || ''
        const note = getNote(currentRootIfFresh(), id)
        if (!note) return sendJson(res, 404, { error: 'memory note not found' })
        return sendJson(res, 200, { note })
      }
      case 'memory-write': {
        if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
        const body = await readBody(req)
        if (!body) return sendJson(res, 400, { error: 'invalid JSON body' })
        try {
          const note = writeNote(currentRootIfFresh(), body)
          return sendJson(res, 200, { note })
        } catch (e) {
          return sendJson(res, 400, { error: String((e && e.message) ? e.message : e) })
        }
      }
      case 'memory-delete': {
        if (method !== 'DELETE') return sendJson(res, 405, { error: 'method not allowed' })
        const id = url.searchParams.get('id') || ''
        return sendJson(res, 200, { ok: forgetNote(currentRootIfFresh(), id) })
      }
      case 'memory-injected': {
        const idx = buildInjected(listNotes(currentRootIfFresh()))
        return sendJson(res, 200, { text: idx.text, total: idx.total, lines: idx.lines, bytes: idx.bytes, truncated: idx.truncated })
      }
      case 'dream': {
        if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
        const body = await readBody(req)
        const job = await dream({
          library: currentRootIfFresh(),
          transcripts: !(body && body.transcripts === false),
          maxSessions: body && body.maxSessions,
        })
        await saveDreamJob(job)
        return sendJson(res, 200, { job: { id: job.id, createdAt: job.createdAt }, operations: job.operations, stats: job.stats })
      }
      case 'dream-jobs': {
        return sendJson(res, 200, { jobs: await listDreamJobs() })
      }
      case 'dream-accept': {
        if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
        const body = await readBody(req)
        if (!body || !body.jobId) return sendJson(res, 400, { error: 'jobId is required' })
        const res2 = await acceptDream(body.jobId, Array.isArray(body.opIds) ? body.opIds : null, currentRootIfFresh())
        return sendJson(res, 200, { applied: res2.applied })
      }
      case 'dream-discard': {
        if (method !== 'POST') return sendJson(res, 405, { error: 'method not allowed' })
        const body = await readBody(req)
        if (!body || !body.jobId) return sendJson(res, 400, { error: 'jobId is required' })
        return sendJson(res, 200, { ok: await discardDream(body.jobId) })
      }
      default:
        return sendJson(res, 404, { error: 'unknown endpoint: ' + rel })
    }
  }

  ctx.inject(['webServer'], function (webCtx) {
    webCtx.effect(function () {
      const dispose = webCtx.webServer.register({
        kind: 'prefix',
        path: ROUTE_PREFIX,
        // 路由准入：显式要求 DSH 宿主的鉴权（webserver/authorize 钩子 ⇒ connection 的准入层）。
        // 不写也是 "required"（0.3.x 的默认值），但显式声明让意图可见、也钉住语义；
        // 配套 package.json 的 engines.dsh >= 0.2.3（原生路由鉴权从该版本起提供）。
        auth: 'required',
        async handler(req, res) {
          const method = req.method || 'GET'
          const url = new URL(req.url || '/', 'http://localhost')
          const rel = decodeURIComponent(url.pathname.slice(ROUTE_PREFIX.length)) || ''
          try {
            await handleRoute(rel, method, url, req, res)
          } catch (error) {
            sendJson(res, 500, { error: String((error && error.message) || error) })
          }
        },
      })
      return dispose
    }, 'beach-terminal-kb: web routes')
  })

  ctx.effect(() => {
    const dispose = [
      ctx.tools.register(kbListDomains),
      ctx.tools.register(kbGraph),
      ctx.tools.register(kbLlmWiki),
      ctx.tools.register(kbObsidianPlugins),
      ctx.tools.register(kbListEntries),
      ctx.tools.register(kbGetEntry),
      ctx.tools.register(kbListAnnotations),
      ctx.tools.register(kbListDefects),
      ctx.tools.register(kbPosture),
      ctx.tools.register(kbMemoryList),
      ctx.tools.register(kbMemoryGet),
      ctx.tools.register(kbMemoryWrite),
      ctx.tools.register(kbMemoryInjected),
      ctx.tools.register(kbMemoryDream),
      ctx.tools.register(kbMemoryAccept),
      ctx.tools.register(kbMemoryDiscard),
    ]
    return () => { for (const d of dispose) d() }
  }, 'beach-terminal-kb: kb tools')


}
