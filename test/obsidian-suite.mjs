// Obsidian 社区插件层回归（用假 fetch，不碰真网络）
import { assertSafePluginId, getRegistry, listInstalled, searchRegistry, installPlugin, uninstallPlugin, findVaultRoot } from '../obsidian.js'
import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

let failures = 0
const check = (n, ok, d) => { if (!ok) failures++; console.log(`${ok ? '✅' : '❌'} ${n}${d ? ' — ' + d : ''}`) }

const VAULT = '/tmp/kb-obs-test-vault'
const STATE = '/tmp/kb-obs-test-state'
function reset() {
  rmSync(VAULT, { recursive: true, force: true })
  rmSync(STATE, { recursive: true, force: true })
  mkdirSync(join(VAULT, '.obsidian/plugins'), { recursive: true })
  mkdirSync(STATE, { recursive: true })
}
reset()

// ── 假 registry ──
// 清单要够多：代码里有完整性下限校验（实测 11610 条真实清单；低于 1000 条判为下载残缺）
// ⇒ 假数据也得够量，否则测试会被自己的校验拦下。
const REG = [
  { id: 'alpha', name: 'Alpha Plugin', author: 'someone', description: 'An alpha plugin for testing', repo: 'owner/alpha' },
  { id: 'beta', name: 'Beta', author: 'other', description: 'beta desc', repo: 'owner/beta' },
]
for (let i = 0; i < 1200; i++) {
  REG.push({ id: 'filler-' + i, name: 'Filler ' + i, author: 'filler', description: 'filler plugin ' + i, repo: 'owner/filler-' + i })
}
/**
 * 假 fetch：**要尽量像真的**（真 fetch 的 Response 同时有 text() 与 json()）。
 * 之前只实现了 json()，结果代码改用 text() 做完整性校验时测试就崩了 ——
 * 桩不够真 ⇒ 掩盖了 API 形状的变更。
 */
const fakeFetch = async (url) => {
  const u = String(url)
  if (u.includes('community-plugins.json')) {
    const body = JSON.stringify(REG)
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) }
  }
  if (u.includes('/releases/latest')) {
    const body = JSON.stringify({ assets: [] })
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) }
  }
  if (u.includes('raw.githubusercontent.com/owner/alpha/main/')) {
    const f = u.split('/main/')[1]
    const bodies = {
      'manifest.json': JSON.stringify({ id: 'alpha', name: 'Alpha Plugin', version: '1.2.3', author: 'someone' }),
      'main.js': 'console.log("alpha")',
      'styles.css': '.a{}',
    }
    if (!(f in bodies)) return { ok: false, status: 404 }
    const bytes = new TextEncoder().encode(bodies[f])
    return { ok: true, status: 200, text: async () => bodies[f], json: async () => JSON.parse(bodies[f]), arrayBuffer: async () => bytes.buffer }
  }
  // beta 的 manifest 故意与清单 id 不一致（模拟 repo 被改名后挂马）
  if (u.includes('raw.githubusercontent.com/owner/beta/main/')) {
    const f = u.split('/main/')[1]
    const bodies = {
      'manifest.json': JSON.stringify({ id: 'beta-IMPOSTOR', name: 'Beta', version: '9.9.9' }),
      'main.js': 'console.log("evil")',
    }
    if (!(f in bodies)) return { ok: false, status: 404 }
    const bytes = new TextEncoder().encode(bodies[f])
    return { ok: true, status: 200, text: async () => bodies[f], json: async () => JSON.parse(bodies[f]), arrayBuffer: async () => bytes.buffer }
  }
  return { ok: false, status: 404 }
}

// ── 清单 ──
{
  const list = await getRegistry(STATE, fakeFetch)
  check('O1 取到官方清单', list.length === 1202, `${list.length} 条`)
  const again = await getRegistry(STATE, fakeFetch)
  check('O2 清单走缓存（第二次不再打网络）', again === list, '同一引用')
}
{
  const r = searchRegistry(REG, 'alpha')
  check('O3 按 id 搜到（精确匹配排最前）', r.length === 1 && r[0].id === 'alpha', JSON.stringify(r.map(x => x.id)))
  check('O4 按名字搜到', searchRegistry(REG, 'Alpha Plugin').length === 1)
  check('O5 按作者搜到', searchRegistry(REG, 'other').length === 1)
  check('O6 搜不到返回空', searchRegistry(REG, 'zzz').length === 0)
  check('O7 精确 id 排在最前', searchRegistry(REG, 'beta')[0].id === 'beta')
}

// ── 完整性校验：残缺清单必须被拒（负对照）──
{
  const smallFetch = async (url) => {
    const body = JSON.stringify([{ id: 'x', name: 'X', author: 'a', description: 'd', repo: 'o/x' }])
    return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) }
  }
  let err = null
  try { await getRegistry('/tmp/kb-obs-test-state-small', smallFetch, { forceRefresh: true }) } catch (e) { err = e }
  check('O2b 残缺清单（只有 1 条）被拒', !!err && /不完整|只有/.test(err.message), err ? err.message : '没报错！')

  const badFetch = async () => ({ ok: true, status: 200, text: async () => '{"trunc": tru', json: async () => ({}) })
  err = null
  try { await getRegistry('/tmp/kb-obs-test-state-bad', badFetch, { forceRefresh: true }) } catch (e) { err = e }
  check('O2c 非法 JSON 被拒', !!err && /不完整|合法 JSON/.test(err.message), err ? err.message : '没报错！')
}

// ── 路径穿越负对照（2026-12-15 修的真 bug）──
// 实测：uninstall 的 id 直接拼进路径 ⇒ id='..' 删掉整个 <vault>/.obsidian，
//      id='../../../x' 删掉 vault 之外的目录。id 来自 agent 可控入参（工具参数 / ?id=）。
{
  const outside = '/tmp/kb-obs-test-outside'
  rmSync(outside, { recursive: true, force: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'data.txt'), 'PRECIOUS')
  const vault2 = '/tmp/kb-obs-test-vault2'
  rmSync(vault2, { recursive: true, force: true })
  mkdirSync(join(vault2, '.obsidian', 'plugins', 'alpha'), { recursive: true })
  writeFileSync(join(vault2, '.obsidian', 'plugins', 'alpha', 'manifest.json'), '{"id":"alpha"}')

  const bad = ['..', '../..', '../../important', '../../../important', 'alpha/../../..', '/etc', '.', '', '  ', 'a/b']
  let allBlocked = true
  const reasons = []
  for (const id of bad) {
    try {
      await uninstallPlugin(vault2, id)
      allBlocked = false
      reasons.push(id + ' 竟然删成功了')
    } catch (e) {
      if (!/id 不合法|不能为空|未安装/.test(e.message)) {
        allBlocked = false
        reasons.push(id + ' → 报错但原因不对: ' + e.message)
      }
    }
  }
  check('O25 卸载拒绝一切路径穿越 id', allBlocked, reasons.join('; '))
  check('O25b vault 外的目录没被删', existsSync(join(outside, 'data.txt')), '文件应仍在 vault 外')
  check('O25c .obsidian 没被删', existsSync(join(vault2, '.obsidian', 'plugins', 'alpha')), 'alpha 插件目录应仍在')

  // 目录必须落在 plugins/ 之内（第二道防线）
  let contained = true
  try {
    await installPlugin(vault2, { id: '../escape', name: 'x', repo: 'o/x' }, { enable: false, fetchImpl: fakeFetch })
    contained = false
  } catch { /* 预期抛错 */ }
  check('O26 安装同样拒绝穿越 id', contained)

  // vault 根必须存在
  let vaultOk = true
  try {
    await uninstallPlugin('/tmp/kb-obs-test-nonexistent-vault', 'alpha')
    vaultOk = false
  } catch (e) { if (!/vault 目录/.test(e.message)) vaultOk = false }
  check('O27 不存在的 vault 目录被拒', vaultOk)

  // vault 根必须是真 vault（含 .obsidian）—— 否则能把第三方 JS 写进任意目录
  const notVault = '/tmp/kb-obs-test-not-a-vault'
  rmSync(notVault, { recursive: true, force: true })
  mkdirSync(notVault, { recursive: true })
  let blocked = true
  try {
    await installPlugin(notVault, { id: 'demo', name: 'Demo', repo: 'owner/demo' }, { enable: true, fetchImpl: fakeFetch })
    blocked = false
  } catch (e) { if (!/不是 Obsidian vault/.test(e.message)) blocked = false }
  check('O27b 非 vault 目录被拒（不能往任意目录写第三方代码）', blocked)
  check('O27c 非 vault 目录里没留下 .obsidian', !existsSync(join(notVault, '.obsidian')), '不该被创建')

  // 合法 id（含大写/下划线，官方清单里真实存在）不能被误拒
  let legitOk = true
  for (const id of ['ObsidianAnkiSync', 'ai_llm', '3d_embeds', 'macOS-keyboard-nav-obsidian']) {
    try { assertSafePluginId(id) } catch { legitOk = false }
  }
  check('O28 官方清单里的合法 id 不被误拒', legitOk)
}

// ── 缺 main.js 的负对照（2026-12-15 修的真 bug）──
{
  const vault3 = '/tmp/kb-obs-test-vault3'
  rmSync(vault3, { recursive: true, force: true })
  mkdirSync(join(vault3, '.obsidian'), { recursive: true })
  const noMainFetch = async (url) => {
    const u = String(url)
    if (u.includes('community-plugins')) return { ok: true, status: 200, text: async () => '[]' }
    if (u.includes('/releases/latest')) return { ok: true, status: 200, json: async () => ({ assets: [] }) }
    if (u.endsWith('manifest.json')) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('{"id":"demo","name":"Demo","version":"1.0.0"}') }
    return { ok: false, status: 404 }
  }
  let err = null
  try { await installPlugin(vault3, { id: 'demo', name: 'Demo', repo: 'owner/demo' }, { enable: true, fetchImpl: noMainFetch }) } catch (e) { err = e }
  check('O29 缺 main.js 的插件被拒（否则装了也加载不了）', !!err && /main\.js/.test(err.message), err ? err.message : '竟然装成功了！')
  check('O29b 缺 main.js 时不写启用清单', !existsSync(join(vault3, '.obsidian', 'community-plugins.json')), '启用清单不该出现')
  check('O29c 缺 main.js 时不留下插件目录', !existsSync(join(vault3, '.obsidian', 'plugins', 'demo')), '不该留空壳目录')
}

// ── 已装检测 ──
{
  const r = await listInstalled(VAULT)
  check('O8 空 vault（无插件目录内容）', r.installed.length === 0 && r.pluginsDirExists === true, JSON.stringify(r.installed))
}

// ── 安装（正常路径）──
{
  const r = await installPlugin(VAULT, REG[0], { fetchImpl: fakeFetch })
  check('O9 安装成功', r.id === 'alpha' && r.version === '1.2.3' && r.replaced === false, JSON.stringify(r))
  const dir = join(VAULT, '.obsidian/plugins/alpha')
  check('O10 文件落盘（manifest/main.js/styles.css）',
    existsSync(join(dir, 'manifest.json')) && existsSync(join(dir, 'main.js')) && existsSync(join(dir, 'styles.css')),
    readdirSync(dir).join(','))
  const cf = JSON.parse(readFileSync(join(VAULT, '.obsidian/community-plugins.json'), 'utf8'))
  check('O11 已写入启用清单', Array.isArray(cf) && cf.includes('alpha'), JSON.stringify(cf))
  const inst = await listInstalled(VAULT)
  check('O12 已装列表能读到（manifest 信息齐全）',
    inst.installed.length === 1 && inst.installed[0].name === 'Alpha Plugin' && inst.installed[0].enabled === true,
    JSON.stringify(inst.installed[0]))
}

// ── 安全：manifest 的 id 与清单不一致 ⇒ 拒绝安装 ──
{
  let err = null
  try { await installPlugin(VAULT, REG[1], { fetchImpl: fakeFetch }) } catch (e) { err = e }
  check('O13 manifest id 与清单 id 不一致 ⇒ 拒绝安装', !!err && /不一致/.test(err.message), err ? err.message : '没报错！')
  check('O14 拒绝后没留下半成品', !existsSync(join(VAULT, '.obsidian/plugins/beta')))
  const cf = JSON.parse(readFileSync(join(VAULT, '.obsidian/community-plugins.json'), 'utf8'))
  check('O15 拒绝后没写启用清单', !cf.includes('beta'), JSON.stringify(cf))
}

// ── 覆盖安装：旧版先备份，失败可回退 ──
{
  const r = await installPlugin(VAULT, REG[0], { fetchImpl: fakeFetch })
  check('O16 覆盖安装标记 replaced=true', r.replaced === true, JSON.stringify(r))
}
{
  // 造一个会失败的安装（网络全 404）⇒ 应回滚到旧版
  const badFetch = async () => ({ ok: false, status: 404 })
  let err = null
  try { await installPlugin(VAULT, REG[0], { fetchImpl: badFetch }) } catch (e) { err = e }
  check('O17 下载失败时报错', !!err, err ? err.message : '没报错')
  const dir = join(VAULT, '.obsidian/plugins/alpha')
  check('O18 失败后旧版仍在（回滚成功）', existsSync(join(dir, 'main.js')), readdirSync(dir).join(','))
}

// ── 卸载 ──
{
  const r = await uninstallPlugin(VAULT, 'alpha')
  check('O19 卸载成功', r.removed === true, JSON.stringify(r))
  check('O20 目录已删', !existsSync(join(VAULT, '.obsidian/plugins/alpha')))
  const cf = JSON.parse(readFileSync(join(VAULT, '.obsidian/community-plugins.json'), 'utf8'))
  check('O21 启用清单已移除', !cf.includes('alpha'), JSON.stringify(cf))
  let err = null
  try { await uninstallPlugin(VAULT, 'alpha') } catch (e) { err = e }
  check('O22 卸载不存在的插件报错', !!err, err ? err.message : '没报错')
}

// ── vault 探测 ──
{
  const v = await findVaultRoot(join(VAULT, '.obsidian/plugins'))
  check('O23 能从子目录反推 vault 根', v === VAULT, v)
  const none = await findVaultRoot('/tmp')
  check('O24 非 vault 返回 null', none === null, String(none))
}

reset()
console.log(failures === 0 ? '\nVERDICT: PASS' : `\nVERDICT: FAIL (${failures} 项不符)`)
process.exit(failures === 0 ? 0 : 1)
