# 冥滩终端 · 知识库查看器

死亡搁浅 2 风格的本地知识库浏览界面。它不是聊天增强，而是一个独立的查看 / 检索面板，挂在侧栏的「知识库」入口，在中央主面板打开。

## 功能

- **开罗尔线路状态条**：顶部细条，用离散琥珀节点表示知识域之间的连接，当前激活的路径点亮。
- **知识域导航**：左侧竖向排列，当前域用 2px 琥珀左侧边条标记，每域显示条目数量（等宽数字）。
- **目录树**：中央内容区，按「顶层目录 = 域」展开子目录树；每个文件行展示标题、git 工作区状态徽标、缺陷标记与更新时间。
- **详情面板**：右侧固定面板（× 关闭条目后显示空态），展示标题、域、更新时间、缺陷标记、正文、标注（人工高亮评论 / 自动评论）与该条目的缺陷段；反向链接只显示计数。
- **模糊搜索**：对标题与内容做子串匹配，命中关键词用琥珀高亮。
- **面板宽度可调**：详情面板左侧拖拽把手（`col-resize`），宽度持久化到插件目录的 `.kb-prefs.json`（Host 侧 `/api/beach-terminal-kb/prefs`，不受 origin/端口变化影响；另有 `localStorage` 快速缓存）；方向键微调、双击复位；边界 min 220px / max 78vw。
- **态势视图**：渐进式五层 —— ① 总览（条目数 / 象限计数 / 抑制计数 / 深处才可见 / 跳过超大）② 过滤层（象限 × 缺陷族 × 区域）③ 按域（条目数 / 缺陷数 / 没深入 / 漏记）④ 缺陷清单（`文件:行号` + 族 + 严重度 + 象限 + 区域 + 证据片段 + 判据 + 建议动作）⑤ 详情面板的缺陷段。

## 标注（高亮 + 评论）

在详情正文选中文字 → 出现「高亮并评论」条 → 写评论 → 保存；标注以 `<mark>` 回显在正文里。

宿主（DSH）对多数区域应用 `user-select:none`，且面板可能渲染在 shadow root 里 ⇒ 插件做四件事：

1. 正文与详情容器显式 `user-select: text`；详情头 / 元信息 / 缺陷标记 / 提示条 / 缺陷段 / **高亮条 / 评论框**显式 `user-select: none`（后两者在正文容器内会继承 text ⇒ 按钮文字可能被选中）；
2. 选区从**事件所在 root / ownerDocument / window** 依次读取，不只认 `window.getSelection()`；
3. **只接受落在正文（`.btkb-detail-text`）内的选区** —— UI 区域的选区一律拒绝，避免「高亮并评论」按钮文案被当成新引文、静默覆盖用户已选内容（CSS 与逻辑双保险）；
4. 选不中时提供**「手动标注」**兜底（手写引文 + 评论）——功能不会因为选区不可用而整体失效；保存失败（引文为空）会显示错误，不再静默失败。

## 数据（通用接入）

**不预设任何领域/条目定义。** 把插件 Config 的 `kbRoot` 指向你自己的知识库目录，插件递归扫描受支持的文件（`.md` / `.markdown` / `.txt` / `.html` / `.htm` / `.json` / `.yaml` / `.yml`），按「顶层目录 = 域、文件 = 条目」动态装载；标题、摘要、正文、更新时间（文件 mtime）均从文件本身提取。每个使用者接入自己的库，互不影响。

模型侧通过只读工具检索同一份扫描结果：`kb_list_domains`、`kb_list_entries`、`kb_get_entry`、`kb_list_annotations`、`kb_posture`、`kb_list_defects`。

## 态势层（缺陷与探针对照）

深扫全库（逐文件读全文，不止前 8KB），把每个命中判成**缺陷**或**噪声**：

- 缺陷族：空文件 / 占位串 / 断链 / 相对路径死链 / JSON 不可解析
- 占位串只在**值位**算：最后一个冒号类分隔符之后的尾段（键值对，允许尾随逗号；多级说明取最后一段）、整行即占位、**有表头结构**（表头行 → 分隔行 → 数据行）的表格数据格；
  词表默认只收**未填标记**（`TODO`/`FIXME`/`TBD`/`待补`/`待完善`/`待补充`）且大小写敏感 ——
  「待办」「占位」在中文语境里几乎总是状态名/列名/描述词，不收；
  表头行、与表头列名相同的数据格、无分隔行的片段表都不算。
  列表/详情徽标与缺陷族共用同一判据（`hasValuePositionPlaceholder`）；但**列表徽标只读前 8KB**（列表页要快），
  详情徽标与缺陷族读全文 ⇒ 8KB 深处才出现的值位占位，列表页可能不亮徽标，但态势视图会报出来（缺陷项带 `深处才可见` 标记）。
- 去噪：代码块与行内代码不参与判定；wikilink 目标须像条目名（条目名确实带空格的库可开 `allowSpaceTargets`）；相对链接须像文件路径，且先按文件目录解析、再按库源根解析，两处都落空才判死链
- 证据：每条缺陷带 `文件:行号` 与命中片段；死链附「候选位置」（目标存在但相对层级/位置错）与一句人话提示
- 区域：活跃 / 票卡 / 生成物 / 归档 / 第三方（归档与第三方单列，不进「现在该修」）
- 象限：`probe-blind`（探针没深入）/ `probe-missed`（探针漏记）/ `probe-known`（探针已知）/ `no-baseline`（无基线）
- 不沉默：目录读失败、文件读失败、超大文件跳读分别计数上报（`scanErrors` / `skippedLarge` / `skippedFiles`）

探针视野与既有登记来自 `.kb-baseline.json`（`probe.scope` / `probe.reports` / `probe.markingSources` / `markings`）。没有基线文件时只报事实，不下「探针没深入」的结论。

## 图谱层

图谱是独立的一层（`graph.js`），产出 nodes / edges / orphans / hubs / clusters / dangling，
UI 与 agent 工具（`kb_graph`）共用同一份数据。

与 Obsidian 口径对齐的规则（用 `obsidian vault=<name> unresolved verbose` 逐条核对）：
只索引 `.md` 笔记、不索引点开头目录、两种链接语法都收、裸文件名走全库同名查找、
指向存在的非笔记文件不算断链、frontmatter 只作属性不建边、伪链接（`[[段落 N]]` 等）排除。

布局用 Fruchterman–Reingold 简化版 + 空间网格加速斥力；布局在服务端算，客户端只渲染。

## 快照层

深扫结果必须能回答「这是什么时候的库」。`snapshot` 字段给出扫描起止、耗时、
以及**扫描期间库变了多少**（逐条比对文件指纹的 added/removed/modified，不是数 IO 错误）。
`concurrent=true` ⇒ 结果只是那一刻的快照，不应当作基线用。

## LLM Wiki 层（llmwiki.js）

识别 Karpathy 的 LLM Wiki 模式：知识页顶部 blockquote 的 `> Raw:` / `> Sources:` / `> Updated:` 标记，
index 页是「表格第一列为条目链接」的 markdown 表。产出「源 → 知识页 → 索引」的机读关联。

统计口径：被引用到的源总数（含指向不存在文件的）、其中真实存在的、悬挂关联、
索引覆盖数/总页数、索引悬挂条目、未列入索引的页。

## Obsidian 插件层（obsidian.js）

社区插件清单来自 Obsidian 官方 `obsidianmd/obsidian-releases` 的 `community-plugins.json`；
安装写 `<vault>/.obsidian/plugins/<id>/` 并更新 `.obsidian/community-plugins.json`。

安全边界：只装清单内的插件；下载后核对 manifest 的 id 与清单一致（不一致拒绝）；
覆盖安装先备份、失败回滚；卸载只删自己的目录与清单条目。

**路径边界（v0.4.3 补）**：插件 id 会直接拼进文件路径，而 id 来自工具入参（agent 可控）⇒
- `assertSafePluginId`：id 走白名单 `^[A-Za-z0-9][A-Za-z0-9_-]*$`
  （官方清单 11610 条实测只含字母/数字/`-`/`_`，无点无斜杠 ⇒ 不会误拒）
- `pluginDirFor`：解析后的目录必须落在 `<vault>/.obsidian/plugins/` 之内
- `assertRealVault`：安装/卸载的 vault 根必须含 `.obsidian`（真 vault），挡住「往任意目录写第三方 JS」
- 缺 `main.js` 的发布物拒绝安装（Obsidian 只加载 main.js；否则装出来是个加载不了的空壳还被启用）

## 加载门禁

宿主激活插件时校验工具：output.schema 必须是 DSH 支持的 JSON Schema 子集
（`additionalProperties` 只能是布尔；关键字白名单 = type/oneOf/properties/required/
additionalProperties/items/enum/const + description/title/default/examples），
且 output 必须同时给 `{ schema, render }`。任一不过 ⇒ 插件 fiber failed ⇒ 面板不出现。

## 路由准入

`webServer.register` 的路由显式声明 `auth: 'required'`，准入由宿主 `webserver/authorize` 钩子完成
（受信 Host 检查 + 身份认证）。`package.json` 的 `engines.dsh` 限定 `>=0.2.3`：
原生路由鉴权从该版本起提供（版本匹配开 includePrerelease，预发布版也接受）。

## 路由层

Web 路由挂在宿主的**本地 web server**：`ctx.webServer.register({ kind: 'prefix', path: '/api/beach-terminal-kb/', handler(req, res) })`，
并在 `package.json` 的 `inject` 里列出 `webServer`。
`ctx.connection.fetch` 是「远程连接」层（给远程 API 用），**不是**本地 HTTP 入口 ——
客户端页面里的 `fetch('/api/...')` 打不到它，挂在那里面板只会一直「接入失败」。

## 已知边界

- 当前是「扫描 + 装载」最小版：域 = 顶层目录（根目录下散落文件归入「根目录」域）；`[[wikilink]]` 反向链接已能自动提取，但详情面板只显示计数，未做可点击跳转。
- 搜索为当前域内的子串匹配，跨域全局检索尚未实现。
- HTML 条目正文做了去标签纯文本化，排版样式不保留。
- 态势深扫逐文件读全文：在万条量级的库上实测 12–16 秒（随磁盘与并发写入波动），结果缓存 120 秒；超过 2MB 的文件只登记不读（`skippedLarge` 计数上报）。
- 库源（`.kb-source.json`）必须与基线里声明的探针视野、归档区等目录名一致：库源指到子目录而基线按工作区根目录写 ⇒ 视野全部落空，象限全为 0。
- 「探针没深入」依赖基线配置声明的探针视野与既有登记；未配置则不下该结论。
