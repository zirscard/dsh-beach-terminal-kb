/**
 * 冥滩终端 KB · Obsidian 社区插件层（obsidian.js）
 *
 * 做什么：让知识库面板能浏览并安装 Obsidian 社区插件到当前 vault。
 *
 * 数据与协议（全部来自 Obsidian 官方，不是自造）：
 *   · 清单：https://github.com/obsidianmd/obsidian-releases/blob/master/community-plugins.json
 *     每条形如 { id, name, author, description, repo }（owner/name）
 *   · 安装位置：<vault>/.obsidian/plugins/<id>/{manifest.json, main.js, styles.css}
 *   · 启用：<vault>/.obsidian/community-plugins.json 里加上 <id>
 *   · 插件自身的 manifest.json 里声明 id/name/version/minAppVersion/author
 *
 * 安全取舍（重要）：
 *   ① 安装 = 把**第三方代码**放进用户的 vault。这是供应链面，必须显式确认后才做。
 *   ② 只从清单里登记的 repo 下载，且记录 repo 与版本；不做自动更新、不装非清单来源的插件。
 *   ③ 下载前核对包内 manifest.json 的 id 与清单 id 一致（防 repo 被改名后挂马）。
 *   ④ 卸载只删插件自己的目录与清单条目，不碰 vault 的其它内容。
 *   ⑤ GitHub 未认证 API 有速率限制（60 次/小时）⇒ 清单缓存到本地，只在过期时重取。
 */

import { mkdir, readFile, writeFile, readdir, rm, stat, rename } from 'node:fs/promises'
import { join, resolve, dirname, sep } from 'node:path'

const REGISTRY_URL = 'https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugins.json'
/** 清单缓存有效期（12 小时）—— 少打 GitHub，避开速率限制。 */
const REGISTRY_TTL = 12 * 60 * 60 * 1000
/** 清单下载超时（3.6MB；受限网络下可能很慢，但不该无限等）。 */
const REGISTRY_TIMEOUT = 120000

/**
 * Obsidian 插件 id 的合法形态（白名单）。
 *
 * 官方清单 11610 条实测：id 里只出现字母、数字、连字符与下划线
 * （无点、无斜杠、无空格；少数带大写与下划线，如 `ObsidianAnkiSync`/`ai_llm`）。
 *
 * ⚠ 为什么要白名单而不是「过滤掉 ../」：
 *   id 会直接拼进文件系统路径（`join(pluginsDir(vault), id)`），
 *   而 id 来自 **agent 可控的入参**（工具参数 id / HTTP 的 ?id=）。
 *   实测 `id='..'` 会删掉整个 `<vault>/.obsidian`（含所有设置与已装插件），
 *   `id='../../../x'` 会删掉 vault **之外**的目录。
 *   ⇒ 只允许「字母数字下划线连字符」这一种形态，穿越形态根本进不来。
 */
const PLUGIN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/

/** 校验插件 id；不合法直接抛错。 */
export function assertSafePluginId(id) {
  const s = String(id == null ? '' : id).trim()
  if (!s) throw new Error('插件 id 不能为空')
  if (!PLUGIN_ID_RE.test(s)) {
    throw new Error(`插件 id 不合法（只允许字母、数字、下划线、连字符）：${JSON.stringify(String(id))}`)
  }
  return s
}

/**
 * 插件目录：解析后必须落在 `<vault>/.obsidian/plugins` 之内（第二道防线）。
 * 第一道是 id 白名单；这里挡住「万一将来放宽了 id 规则」的后果。
 */
function pluginDirFor(vaultRoot, id) {
  const base = resolve(pluginsDir(vaultRoot))
  const dir = resolve(base, id)
  if (dir !== base && !dir.startsWith(base + sep)) {
    throw new Error(`插件目录越界（${dir} 不在 ${base} 之内）`)
  }
  return dir
}

/** vault 根必须是已存在的目录（挡住指向不存在路径 / 文件的写入）。 */
async function assertVaultDir(vaultRoot) {
  const v = resolve(String(vaultRoot || ''))
  const st = await stat(v).catch(() => null)
  if (!st || !st.isDirectory()) throw new Error(`vault 目录不存在或不是目录：${v}`)
  return v
}

/**
 * vault 根必须是**真的 Obsidian vault**（含 `.obsidian`）。
 *
 * ⚠ 为什么要这条：vault 参数是 agent 可控入参，而安装 = 把第三方代码写进磁盘。
 *   实测传 `vault=<任意已存在目录>` 就能把 main.js 写进那个目录（并伪造一份 .obsidian）。
 *   ⇒ 只有「真的是 vault 的目录」才允许安装/卸载；其余目录一律拒绝。
 *   （只读的 listInstalled / search 不受此限 —— 读别人目录没什么危害。）
 */
export async function assertRealVault(vaultRoot) {
  const v = await assertVaultDir(vaultRoot)
  const st = await stat(join(v, '.obsidian')).catch(() => null)
  if (!st || !st.isDirectory()) {
    throw new Error(`${v} 不是 Obsidian vault（缺 .obsidian）⇒ 请用 vault 参数指定 vault 根`)
  }
  return v
}

// 内存缓存的键必须含 stateDir —— 不同 stateDir 是不同的缓存空间，
// 否则 A 目录的清单会漏给 B 目录（连测试都测不出来：第二次调用根本不走下载）。
let registryCache = { key: null, at: 0, list: null }

/** 缓存文件位置（与其它运行期状态同目录，可被 BTBK_STATE_DIR 重定向）。 */
function registryCacheFile(stateDir) {
  return join(stateDir, '.kb-obsidian-registry.json')
}

/**
 * 取社区插件清单（带本地缓存）。
 * @param opts { forceRefresh } 强制重新下载（测试下载路径用）
 */
export async function getRegistry(stateDir, fetchImpl = fetch, opts = {}) {
  const cacheFile = registryCacheFile(stateDir)
  const key = stateDir + '|' + String(fetchImpl)
  const now = Date.now()
  if (!opts.forceRefresh) {
    if (registryCache.key === key && registryCache.list && now - registryCache.at < REGISTRY_TTL) return registryCache.list
    try {
      const raw = JSON.parse(await readFile(cacheFile, 'utf8'))
      if (raw && Array.isArray(raw.list) && now - raw.at < REGISTRY_TTL) {
        registryCache = { key, at: raw.at, list: raw.list }
        return raw.list
      }
    } catch { /* 没有缓存或坏了 ⇒ 重新取 */ }
  }

  // 下载社区插件清单：3.6MB / 1.1 万条，网络慢时可能几分钟 ⇒ 必须带超时，
  // 且必须校验完整性（实测：受限网络下一次 curl 16 分钟只拿到 64KB 的残缺文件，
  // 若不校验会把「半个清单」当成完整清单用 ⇒ 搜索结果会莫名其妙少一半）。
  const res = await fetchImpl(REGISTRY_URL, { signal: AbortSignal.timeout(REGISTRY_TIMEOUT) })
  if (!res.ok) throw new Error(`社区插件清单获取失败：HTTP ${res.status}`)
  const text = await res.text()
  // 完整性校验：必须是完整 JSON，且条目数达到合理下限
  let list
  try {
    list = JSON.parse(text)
  } catch {
    throw new Error(`社区插件清单下载不完整（${text.length} 字节，不是合法 JSON）⇒ 请检查网络后重试`)
  }
  if (!Array.isArray(list)) throw new Error('社区插件清单格式不对')
  if (list.length < 1000) {
    throw new Error(`社区插件清单只有 ${list.length} 条（正常应在上万条）⇒ 下载不完整，请重试`)
  }
  registryCache = { key, at: now, list }
  try {
    await mkdir(stateDir, { recursive: true })
    await writeFile(cacheFile, JSON.stringify({ at: now, list }), 'utf8')
  } catch { /* 缓存写不进去不影响使用 */ }
  return list
}

/** vault 根下的 .obsidian 目录。 */
function obsidianDir(vaultRoot) {
  return join(vaultRoot, '.obsidian')
}
function pluginsDir(vaultRoot) {
  return join(obsidianDir(vaultRoot), 'plugins')
}
function communityFile(vaultRoot) {
  return join(obsidianDir(vaultRoot), 'community-plugins.json')
}

/** 列出 vault 已安装的社区插件（含启用状态与 manifest 信息）。 */
export async function listInstalled(vaultRoot) {
  const dir = pluginsDir(vaultRoot)
  const out = []
  let enabled = []
  try {
    enabled = JSON.parse(await readFile(communityFile(vaultRoot), 'utf8'))
    if (!Array.isArray(enabled)) enabled = []
  } catch { enabled = [] }
  const enabledSet = new Set(enabled)
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return { installed: [], enabled: [], pluginsDirExists: false }
  }
  for (const id of names) {
    let manifest = null
    try {
      manifest = JSON.parse(await readFile(join(dir, id, 'manifest.json'), 'utf8'))
    } catch { /* 没有 manifest 或坏了 */ }
    let files = []
    try {
      files = await readdir(join(dir, id))
    } catch { /* 读不到 */ }
    out.push({
      id,
      enabled: enabledSet.has(id),
      name: manifest ? manifest.name : id,
      version: manifest ? manifest.version : null,
      author: manifest ? manifest.author : null,
      description: manifest ? manifest.description : null,
      minAppVersion: manifest ? manifest.minAppVersion : null,
      hasMain: files.includes('main.js'),
      files,
    })
  }
  out.sort((a, b) => a.id.localeCompare(b.id))
  return { installed: out, enabled: [...enabledSet], pluginsDirExists: true }
}

/** 在清单里搜插件。 */
export function searchRegistry(list, query, limit = 50) {
  const q = (query || '').trim().toLowerCase()
  if (!q) return list.slice(0, limit)
  const scored = []
  for (const p of list) {
    const name = (p.name || '').toLowerCase()
    const id = (p.id || '').toLowerCase()
    const desc = (p.description || '').toLowerCase()
    const author = (p.author || '').toLowerCase()
    let score = 0
    if (id === q) score = 100
    else if (name === q) score = 95
    else if (id.startsWith(q)) score = 80
    else if (name.startsWith(q)) score = 70
    else if (id.includes(q)) score = 50
    else if (name.includes(q)) score = 45
    else if (author.includes(q)) score = 25
    else if (desc.includes(q)) score = 15
    if (score > 0) scored.push({ ...p, _score: score })
  }
  scored.sort((a, b) => b._score - a._score || a.id.localeCompare(b.id))
  return scored.slice(0, limit)
}

/**
 * 从 GitHub 取一个插件的 release 资产。
 * 优先用 release 里的 main.js/manifest.json/styles.css；没有 release 就退回仓库根的同名文件。
 */
async function fetchPluginAssets(repo, fetchImpl = fetch) {
  const files = {}
  const errors = []

  let assets = []
  try {
    const rel = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { accept: 'application/vnd.github+json' },
    })
    if (rel.ok) {
      const j = await rel.json()
      assets = (j.assets || []).map(a => ({ name: a.name, url: a.browser_download_url }))
    }
  } catch (e) {
    errors.push('release 查询失败: ' + e.message)
  }

  const want = ['manifest.json', 'main.js', 'styles.css']
  for (const w of want) {
    const hit = assets.find(a => a.name === w)
    if (hit) {
      try {
        const r = await fetchImpl(hit.url)
        if (r.ok) { files[w] = Buffer.from(await r.arrayBuffer()); continue }
      } catch (e) { errors.push(`${w} 下载失败: ${e.message}`) }
    }
  }
  // 退回仓库 raw（main / master 分支）
  for (const w of want) {
    if (files[w]) continue
    for (const branch of ['main', 'master']) {
      try {
        const r = await fetchImpl(`https://raw.githubusercontent.com/${repo}/${branch}/${w}`)
        if (r.ok) { files[w] = Buffer.from(await r.arrayBuffer()); break }
      } catch { /* 试下一个分支 */ }
    }
  }
  if (!files['manifest.json']) {
    throw new Error(`拿不到 ${repo} 的 manifest.json（release 与 raw 都失败）${errors.length ? '：' + errors.join('；') : ''}`)
  }
  // ⚠ 必须有 main.js：Obsidian 只加载 main.js。缺它 = 装了个加载不了的空壳，
    //   而之前这里会「安装成功 + 还顺手写进启用清单」⇒ 用户拿到一个坏了的插件。
  //   有些插件把构建产物放在 dist/，仓库根与 release 里都没有 main.js ⇒ 这类需要手动装，
  //   明确报错比装个坏插件诚实。
  if (!files['main.js']) {
    throw new Error(`拿不到 ${repo} 的 main.js（release 与 raw 都失败）⇒ 该插件的发布物不是标准三件套，可能需要手动安装`)
  }
  return files
}

/**
 * 安装一个社区插件。
 *
 * @param {string} vaultRoot vault 根
 * @param {object} entry 清单条目 { id, name, repo, ... }
 * @param {object} opts { enable: boolean, fetchImpl }
 * @returns 安装结果（含实际落盘的版本与来源）
 */
export async function installPlugin(vaultRoot, entry, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch
  if (!entry || !entry.id || !entry.repo) throw new Error('插件条目不完整（缺 id 或 repo）')
  const id = assertSafePluginId(entry.id)
  await assertRealVault(vaultRoot)
  const dir = pluginDirFor(vaultRoot, id)

  const files = await fetchPluginAssets(entry.repo, fetchImpl)

  // 安全核对：包内 manifest 的 id 必须与清单 id 一致（防 repo 改名后挂马）
  let manifest
  try {
    manifest = JSON.parse(files['manifest.json'].toString('utf8'))
  } catch {
    throw new Error(`${entry.repo} 的 manifest.json 不是合法 JSON`)
  }
  if (manifest.id !== id) {
    throw new Error(`manifest 的 id（${manifest.id}）与清单 id（${id}）不一致 ⇒ 拒绝安装`)
  }

  // 先备份旧的（若有）⇒ 失败可回退
  const existed = await stat(dir).then(() => true).catch(() => false)
  const backup = existed ? `${dir}.btkb-backup` : null
  if (existed) {
    await rm(backup, { recursive: true, force: true }).catch(() => {})
    await rename(dir, backup)
  }

  try {
    await mkdir(dir, { recursive: true })
    for (const [name, buf] of Object.entries(files)) {
      await writeFile(join(dir, name), buf)
    }
    // 启用
    let enabled = []
    try {
      const raw = JSON.parse(await readFile(communityFile(vaultRoot), 'utf8'))
      if (Array.isArray(raw)) enabled = raw
    } catch { enabled = [] }
    if (opts.enable !== false && !enabled.includes(id)) {
      enabled.push(id)
      await mkdir(obsidianDir(vaultRoot), { recursive: true })
      await writeFile(communityFile(vaultRoot), JSON.stringify(enabled, null, 2) + '\n', 'utf8')
    }
    return {
      id,
      name: manifest.name || entry.name || id,
      version: manifest.version || null,
      author: manifest.author || entry.author || null,
      repo: entry.repo,
      dir,
      files: Object.keys(files),
      enabled: opts.enable !== false,
      replaced: existed,
    }
  } catch (e) {
    // 回滚：删掉半成品，恢复旧版
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    if (backup) await rename(backup, dir).catch(() => {})
    throw e
  }
}

/** 卸载一个已安装插件（只删自己的目录与清单条目）。 */
export async function uninstallPlugin(vaultRoot, id, opts = {}) {
  await assertRealVault(vaultRoot)
  const safeId = assertSafePluginId(id)
  const dir = pluginDirFor(vaultRoot, safeId)
  const existed = await stat(dir).then(() => true).catch(() => false)
  if (!existed) throw new Error(`插件 ${safeId} 未安装`)
  if (opts.keepFiles) {
    throw new Error('为安全起见不支持仅停用：卸载会删除插件目录（Obsidian 的「停用」请在 Obsidian 里做）')
  }
  await rm(dir, { recursive: true, force: true })
  let enabled = []
  try {
    const raw = JSON.parse(await readFile(communityFile(vaultRoot), 'utf8'))
    if (Array.isArray(raw)) enabled = raw
  } catch { enabled = [] }
  const next = enabled.filter(x => x !== safeId)
  if (next.length !== enabled.length) {
    await mkdir(obsidianDir(vaultRoot), { recursive: true })
    await writeFile(communityFile(vaultRoot), JSON.stringify(next, null, 2) + '\n', 'utf8')
  }
  return { id: safeId, removed: true, dir }
}

/** 从给定路径往上找含 .obsidian 的目录 ⇒ 反推 vault 根。 */
export async function findVaultRoot(startPath) {
  let dir = resolve(startPath)
  for (let i = 0; i < 12; i++) {
    try {
      await stat(join(dir, '.obsidian'))
      return dir
    } catch { /* 继续往上 */ }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}
