# 冥滩终端 · 知识库查看器（Beach Terminal · Knowledge base viewer）

死亡搁浅 2（Death Stranding 2）风格的**本地知识库浏览 / 检索面板**，一个独立的查看界面，不是聊天增强。挂在 DSH 侧栏「知识库」入口，在中央主面板打开。

> **通用接入**：不预设任何领域/条目定义。把 `kbRoot` 指向你自己的知识库目录，插件递归扫描受支持的文件，按「顶层目录 = 域、文件 = 条目」动态装载。谁都能接入自己的库。

## 视觉系统

- 墨黑蓝底 `#0d1117` / 面板 `#11161d` / 琥珀信号 `#ff5a1f`（只用于连接状态、选中项、关键数据点）
- DIN Condensed 风格标题（大写宽字距）、系统无衬线正文、等宽数字
- 面板不透明；投影感 = 极轻微噪点 overlay（≤3%）+ 信号元素缓慢呼吸/偶发位移闪烁
- 无毛玻璃、无渐变、无发光霓虹边框、无 scale 动画

## 功能

- **开罗尔线路状态条**：顶部细条，离散琥珀节点表示知识域连接，激活路径点亮
- **知识域导航**：左侧竖向，当前域 2px 琥珀边条 + 等宽条目数
- **目录树**：中央，按「顶层目录 = 域」展开；每个文件行展示标题 / git 工作区状态徽标 / 缺陷标记 / 更新时间
- **详情面板**：右侧固定面板（× 关闭条目后显示空态），完整内容 + 反向链接计数 + 标注（人工高亮评论 / 自动评论）+ 该条目的缺陷段
- **面板宽度可调**：详情面板左侧有拖拽把手（`col-resize`），宽度**持久化到插件目录的 `.kb-prefs.json`**（经 Host `/api/beach-terminal-kb/prefs`）⇒ 不受浏览器 origin/端口变化影响；同 origin 时另有 `localStorage` 快速缓存。支持方向键微调、双击复位
- **标注（高亮 + 评论）**：在正文选中文字 → 出现「高亮并评论」→ 写评论 → 保存；**若正文选不中，可用「手动标注」兜底**（手写引文 + 评论）
- **模糊搜索**：标题/内容子串匹配，命中关键词琥珀高亮
- **态势视图**（渐进式）：全库深扫 → 象限/族/区域过滤 → 按域 → 缺陷清单（带行号证据 + 判据 + 建议动作）→ 详情面板缺陷段
- **记忆视图**：Claude 四层记忆看板 —— 注入层索引预览 + 笔记列表（按 type/status 分组）+ 写笔记 + 跑 dream（dry-run → 逐条采纳/丢弃，合并重复/替换过期/对账转录/浮现洞察）

## 态势视图：把「探针没深入的缺陷」摆到台面上

整改探针（如工作区缺陷巡检）按白名单逐轮巡检，**没看过的地方不会报**。
本插件把同一批文件当**第二意见**全量深扫，并与探针的视野/既有登记对照，给每个缺陷定一个**象限**：

| 象限 | 含义 | 价值 |
|---|---|---|
| `probe-blind` 没深入 | 路径不在探针视野内，且探针从未登记过 | **最高价值**：探针结构上看不见的地方真有问题 |
| `probe-missed` 漏记 | 在探针视野内，但探针没登记 | 探针的漏检（判据缺口） |
| `probe-known` 已知 | 探针已经登记过 | 去重，避免重复劳动 |
| `no-baseline` 无基线 | 没配探针基线 | 只报事实，不下结论 |

配套的三个口径：

- **证据**：每条缺陷带 `文件:行号` + 命中片段；相对死链还会给「候选位置」（目标其实存在，只是相对层级/位置写错）——在本地回归语料上实测，约 **八成**的死链能直接指出正确文件在哪。
- **区域**：活跃 / 票卡 / 生成物 / 归档 / 第三方 —— 归档区与第三方库单列，不混进「现在该修」。

### 缺陷族怎么判（去噪口径）

| 族 | 判定 | 明确不算缺陷的情况 |
|---|---|---|
| 空文件 | 0 字节 | — |
| 占位串 | **值位**：最后一个冒号类分隔符之后的尾段（键值对，允许尾随逗号；多级说明取最后一段）/ 整行即占位 / **有表头结构**（表头行 → 分隔行 → 数据行）的表格数据格；词表默认只收**未填标记**（`TODO`/`FIXME`/`TBD`/`待补`/`待完善`/`待补充`），大小写敏感 | 散文提及、列名叫「待办」的定义行、与表头列名相同的数据格、无分隔行的片段表（归档拆解件常见）、`"status": "todo"` 这类合法枚举值、**「待办」「占位」这类状态名/描述词**（在中文语境里几乎总是内容而不是缺口） |
| 断链 | `[[目标]]` 指向库内不存在的条目 | 代码块/行内代码里的示例、OCR 表格引用（`[[表格1 行1]]`）、目标本身像 JSON 片段（`[[{"a":1}]]`）、日期/数字目标 |
| 相对路径死链 | 先按文件目录解析、再按库源根解析，两处都落空 | 根相对写法（`relativeRootRelative` 计数）、纯数字与非路径型散文碎片（`relativeNonPath` 计数） |
| JSON 不可解析 | `JSON.parse` 抛错 | — |

> 词表可在基线里改：`families.placeholder.patterns`（正则源码，逗号分隔的 alternatives）与 `families.placeholder.caseSensitive`。
> **徽标与缺陷族的差别（不是 bug，是读法差别）**：列表徽标只看前 8KB（列表页要快），详情徽标与缺陷族读全文并用同一套「值位」判据。
> ⇒ 一条在文件 8KB 深处、且**确实是值位**的占位，列表页可能不亮徽标，但态势视图会报出来（缺陷项带 `深处才可见` 标记）。
> ⇒ 反过来，列表徽标亮而缺陷族不报的情况不存在：徽标与详情都用 `hasValuePositionPlaceholder`，缺陷族是同一判据的逐行实现。

被判定为噪声的命中**逐类计数上报**（`suppressed.placeholderProse` 散文提及 / `placeholderCellNoHit` 表格单元未命中 / `placeholderColumnName` 与列名相同 / `wikilinkShape` 非条目形态 / `relativeNonPath` / `relativeRootRelative`），不静默丢弃；目录读失败、文件读失败、超大文件跳读分别计数（`scanErrors.*` / `skippedLarge` / `skippedFiles`）。

> 实测口径提醒：在某个以扫描件为主的库上 `broken-links` 族命中 **0** —— 该库的 `[[...]]` 基本是 OCR 表格引用（如 `[[表格1 行1]]`），不是条目引用。
> 这是**语料事实**不是能力缺失：族规则要求目标像条目名（不含空格、像文件名）；若某库条目名确实带空格，在基线里开 `families["broken-links"].allowSpaceTargets`。

### 基线配置（可选）

基线回答的是「跟谁比」：**你的整改探针声明会看哪些目录、它自己的产物在哪、既有的标记卡在哪**。
把插件目录放 `.kb-baseline.json`（模板见 [docs/BASELINE.example.json](./docs/BASELINE.example.json)），下面是一份**通用形状**的示例（目录名请换成你自己的）：

```jsonc
{
  "scan": {
    "includeHidden": [".notes"],           // 点目录（笔记/票卡/记忆）默认不扫，显式打开
    "exclude": [".cache", ".worktrees"],    // 缓存与工作树不是知识条目
    "archiveRoots": ["_archive"],           // 归档区：单列，不当「现在该修」
    "generatedRoots": ["_generated"],       // 生成物区：同样单列
    "vendorRoots": ["vendor", "_deps"]      // 第三方库：单列
  },
  "probe": {
    "name": "我的工作区每日缺陷巡检",
    "scope": ["core", "docs", "reports"],              // 探针声明会看的目录（照抄探针规程的白名单）
    "reports": ["reports/defect-sweep-*.md"],           // 探针自己的产物 ⇒ 已登记路径
    "markingSources": ["issues/*.md"]                   // 既有标记（票卡）⇒ 已登记路径
  },
  "families": {
    "placeholder": {
      "patterns": ["TODO|FIXME|TBD|待补|待完善|待补充"],
      "caseSensitive": true,
      "severity": "medium",
      "why": "…",
      "action": "…"
    },
    "broken-links": { "allowSpaceTargets": false }
  },
  "markings": [ { "path": "…", "state": "open", "note": "…" } ]
}
```

没有基线文件时插件照常工作：所有缺陷落在 `no-baseline` 象限，只报事实、不下「探针没深入」的结论。

### 模型侧工具（新增）

- `kb_posture` —— 态势总览（条目数、族/区域分布、象限计数、抑制计数、探针覆盖）
- `kb_list_defects` —— 按象限/域/族/区域过滤出缺陷，带证据与建议动作

> 旧的 `/api/beach-terminal-kb/inspect` 路由保留兼容，但已改用**同一套判据**（`criteria: "posture-v2"`），
> 不再返回「只读前 8KB + 散文占位当缺陷」的旧口径数字。界面上只有一个深扫入口：**态势**。
> ⚠ 该路由会写插件目录的 `.kb-annotations.json`（自动评论落盘），**不是纯只读**；库源原文始终只读。

## 安装

插件是 dsh.bundle 形态。在 DSH 的 **插件 → 添加插件** 里填本仓库地址（或克隆后指向本地目录）。安装后侧栏出现「知识库」入口。

## 配置

在插件 Config 里设置 `kbRoot`（知识库根目录的绝对路径）：

- 顶层目录 = 域（根目录下散落文件归入「根目录」域）
- 递归扫到的文件 = 条目
- 支持扩展名：`.md` `.markdown` `.txt` `.html` `.htm` `.json` `.yaml` `.yml`
- 标题 / 摘要 / 正文 / 更新时间（文件 mtime）均从文件本身提取

留空 `kbRoot` 则显示空态，不装载任何数据。

## 模型侧工具

注册只读工具，检索与界面同一份扫描结果：

- `kb_list_domains` —— 列出知识域（顶层目录）与条目数
- `kb_list_entries` —— 按域 / 关键词列出或搜索条目
- `kb_get_entry` —— 读取单条全文（内容 + 反向链接 + 缺陷字段 + git 状态）
- `kb_list_annotations` —— 列出标注（人工高亮评论 + 自动评论）
- `kb_posture` —— 缺陷态势总览（含探针覆盖与象限计数）
- `kb_list_defects` —— 按象限/域/族/区域列出带证据的缺陷
- `kb_memory_list` —— 列出记忆笔记（按 type/status/关键词过滤）
- `kb_memory_get` —— 读单条记忆
- `kb_memory_write` —— 写/更新一条记忆（propose；无 source 拒绝）
- `kb_memory_injected` —— 读注入层索引（MEMORY.md，≤200 行 / 25KB）
- `kb_memory_dream` —— 跑一次离线 dreaming（dry-run，返回操作集）
- `kb_memory_accept` / `kb_memory_discard` —— 采纳 / 丢弃 dream 操作

## 知识图谱（Obsidian 口径）

「图谱」视图把库画成关系图：节点是条目，边是**真实存在**的链接。

口径与 Obsidian 对齐（用 `obsidian vault=<name> unresolved verbose` 交叉核对过）：

- **两种链接语法都收**：Obsidian `[[wikilink]]` 与 Markdown 相对路径 `[x](../a/b.md)`。
  只认 wikilink 会漏掉本库绝大多数关系（实测：本库 wikilink 只出现在 30 个文件，
  Markdown 相对路径出现在 612 个文件）。
- **只索引 Markdown 笔记**：`.txt` / `.json` / `.xlsx` 等不是笔记，不进图谱
  （Obsidian 也不索引它们；把它们算进来会产生 22000+ 条假悬挂）。
- **不索引点开头的目录**：`.scratch` / `.rsi` 等在 Obsidian 里不存在，
  指向它们的链接在 Obsidian 里也是未解析 ⇒ 默认排除，可用 `hidden=include` 打开。
- **解析顺序与 Obsidian 一致**：含 `/` 的路径 → 先按文件所在目录、再按库根；
  `/x.md` 是库根绝对路径；不含 `/` 的裸文件名 → 先按同目录、再做**全库同名查找**
  （Obsidian 的 shortest-path 行为）。
- **指向非笔记文件且文件确实存在** ⇒ 算「外部文件链接」，不算断链，也不进图谱（单独计数）。
- **frontmatter 只作属性**（title / tags / project_id / doc_class…），**不建边** ——
  否则会造出并不存在的连接。
- 伪链接要排除：`[[段落 204]]`（M3 锚点标记）、`[[wikilink]]` 这类当术语讲的字面量。

统计一律带分母（如「markdown 覆盖率 418/9924」）。

图谱用服务端算的力导向布局（空间网格加速斥力，近似 O(n·k)），
客户端只渲染坐标 ⇒ 上万节点也不卡。

## 记忆（Claude 四层 + dreaming）

「记忆」视图把 Anthropic 的四层记忆模型落到这个插件上，是一个**展示看板**，
不是聊天增强：

| 层 | 落点 | 说明 |
|---|---|---|
| 转录层 | `~/.dsh/sessions/<workspace>/…/session.v4.jsonl.zstd` | DSH 会话转录（只读，dreaming 的对账依据） |
| 笔记层 | `.kb-memory.json`（插件目录） | agent 写的要点，一条一笔记，强制 `source` 与时间戳 |
| 表示层 | （P1 预留：wiki 主题页） | 主题页 + 链接 |
| 注入层 | `MEMORY.md`（派生物） | 从高 importance 活跃笔记派生，≤200 行 / 25KB |

**dreaming = 离线整合**（零 LLM、确定性，参照 [agentdream](https://github.com/mvplab-ai/agentdream) 的形状）：

```
load(只读) → consolidate（合并重复 / 替换过期 / 立场反转）
           → verify（拿 DSH 会话转录对账，带 file:line 引文）
           → insights（浮现跨会话规律）→ 写 staged job + report
```

铁律：**dry-run 默认**——dream 产出的是 staged operations，只有显式「采纳」才落盘，
且采纳前自动备份 `.kb-memory.json`（`.kb-memory-backup/`）；「丢弃」删除该 job。

> 记忆严格按库源隔离（每条笔记带 `library` = kbRoot）；换源后看到的是那个库自己的记忆。
> 笔记写入是「propose」：落盘为 active，是否进注入层由 importance 决定，不改库源原文。

## 快照语义（并发写下的诚实性）

工作区有常驻巡检任务在写 ⇒ 深扫结果可能建立在「半个旧版本半个新版本」的库上。

- 扫描**不会因为并发写而崩**：文件在 `readdir` 与 `stat` 之间被删会抛 ENOENT，
  扫描已兜住（`scanErrors.vanished` 计数）。
- 每次扫描**自报快照区间与漂移**：`snapshot.startedAt/finishedAt/durationMs`、
  `snapshot.drift = {added, removed, modified}`（扫描前后逐条比对指纹，不是数 IO 错误）、
  `snapshot.concurrent`（期间库在动 ⇒ 结果只是那一刻的快照）。
- 面板上直接显示这条状态：**库静止** ⇒ 「可当基线」；**库在动** ⇒ 「只是那一刻的快照」。

## 插件加载的两道门（易踩的坑）

插件在**宿主激活时**会校验工具，任何一条不过 ⇒ 整个插件 `fiberPhase=failed` ⇒ **面板完全不出现**，
而宿主只给一行 diagnostic（`plugin_manager list_plugins` 里能读到）。两条：

1. **output.schema 必须落在 DSH 支持的 JSON Schema 子集内**：
   约束关键字只有 `type / oneOf / properties / required / additionalProperties / items / enum / const`，
   注解关键字只有 `description / title / default / examples`。
   其中 **`additionalProperties` 只能是布尔** —— 想表达「map 的值是整数」要写进 `description`，
   写 `additionalProperties: { type: 'integer' }` 会被拒。
2. **每个工具的 `output` 必须同时给 `schema` 与 `render`**（`presentationMeta` 可选）：
   `output: { schema, render }`，缺 `render` 同样会让整个插件不加载。

排查这类问题最快的一步：`plugin_manager list_plugins` 找 `fiberPhase: failed` 的条目，读它的 `diagnostic`。

另外 `package.json` 的 `files` 必须覆盖所有被相对 `import` 的模块 ——
本地用软链开发看不出来，只在**发布包**里炸（`ERR_MODULE_NOT_FOUND`）。
工作区的 `scripts/check_bundle_files.py` 是这条的门禁。

## LLM Wiki 关联（Karpathy 的 LLM Wiki 模式）

「LLM Wiki」不是一个产品，而是**一种模式**：LLM 持续维护一份编译出来的 wiki
（而不是每次提问都从原文 RAG），目录形状是：

```
raw/    不可变的源材料
wiki/   LLM 维护的知识页（按 topic 分子目录）+ index.md + log.md
```

关联记在知识页顶部的 blockquote 里（**不是 frontmatter**，这是实测样例页的写法）：

```markdown
> Sources: research-a, 2026-03-19; 2026-03-24
> Raw: [raw/topic/2026-03-19-x.md](../../raw/topic/2026-03-19-x.md)
> Updated: 2026-03-24
```

面板的「LLM Wiki」视图据此回答三件事：
- **这条知识从哪来** —— 每个知识页的源（`> Raw:` 指向的文件）、来源描述、更新日期
- **哪些源还没被编译** —— 被引用但文件不存在的源（悬挂关联，单独计数）
- **索引漏了谁** —— index 页是「表格第一列为条目链接」的 markdown 表；
  列出但文件不存在的记为索引悬挂，存在但没被列出的记为未列入索引

统计一律带分母（如「索引覆盖 2/4」）。

## Obsidian 社区插件安装

面板的「Obsidian 插件」视图可以直接浏览并安装社区插件到当前 vault。

- **数据源是官方清单**：`obsidianmd/obsidian-releases` 的 `community-plugins.json`（1.1 万+ 条，本地缓存 12 小时，避开 GitHub 速率限制）
- **安装位置**：`<vault>/.obsidian/plugins/<id>/{manifest.json, main.js, styles.css}`，并写入 `.obsidian/community-plugins.json` 以启用
- **vault 怎么找**：从当前库源往上找含 `.obsidian` 的目录（当前库不是 vault 时会明确告诉你）

**安全取舍**（安装 = 把第三方代码放进你的 vault，这是供应链面）：
- 只装**官方清单里登记的**插件，记录 repo 与版本；不做自动更新
- 下载后核对包内 `manifest.json` 的 `id` 与清单 `id` 一致，不一致**拒绝安装**（防 repo 改名后挂马）
- 覆盖安装先备份旧版；中途失败自动回滚，不留半成品
- 安装按钮点下去还要再确认一次
- 卸载只删该插件自己的目录与清单条目，不碰 vault 其它内容
- **插件 id 走白名单**（只允许字母/数字/下划线/连字符），且落盘目录必须落在
  `<vault>/.obsidian/plugins/` 之内 —— id 会直接拼进文件路径，而 id 来自工具入参
- **vault 必须是真 vault**（含 `.obsidian`）才允许安装/卸载 —— 否则「往任意目录写一份
  第三方 JS + 伪造 .obsidian」是可行的
- **缺 `main.js` 的插件拒绝安装** —— Obsidian 只加载 `main.js`，缺它等于装了个加载不了的空壳，
  而之前这种情况会被「安装成功 + 顺手写进启用清单」

⚠ 这三条是 v0.4.3 补的：v0.4.2 及更早，`uninstall` 的 `id='..'` 能删掉整个 `.obsidian`
（含所有设置与已装插件），`id='../../../x'` 能删掉 vault **之外**的目录。

## 库源变更会即时生效

库源写在 `.kb-source.json`。插件会记住该文件的指纹，**变了就自动重读** ——
手工编辑、或另一个会话改了，运行中的宿主都会跟上，不必重启。

## 路由准入

路由显式声明 `auth: 'required'`（`webServer.register({ kind, path, auth, handler })`）——
由 DSH 宿主的 `webserver/authorize` 钩子做准入（connection 层的受信 Host 检查 + 身份认证），
不是「谁能打到端口谁就能读你的库」。

`package.json` 的 `engines.dsh` 限定为 `>=0.2.3` —— 原生路由鉴权从该版本起提供。
（DSH 的版本匹配开启 `includePrerelease`，所以 `>=0.2.3` 也接受 `0.3.0-rc.2` 这类预发布版。）

⚠ 不写 `auth` 在 0.3.x 也是默认 `required`，但显式声明让意图可见、也钉住语义；
老版本（< 0.2.3）没有这个机制 ⇒ 用 `engines.dsh` 挡住，别让「以为有鉴权」的误会上线。

## 路由挂载（易踩的坑）

插件的 Web 路由挂在**宿主的本地 web server** 上（`ctx.webServer.register({ kind: 'prefix', path, handler })`），
**不是** `ctx.connection.fetch` —— 那是「远程连接」层，给远程 API 用的。
客户端页面里的 `fetch('/api/...')` 打到本地 web server ⇒ 路由若挂在 connection 层等于没挂，
面板会一律显示「接入失败 / 无法连接」。

同时 `package.json` 的 `inject` 必须列出 `webServer`，否则 `ctx.inject(['webServer'], …)` 永不回调。

## 已知边界

- 当前为「扫描 + 装载」最小版：域 = 顶层目录；`[[wikilink]]` 反向链接已能自动提取，但详情面板只显示计数，未做可点击跳转
- 搜索为当前域内子串匹配，跨域全局检索未实现
- HTML 条目正文做了去标签纯文本化，排版样式不保留
- 态势深扫逐文件读全文：在**万条量级**的库上实测 **12–16 秒**（`scanPosture` 直接调，随磁盘与并发写入波动），结果缓存 120 秒；超过 2MB 的文件只登记不读（计数上报）
- 「探针没深入」的判定依赖基线配置里声明的探针视野与既有登记；没配置就只报事实，不下结论
- 标注的**选中路径依赖宿主允许在正文里选中文本**：插件已显式声明 `user-select:text`（UI 区域显式 none）、
  从事件所在 root/document 读取选区，并且**只接受落在正文内的选区**（避免按钮文案被当成引文覆盖已选内容）；
  若宿主仍拦截文本选择，用「手动标注」兜底（功能不因此不可用）
- 面板宽度持久化到插件目录的 `.kb-prefs.json`（Host 侧写入，不受 origin 影响）；同时在 `localStorage` 存一份快速缓存（键 `btkb.detailWidth`）。两者都不可用时只在本次会话生效
- 库源由 `.kb-source.json` 指定（运行时写盘，不进版本库）；`Config.kbRoot` 只是首次启动的默认值，留空则显示空态
- 态势的象限判定依赖基线里声明的探针视野；**库源必须与基线里的目录名一致**（例如基线按工作区根目录写，库源就别指到某个子目录，否则视野全部落空）

## License

[MIT](./LICENSE)
