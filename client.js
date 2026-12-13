/**
 * 冥滩终端 · 知识库查看器 —— Client half (Web 面板)。
 * 注册为全局 main 面板 + 侧栏入口；从 Host 的 /api/beach-terminal-kb/* 读取
 * 真实知识库。左下角「换源」参考 Obsidian：可重新加载当前库，或按本地
 * 文件夹目录换源。主视图为「顶层目录=域、域内子目录树」，列表只读摘要、
 * 点开才读正文，能扛大库。条目带 git 工作区状态徽标；右侧详情支持
 * 正文高亮 + 评论（标注层，用于后续更新检查）。
 */
window.__ModuleLoader__.load({
  id: '@local/beach-terminal-kb',
  factory(require) {
    const React = require('react');
    const { useState, useCallback, useEffect, useRef, useMemo } = React;

    /**
     * createElement 的薄包装：把「数组 children」摊平后作为一个列表传下去。
     *
     * 为什么要摊平：React.createElement(type, props, [a, b]) 会让 React 把 a、b 当成
     * 一个**列表**，于是每个元素都必须带 key，否则控制台刷 "unique key prop" 警告。
     * 摊平后仍是一个列表（key 协调照旧），但缺失的 key 会被就地补上：
     *   · 已有 key（.map 出来的动态列表）→ 原样保留 ⇒ 按 key 协调不受影响
     *   · 静态 children（无 key）→ 按位置补一个 ⇒ 不再触发警告
     */
    const rawCreateElement = React.createElement;
    const h = (type, props, ...children) => {
      const flat = [];
      for (const child of children) {
        if (Array.isArray(child)) {
          for (const el of child) flat.push(el);
        } else {
          flat.push(child);
        }
      }
      // 摊平成一个列表后，React 要求每个元素都有 key：
      //   · 已有 key（.map 出来的动态列表）→ 原样保留 ⇒ 按 key 协调不受影响
      //   · 缺 key（静态 children）→ 按位置补一个 ⇒ 不再触发警告
      const keyed = flat.map((el, i) => {
        if (el && typeof el === 'object' && el.props && el.key == null) return React.cloneElement(el, { key: '__k' + i });
        return el;
      });
      // void 元素（input 等）不能带 children ⇒ 没有 children 时不传第三个参数
      return keyed.length ? rawCreateElement(type, props, keyed) : rawCreateElement(type, props);
    };

    const PANEL_ID = 'beach-terminal-kb';
    const NS = 'beachTerminalKb';
    const API = {
      source: '/api/beach-terminal-kb/source',
      kb: '/api/beach-terminal-kb/kb',
      children: '/api/beach-terminal-kb/children',
      entry: '/api/beach-terminal-kb/entry',
      search: '/api/beach-terminal-kb/search',
      changed: '/api/beach-terminal-kb/changed',
      posture: '/api/beach-terminal-kb/posture',
      prefs: '/api/beach-terminal-kb/prefs',
      annotations: '/api/beach-terminal-kb/annotations',
      graph: '/api/beach-terminal-kb/graph',
      llmwiki: '/api/beach-terminal-kb/llmwiki',
      obsidian: '/api/beach-terminal-kb/obsidian-plugins',
      memory: '/api/beach-terminal-kb/memory',
      memoryInjected: '/api/beach-terminal-kb/memory-injected',
      memoryWrite: '/api/beach-terminal-kb/memory-write',
      memoryDelete: '/api/beach-terminal-kb/memory-delete',
      dream: '/api/beach-terminal-kb/dream',
      dreamJobs: '/api/beach-terminal-kb/dream-jobs',
      dreamAccept: '/api/beach-terminal-kb/dream-accept',
      dreamDiscard: '/api/beach-terminal-kb/dream-discard',
    };

    // 原生目录选择器（apply 时从 uiWorkspace 取，不可用则退化为手动输入路径）
    let pickDirectoryFn = null;

    const zh = {
      panel: '知识库',
      searchPlaceholder: '搜索当前域标题/摘要…',
      noResults: '无匹配条目',
      loading: '正在接入开罗尔网络…',
      emptyTitle: '开罗尔网络尚未接入任何知识域',
      emptyHint: '在左下角换源，指向你的本地知识库文件夹。',
      detailEmpty: '选择一条知识条目查看详情',
      statusBarLabel: '开罗尔线路',
      updatedAt: '更新',
      collapse: '收起',
      sourceLabel: '库源',
      sourcePlaceholder: '本地文件夹绝对路径…',
      changeSource: '换源',
      reload: '重新加载',
      emptyFolder: '（空）',
      errorLoad: '接入失败，请重试或换源',
      changedOnly: '只看改动',
      gitModified: '已改',
      gitStaged: '已暂存',
      gitUntracked: '未跟踪',
      annotations: '标注',
      noAnnotations: '暂无标注',
      highlight: '高亮并评论',
      commentPlaceholder: '写评论（可选）…',
      save: '保存',
      cancel: '取消',
      selectText: '选中正文文字后高亮评论',
      defects: '缺陷',
      defectEmpty: '空文件',
      defectPlaceholder: '占位串',
      defectBroken: '断链',
      defectRelativeDead: '相对路径死链',
      defectOrphan: '孤立（无反链）',
      staleLabel: '陈旧',
      autoTag: '自动',
      backlinksLabel: '反向链接',
      posture: '态势',
      postureScan: '全库深扫中…',
      graph: '图谱',
      graphLoading: '建图中…',
      graphFailed: '图谱构建失败',
      graphNodes: '节点',
      graphEdges: '边',
      graphOrphans: '孤立',
      graphDangling: '未解析',
      graphClusters: '连通分量',
      graphCrossDomain: '跨域节点',
      graphOnlyHubs: '只看枢纽',
      llmwiki: 'LLM Wiki',
      llmwikiLoading: '读取关联中…',
      llmwikiFailed: 'LLM Wiki 关联读取失败',
      llmwikiPages: '知识页',
      llmwikiSources: '源材料',
      llmwikiIndexes: '索引页',
      llmwikiIndexed: '索引覆盖',
      llmwikiUnlisted: '未列入索引',
      llmwikiDangling: '索引悬挂',
      llmwikiNoPages: '这个库里没有识别到 LLM Wiki 风格的页面',
      llmwikiHint: '知识页顶部的 > Raw: / > Sources: / > Updated: 标记会被识别为关联',
      obsidianPlugins: 'Obsidian 插件',
      obsidianSearch: '搜索社区插件…',
      obsidianInstalled: '已安装',
      obsidianInstall: '安装',
      obsidianUninstall: '卸载',
      obsidianInstalling: '安装中…',
      obsidianConfirm: '这会把第三方代码写进你的 vault。确定安装？',
      obsidianNotVault: '当前库不是 Obsidian vault（没有 .obsidian 目录）',
      obsidianPluginCount: '官方清单',
      graphHubs: '枢纽条目（度数最高）',
      graphOrphanList: '孤立条目（无任何连接）',
      graphDanglingList: '未解析链接',
      graphHint: '悬停看连接关系，点击条目名直接打开',
      postureFailed: '态势扫描失败',
      quadLabel: '探针视野',
      quadBlind: '没深入',
      quadMissed: '漏记',
      quadKnown: '已知',
      quadNoBase: '无基线',
      zoneLabel: '区域',
      zoneActive: '活跃',
      zoneArchive: '归档',
      zoneGenerated: '生成物',
      zoneVendor: '第三方',
      zoneScratch: '票卡',
      familyLabel: '缺陷族',
      domainLabel: '按域',
      coverage: '覆盖',
      inScope: '视野内',
      outScope: '视野外',
      suppressed: '已抑制噪声',
      deepOnly: '深处才可见',
      skippedLarge: '跳过超大',
      snapshot: '快照',
      snapshotClean: '扫描期间库无变化，结果可当基线',
      snapshotDirty: '扫描期间库在变，结果只是那一刻的快照',
      snapshotDrift: '新增 {a} · 删除 {d} · 改内容 {m}',
      whyLabel: '判据',
      actionLabel: '建议动作',
      candidateLabel: '候选位置',
      allFilters: '全部',
      postureHint: '点象限/族/区域逐层收窄；点条目看证据与建议动作。',
      resize: '拖拽调整宽度',
      resizeReset: '双击恢复默认宽度',
      markManual: '手动标注',
      markManualHint: '若正文无法选中，可手动写引文与评论。',
      markQuote: '引文',
      markQuotePlaceholder: '写下要标注的原文片段…',
      markSaveFailed: '保存失败：引文与评论不能为空',
      memory: '记忆',
      memoryRun: '跑 dream',
      memoryRunning: 'dream 中…',
      memoryFailed: 'dream 失败',
      memoryNotes: '笔记',
      memoryInjected: '注入层',
      memoryInjectTruncated: '已截断（超 200 行 / 25KB）',
      memoryEmpty: '暂无记忆笔记',
      memoryTitle: '标题',
      memoryText: '正文',
      memorySource: '来源',
      memoryImportance: '重要性',
      memoryType: '类型',
      memorySave: '写笔记',
      memoryNoSource: '来源（source）不能为空',
      memoryAccept: '采纳',
      memoryDiscard: '丢弃',
      memoryAcceptAll: '全部采纳',
      memoryDreamEmpty: '跑一次 dream，让离线整合发现重复、过期、立场反转的记忆',
      memoryEvidence: '证据',
      memoryStats: '活跃 {a} ｜ 已取代 {s} ｜ 注入 {i}/{n}',
      memoryDreamStats: '合并 {m} ｜ 替换 {r} ｜ 修正 {c} ｜ 洞察 {g} ｜ 转录 {t}',
    };
    const en = {
      panel: 'Knowledge base',
      searchPlaceholder: 'Search current domain titles/summaries…',
      noResults: 'No matching entries',
      loading: 'Connecting to the chiral network…',
      emptyTitle: 'The chiral network has not yet connected any knowledge domain',
      emptyHint: 'Change the source in the bottom-left to point at your local knowledge folder.',
      detailEmpty: 'Select an entry to view details',
      statusBarLabel: 'Chiral line',
      updatedAt: 'Updated',
      collapse: 'Collapse',
      sourceLabel: 'Source',
      sourcePlaceholder: 'Absolute folder path…',
      changeSource: 'Change',
      reload: 'Reload',
      emptyFolder: '(empty)',
      errorLoad: 'Failed to connect, retry or change source',
      changedOnly: 'Changed only',
      gitModified: 'Modified',
      gitStaged: 'Staged',
      gitUntracked: 'Untracked',
      annotations: 'Annotations',
      noAnnotations: 'No annotations yet',
      highlight: 'Highlight & comment',
      commentPlaceholder: 'Write a comment (optional)…',
      save: 'Save',
      cancel: 'Cancel',
      selectText: 'Select text in the content to highlight and comment',
      defects: 'Defects',
      defectEmpty: 'Empty file',
      defectPlaceholder: 'Placeholder text',
      defectBroken: 'Broken links',
      defectRelativeDead: 'Dead relative links',
      defectOrphan: 'Orphan (no backlinks)',
      staleLabel: 'Stale',
      autoTag: 'auto',
      backlinksLabel: 'Backlinks',
      posture: 'Posture',
      postureScan: 'Deep-scanning library…',
      graph: 'Graph',
      graphLoading: 'Building graph…',
      graphFailed: 'Graph build failed',
      graphNodes: 'Nodes',
      graphEdges: 'Edges',
      graphOrphans: 'Orphans',
      graphDangling: 'Unresolved',
      graphClusters: 'Components',
      graphCrossDomain: 'Cross-domain',
      graphOnlyHubs: 'Hubs only',
      llmwiki: 'LLM Wiki',
      llmwikiLoading: 'Loading associations…',
      llmwikiFailed: 'Failed to read LLM-wiki associations',
      llmwikiPages: 'Wiki pages',
      llmwikiSources: 'Sources',
      llmwikiIndexes: 'Indexes',
      llmwikiIndexed: 'Indexed',
      llmwikiUnlisted: 'Unlisted',
      llmwikiDangling: 'Dangling index',
      llmwikiNoPages: 'No LLM-Wiki style pages found in this library',
      llmwikiHint: 'Pages whose header carries > Raw: / > Sources: / > Updated: are recognised',
      obsidianPlugins: 'Obsidian plugins',
      obsidianSearch: 'Search community plugins…',
      obsidianInstalled: 'Installed',
      obsidianInstall: 'Install',
      obsidianUninstall: 'Uninstall',
      obsidianInstalling: 'Installing…',
      obsidianConfirm: 'This writes third-party code into your vault. Install anyway?',
      obsidianNotVault: 'This library is not an Obsidian vault (no .obsidian directory)',
      obsidianPluginCount: 'Registry',
      graphHubs: 'Hub entries (highest degree)',
      graphOrphanList: 'Orphan entries (no links)',
      graphDanglingList: 'Unresolved links',
      graphHint: 'Hover to see connections, click an entry to open it',
      postureFailed: 'Posture scan failed',
      quadLabel: 'Probe scope',
      quadBlind: 'Not dug',
      quadMissed: 'Unlogged',
      quadKnown: 'Known',
      quadNoBase: 'No baseline',
      zoneLabel: 'Zone',
      zoneActive: 'Active',
      zoneArchive: 'Archive',
      zoneGenerated: 'Generated',
      zoneVendor: 'Vendor',
      zoneScratch: 'Tickets',
      familyLabel: 'Family',
      domainLabel: 'By domain',
      coverage: 'Coverage',
      inScope: 'In scope',
      outScope: 'Out of scope',
      suppressed: 'Noise suppressed',
      deepOnly: 'Deep-only',
      skippedLarge: 'Skipped (large)',
      snapshot: 'Snapshot',
      snapshotClean: 'Library unchanged during the scan — result is a valid baseline',
      snapshotDirty: 'Library changed during the scan — result is only a snapshot of that moment',
      snapshotDrift: 'added {a} · removed {d} · modified {m}',
      whyLabel: 'Why',
      actionLabel: 'Action',
      candidateLabel: 'Candidates',
      allFilters: 'All',
      postureHint: 'Click a quadrant / family / zone to narrow down; click an entry for evidence and action.',
      resize: 'Drag to resize',
      resizeReset: 'Double-click to reset width',
      markManual: 'Manual mark',
      markManualHint: 'If the text cannot be selected, write the quote and comment by hand.',
      markQuote: 'Quote',
      markQuotePlaceholder: 'Type the passage to annotate…',
      markSaveFailed: 'Save failed: quote and comment are required',
      memory: 'Memory',
      memoryRun: 'Dream',
      memoryRunning: 'Dreaming…',
      memoryFailed: 'Dream failed',
      memoryNotes: 'Notes',
      memoryInjected: 'Injected',
      memoryInjectTruncated: 'Truncated (over 200 lines / 25KB)',
      memoryEmpty: 'No memory notes yet',
      memoryTitle: 'Title',
      memoryText: 'Text',
      memorySource: 'Source',
      memoryImportance: 'Importance',
      memoryType: 'Type',
      memorySave: 'Write note',
      memoryNoSource: 'Source is required',
      memoryAccept: 'Accept',
      memoryDiscard: 'Discard',
      memoryAcceptAll: 'Accept all',
      memoryDreamEmpty: 'Run a dream to consolidate duplicates, stale and reversed notes',
      memoryEvidence: 'Evidence',
      memoryStats: 'active {a} ｜ superseded {s} ｜ injected {i}/{n}',
      memoryDreamStats: 'merge {m} ｜ replace {r} ｜ correct {c} ｜ insight {g} ｜ transcripts {t}',
    };

    // ------------------------------------------------------------------
    // 样式（单条 <style>，随组件挂载/卸载，避免全局泄漏）
    // ------------------------------------------------------------------
    const CSS = `
.btkb {
  --ds-bg: #0d1117;
  --ds-surface: #11161d;
  --ds-text: #ebf0f6;
  --ds-muted: #b2becd;
  --ds-signal: #ff5a1f;
  --ds-border: #1e222a;
  --ds-font-title: "DIN Condensed", "Roboto Condensed", "Arial Narrow", "Helvetica Neue", sans-serif;
  --ds-font-body: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  --ds-font-mono: "SF Mono", "JetBrains Mono", ui-monospace, "Menlo", monospace;

  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--ds-bg);
  color: var(--ds-text);
  font-family: var(--ds-font-body);
  font-size: 13px;
  line-height: 1.55;
  overflow: hidden;
}
.btkb::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: 20;
  pointer-events: none;
  opacity: 0.02;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.8' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix type='saturate' values='0'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)'/%3E%3C/svg%3E");
}
@keyframes btkb-breathe {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
@keyframes btkb-flicker {
  0%, 94.9% { transform: translate3d(0, 0, 0); }
  95%, 95.5% { transform: translate3d(1px, 0, 0); }
  95.5%, 96% { transform: translate3d(-1px, 0, 0); }
  96.1%, 100% { transform: translate3d(0, 0, 0); }
}

.btkb-statusbar { display: flex; align-items: center; gap: 12px; flex: none; padding: 8px 14px; border-bottom: 1px solid var(--ds-border); background: var(--ds-surface); }
.btkb-status-caption { flex: none; font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.14em; font-size: 11px; color: var(--ds-muted); }
.btkb-status-line { display: flex; align-items: center; gap: 0; flex: 1; min-width: 0; }
.btkb-status-node { display: inline-flex; align-items: center; gap: 6px; flex: none; }
.btkb-status-dot { width: 7px; height: 7px; border-radius: 50%; background: #4a5261; }
.btkb-status-node.is-active .btkb-status-dot { background: var(--ds-signal); animation: btkb-breathe 3.2s ease-in-out infinite, btkb-flicker 9s linear infinite; animation-delay: 0s, 1.4s; }
.btkb-status-name { font-family: var(--ds-font-mono); font-size: 11px; color: var(--ds-muted); white-space: nowrap; }
.btkb-status-node.is-active .btkb-status-name { color: var(--ds-signal); }
.btkb-status-link { flex: 1; height: 1px; margin: 0 10px; background: var(--ds-border); }

.btkb-body { display: flex; flex: 1; min-height: 0; }

.btkb-nav { flex: none; width: 200px; border-right: 1px solid var(--ds-border); background: var(--ds-surface); padding: 8px; display: flex; flex-direction: column; gap: 2px; overflow-y: auto; min-height: 0; }
.btkb-nav-item { position: relative; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 10px 9px 12px; border: 1px solid transparent; border-radius: 3px; background: transparent; color: var(--ds-muted); cursor: pointer; text-align: left; flex: none; transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease; }
.btkb-nav-item:hover { background: rgba(235, 240, 246, 0.04); color: var(--ds-text); }
.btkb-nav-item.is-active { background: rgba(255, 90, 31, 0.06); color: var(--ds-text); border-color: var(--ds-border); }
.btkb-nav-item.is-active::before { content: ""; position: absolute; left: -1px; top: 6px; bottom: 6px; width: 2px; background: var(--ds-signal); animation: btkb-breathe 2.8s ease-in-out infinite, btkb-flicker 11s linear infinite; animation-delay: 0.6s, 3.2s; }
.btkb-nav-name { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.08em; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.btkb-nav-count { font-family: var(--ds-font-mono); font-size: 11px; color: var(--ds-muted); }
.btkb-nav-item.is-active .btkb-nav-count { color: var(--ds-signal); }

.btkb-sourcebar { flex: none; margin-top: auto; padding: 10px; border-top: 1px solid var(--ds-border); display: flex; flex-direction: column; gap: 6px; }
.btkb-sourcebar-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.1em; font-size: 11px; color: var(--ds-muted); }
.btkb-source-path { font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); word-break: break-all; line-height: 1.4; max-height: 3em; overflow: hidden; }
.btkb-source-input { width: 100%; padding: 6px 8px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); color: var(--ds-text); font-family: var(--ds-font-mono); font-size: 11px; outline: none; box-sizing: border-box; }
.btkb-source-input:focus { border-color: var(--ds-signal); }
.btkb-source-actions { display: flex; gap: 6px; }
.btkb-source-btn { flex: 1; padding: 5px 8px; border: 1px solid var(--ds-border); border-radius: 3px; background: transparent; color: var(--ds-text); font-size: 11px; cursor: pointer; transition: color 0.15s ease, border-color 0.15s ease; }
.btkb-source-btn:hover:not(:disabled) { color: var(--ds-signal); border-color: var(--ds-signal); }
.btkb-source-btn:disabled { opacity: 0.5; cursor: default; }
.btkb-source-btn.is-ghost { color: var(--ds-muted); }

.btkb-center { display: flex; flex-direction: column; flex: 1; min-width: 0; background: var(--ds-bg); }
.btkb-searchbar { flex: none; padding: 10px 14px 8px; display: flex; gap: 8px; align-items: center; }
.btkb-search { flex: 1; padding: 8px 12px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-surface); color: var(--ds-text); font-family: var(--ds-font-body); font-size: 13px; outline: none; transition: border-color 0.15s ease; }
.btkb-search:focus { border-color: var(--ds-signal); }
.btkb-search::placeholder { color: var(--ds-muted); }
.btkb-toggle { flex: none; padding: 6px 10px; border: 1px solid var(--ds-border); border-radius: 3px; background: transparent; color: var(--ds-muted); font-size: 11px; cursor: pointer; white-space: nowrap; transition: color 0.15s ease, border-color 0.15s ease; }
.btkb-toggle:hover { color: var(--ds-text); }
.btkb-toggle.is-on { color: var(--ds-signal); border-color: var(--ds-signal); }
.btkb-center-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 4px 0 20px; }

.btkb-treenode { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 12px; border: none; background: transparent; color: var(--ds-text); font-size: 13px; text-align: left; cursor: pointer; box-sizing: border-box; transition: background-color 0.12s ease; }
.btkb-treenode:hover { background: rgba(235, 240, 246, 0.04); }
.btkb-treenode.is-selected { background: rgba(255, 90, 31, 0.08); }
.btkb-twist { flex: none; width: 12px; color: var(--ds-muted); font-family: var(--ds-font-mono); font-size: 10px; }
.btkb-folder-name { font-family: var(--ds-font-mono); font-size: 12px; color: var(--ds-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.btkb-treenode.is-open .btkb-folder-name { color: var(--ds-signal); }
.btkb-file-title { flex: 1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.btkb-file-time { flex: none; font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); }
.btkb-tree-empty { padding: 6px 12px; color: var(--ds-muted); font-size: 11px; }
.btkb-treeloading { padding: 6px 12px; color: var(--ds-muted); font-size: 11px; }

/* git 状态徽标 */
.btkb-git { flex: none; font-family: var(--ds-font-mono); font-size: 9px; line-height: 1.5; padding: 0 4px; border-radius: 2px; }
.btkb-git.is-modified { color: #ff7b42; border: 1px solid rgba(255, 90, 31, 0.5); }
.btkb-git.is-staged { color: #3fb950; border: 1px solid rgba(63, 185, 80, 0.5); }
.btkb-git.is-untracked { color: #58a6ff; border: 1px solid rgba(88, 166, 255, 0.5); }

.btkb-searchrow { display: flex; flex-direction: column; gap: 2px; padding: 8px 14px; cursor: pointer; border-bottom: 1px solid var(--ds-border); }
.btkb-searchrow:hover { background: rgba(235, 240, 246, 0.04); }
.btkb-searchrow.is-selected { background: rgba(255, 90, 31, 0.08); }
.btkb-searchrow-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.04em; font-size: 13px; color: var(--ds-text); }
.btkb-searchrow-meta { font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); display: flex; align-items: center; gap: 8px; }
.btkb-searchrow-summary { font-size: 12px; color: var(--ds-muted); line-height: 1.5; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.btkb-mark { background: rgba(255, 90, 31, 0.12); color: var(--ds-signal); border-radius: 1px; padding: 0 1px; }

.btkb-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 60px 20px; text-align: center; }
.btkb-empty-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.12em; font-size: 15px; color: var(--ds-text); }
.btkb-empty-hint { font-size: 12px; color: var(--ds-muted); max-width: 420px; }
.btkb-empty-full { flex: 1; min-height: 0; }

.btkb-detail { flex: none; width: var(--btkb-detail-w, 340px); min-width: 220px; max-width: 78vw; display: flex; flex-direction: column; border-left: 1px solid var(--ds-border); background: var(--ds-surface); min-height: 0; position: relative; }
/* 拖拽把手：调详情面板宽度（宽度持久化到 localStorage） */
.btkb-resizer { flex: none; width: 6px; margin-right: -3px; cursor: col-resize; position: relative; z-index: 5; background: transparent; border: none; padding: 0; touch-action: none; }
.btkb-resizer::after { content: ""; position: absolute; inset: 0 2px; background: transparent; transition: background-color 0.15s ease; }
.btkb-resizer:hover::after, .btkb-resizer.is-dragging::after { background: var(--ds-signal); }
.btkb-resizer:focus-visible { outline: 1px solid var(--ds-signal); outline-offset: -1px; }
.btkb.is-resizing { cursor: col-resize; }
.btkb.is-resizing .btkb-detail-body, .btkb.is-resizing .btkb-detail-text { user-select: none; -webkit-user-select: none; }
/* 详情正文必须可选：宿主默认对多数区域 user-select:none */
.btkb-detail-body { user-select: text; -webkit-user-select: text; }
.btkb-detail-text { user-select: text; -webkit-user-select: text; cursor: text; }
/* 非正文区块一律不可选（含高亮条与评论框）：
   它们位于 .btkb-detail-body 内会继承 text ⇒ 按钮文字（如「高亮并评论」）会被当成新选区，
   静默覆盖用户真正选中的引文。 */
.btkb-detail-head, .btkb-detail-meta, .btkb-flags, .btkb-detail-hint,
.btkb-hlbar, .btkb-commentbox, .btkb-detail-section { user-select: none; -webkit-user-select: none; }
.btkb-detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; padding: 14px; border-bottom: 1px solid var(--ds-border); }
.btkb-detail-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.05em; font-size: 15px; line-height: 1.3; color: var(--ds-text); }
.btkb-detail-close { flex: none; border: 1px solid var(--ds-border); background: transparent; color: var(--ds-muted); border-radius: 3px; width: 24px; height: 24px; line-height: 1; cursor: pointer; }
.btkb-detail-close:hover { color: var(--ds-signal); border-color: var(--ds-signal); }
.btkb-detail-meta { display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--ds-border); }
.btkb-detail-meta time { font-family: var(--ds-font-mono); font-size: 11px; color: var(--ds-muted); }
.btkb-detail-body { flex: 1; min-height: 0; overflow-y: auto; padding: 14px; }
.btkb-detail-text { font-size: 13px; color: var(--ds-text); line-height: 1.7; white-space: pre-wrap; word-break: break-word; }
.btkb-detail-empty { flex: 1; display: flex; align-items: center; justify-content: center; padding: 40px 20px; text-align: center; font-size: 12px; color: var(--ds-muted); }
.btkb-detail-loading { flex: 1; display: flex; align-items: center; justify-content: center; font-size: 12px; color: var(--ds-muted); }

/* 高亮 + 评论 */
.btkb-hl { background: rgba(255, 90, 31, 0.18); color: inherit; border-radius: 2px; padding: 0 1px; }
.btkb-hlbar { display: flex; align-items: center; gap: 8px; margin: 10px 0; padding: 6px 10px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); }
.btkb-hlbar-quote { flex: 1; font-size: 11px; color: var(--ds-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btkb-hlbar-btn { flex: none; padding: 4px 10px; border: 1px solid var(--ds-signal); border-radius: 3px; background: transparent; color: var(--ds-signal); font-size: 11px; cursor: pointer; }
.btkb-commentbox { margin: 10px 0; padding: 10px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); display: flex; flex-direction: column; gap: 8px; }
.btkb-comment-quote { font-size: 11px; color: var(--ds-muted); border-left: 2px solid var(--ds-signal); padding-left: 8px; }
.btkb-comment-input { width: 100%; min-height: 60px; padding: 8px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-surface); color: var(--ds-text); font-size: 12px; resize: vertical; outline: none; box-sizing: border-box; }
.btkb-comment-input:focus { border-color: var(--ds-signal); }
.btkb-comment-actions { display: flex; gap: 6px; justify-content: flex-end; }
.btkb-comment-btn { padding: 4px 12px; border: 1px solid var(--ds-border); border-radius: 3px; background: transparent; color: var(--ds-text); font-size: 11px; cursor: pointer; }
.btkb-comment-btn:hover { border-color: var(--ds-signal); color: var(--ds-signal); }
.btkb-comment-btn.is-primary { border-color: var(--ds-signal); color: var(--ds-signal); }

.btkb-detail-section { flex: none; padding: 12px 14px; border-top: 1px solid var(--ds-border); max-height: 220px; overflow-y: auto; }
.btkb-detail-section-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.1em; font-size: 11px; color: var(--ds-muted); margin-bottom: 8px; }
.btkb-ann { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; margin-bottom: 6px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); }
.btkb-ann-quote { font-size: 11px; color: var(--ds-signal); border-left: 2px solid var(--ds-signal); padding-left: 8px; }
.btkb-ann-comment { font-size: 12px; color: var(--ds-text); }
.btkb-ann-meta { display: flex; align-items: center; justify-content: space-between; font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); }
.btkb-ann-del { border: none; background: transparent; color: var(--ds-muted); cursor: pointer; font-size: 14px; line-height: 1; padding: 0 4px; }
.btkb-ann-del:hover { color: var(--ds-signal); }
.btkb-ann-empty { font-size: 11px; color: var(--ds-muted); }
.btkb-detail-hint { font-size: 11px; color: var(--ds-muted); padding: 0 14px 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
.btkb-manual-btn { flex: none; padding: 3px 8px; border: 1px solid var(--ds-border); border-radius: 2px; background: transparent; color: var(--ds-muted); font-family: var(--ds-font-mono); font-size: 10px; cursor: pointer; transition: color 0.15s ease, border-color 0.15s ease; }
.btkb-manual-btn:hover { color: var(--ds-signal); border-color: var(--ds-signal); }
.btkb-mark-error { font-size: 11px; color: #f85149; border-left: 2px solid #f85149; padding-left: 8px; }

/* 缺陷徽标 / 芯片 / 自动评论标签 */
.btkb-defect { flex: none; font-family: var(--ds-font-mono); font-size: 9px; line-height: 1.5; padding: 0 4px; border-radius: 2px; color: #ff5a1f; border: 1px solid rgba(255, 90, 31, 0.6); }
.btkb-defectchip { flex: none; font-family: var(--ds-font-mono); font-size: 9px; line-height: 1.5; padding: 0 5px; border-radius: 2px; }
.btkb-defectchip.is-empty { color: #ff5a1f; border: 1px solid rgba(255, 90, 31, 0.6); }
.btkb-defectchip.is-placeholder { color: #d29922; border: 1px solid rgba(210, 153, 34, 0.6); }
.btkb-defectchip.is-broken-links { color: #f85149; border: 1px solid rgba(248, 81, 73, 0.6); }
.btkb-defectchip.is-json-parse { color: #f85149; border: 1px solid rgba(248, 81, 73, 0.6); }
.btkb-defectchip.is-relative-dead { color: #f85149; border: 1px solid rgba(248, 81, 73, 0.6); }
.btkb-defectchip.is-orphan { color: #58a6ff; border: 1px solid rgba(88, 166, 255, 0.6); }
.btkb-ann-auto { flex: none; font-family: var(--ds-font-mono); font-size: 9px; padding: 0 4px; border-radius: 2px; color: #58a6ff; border: 1px solid rgba(88, 166, 255, 0.5); }
.btkb-flags { flex: none; display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 14px; border-bottom: 1px solid var(--ds-border); }
.btkb-flags-label { font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); }

/* 态势视图（渐进式：总览 → 域 → 缺陷 → 证据） */
.btkb-posture { padding: 12px 14px; display: flex; flex-direction: column; gap: 14px; }
.btkb-posture-card { border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-surface); padding: 12px 14px; }
.btkb-posture-card-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.1em; font-size: 11px; color: var(--ds-muted); margin-bottom: 10px; display: flex; justify-content: space-between; align-items: baseline; gap: 10px; }
.btkb-posture-card-title span { font-family: var(--ds-font-mono); letter-spacing: 0; text-transform: none; font-size: 10px; }
.btkb-kpis { display: flex; flex-wrap: wrap; gap: 18px; }
.btkb-kpi { display: flex; flex-direction: column; gap: 2px; }
.btkb-kpi-value { font-family: var(--ds-font-mono); font-size: 20px; line-height: 1.1; color: var(--ds-text); }
.btkb-kpi-value.is-signal { color: var(--ds-signal); }
.btkb-kpi-label { font-size: 11px; color: var(--ds-muted); }
.btkb-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.btkb-chip { font-family: var(--ds-font-mono); font-size: 10px; padding: 3px 8px; border: 1px solid var(--ds-border); border-radius: 2px; background: transparent; color: var(--ds-muted); cursor: pointer; transition: color 0.15s ease, border-color 0.15s ease; }
.btkb-chip:hover { color: var(--ds-text); border-color: var(--ds-muted); }
.btkb-chip.is-on { color: var(--ds-signal); border-color: var(--ds-signal); }
.btkb-chip.is-blind { border-color: rgba(255, 90, 31, 0.55); color: var(--ds-signal); }
.btkb-chip.is-missed { border-color: rgba(210, 153, 34, 0.55); color: #d29922; }
.btkb-chip.is-known { border-color: rgba(88, 166, 255, 0.4); color: #58a6ff; }
.btkb-chip-count { font-family: var(--ds-font-mono); }
.btkb-bar { height: 6px; border-radius: 2px; background: var(--ds-border); overflow: hidden; display: flex; margin-top: 8px; }
.btkb-bar span { display: block; height: 100%; }
.btkb-bar .seg-blind { background: var(--ds-signal); }
.btkb-bar .seg-missed { background: #d29922; }
.btkb-bar .seg-known { background: #58a6ff; }
.btkb-domrow { display: flex; align-items: center; gap: 10px; width: 100%; padding: 6px 10px; border: 1px solid transparent; border-radius: 3px; background: transparent; color: var(--ds-text); font-size: 12px; text-align: left; cursor: pointer; }
.btkb-domrow:hover { background: rgba(235, 240, 246, 0.04); }
.btkb-domrow.is-on { background: rgba(255, 90, 31, 0.08); border-color: var(--ds-border); }
.btkb-domrow-name { font-family: var(--ds-font-mono); font-size: 12px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btkb-domrow-num { font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); }
.btkb-defrow { display: flex; flex-direction: column; gap: 4px; padding: 8px 12px; border-bottom: 1px solid var(--ds-border); cursor: pointer; }
.btkb-defrow:hover { background: rgba(235, 240, 246, 0.04); }
.btkb-defrow.is-selected { background: rgba(255, 90, 31, 0.08); }
.btkb-defrow-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.btkb-defrow-path { font-family: var(--ds-font-mono); font-size: 11px; color: var(--ds-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btkb-defrow-snippet { font-size: 11px; color: var(--ds-muted); line-height: 1.5; overflow: hidden; text-overflow: ellipsis; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.btkb-defrow-why { font-size: 11px; color: var(--ds-muted); }
.btkb-defrow-why b { color: var(--ds-signal); font-weight: 500; }
.btkb-sev { font-family: var(--ds-font-mono); font-size: 9px; padding: 0 4px; border-radius: 2px; }
.btkb-sev.is-high { color: #ff5a1f; border: 1px solid rgba(255, 90, 31, 0.6); }
.btkb-sev.is-medium { color: #d29922; border: 1px solid rgba(210, 153, 34, 0.55); }
.btkb-sev.is-low { color: #58a6ff; border: 1px solid rgba(88, 166, 255, 0.5); }
.btkb-quad { font-family: var(--ds-font-mono); font-size: 9px; padding: 0 5px; border-radius: 2px; }
.btkb-quad.is-probe-blind { color: #ff5a1f; border: 1px solid rgba(255, 90, 31, 0.6); }
.btkb-quad.is-probe-missed { color: #d29922; border: 1px solid rgba(210, 153, 34, 0.55); }
.btkb-quad.is-probe-known { color: #58a6ff; border: 1px solid rgba(88, 166, 255, 0.5); }
.btkb-quad.is-no-baseline { color: var(--ds-muted); border: 1px solid var(--ds-border); }
.btkb-zone { font-family: var(--ds-font-mono); font-size: 9px; padding: 0 4px; border-radius: 2px; color: var(--ds-muted); border: 1px solid var(--ds-border); }
.btkb-coverage { display: flex; align-items: center; gap: 10px; font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); }
.btkb-coverage-line { flex: 1; height: 4px; border-radius: 2px; background: var(--ds-border); overflow: hidden; }
.btkb-coverage-line span { display: block; height: 100%; background: var(--ds-signal); }
.btkb-snapshot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 8px; font-size: 11px; color: var(--ds-muted); font-family: var(--ds-font-mono); }
.btkb-snapshot-tag { padding: 1px 5px; border: 1px solid var(--ds-border); border-radius: 2px; }
.btkb-snapshot.is-dirty { color: #d29922; }
.btkb-snapshot.is-dirty .btkb-snapshot-tag { border-color: #d29922; }
.btkb-snapshot-time { color: var(--ds-muted); opacity: 0.75; }

/* ---- 知识图谱 ---- */
.btkb-graph { display: flex; flex-direction: column; gap: 10px; height: 100%; min-height: 0; }
.btkb-graph-stats { display: flex; gap: 14px; flex-wrap: wrap; align-items: center; font-size: 11px; color: var(--ds-muted); font-family: var(--ds-font-mono); }
.btkb-graph-stats button { margin-left: auto; }
.btkb-graph-legend { display: flex; gap: 12px; flex-wrap: wrap; font-size: 10px; color: var(--ds-muted); }
.btkb-graph-legend-item { display: inline-flex; align-items: center; gap: 4px; }
.btkb-graph-legend-item i { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
.btkb-graph-canvas { position: relative; flex: 1; min-height: 420px; background: rgba(255,255,255,0.02); border: 1px solid var(--ds-border); border-radius: 6px; overflow: hidden; }
.btkb-graph-svg { display: block; width: 100%; height: 100%; }
.btkb-graph-edge { stroke: #3a4353; stroke-width: 1; }
.btkb-graph-edge.is-active { stroke: var(--ds-signal); stroke-width: 1.6; }
.btkb-graph-edge.is-dim { stroke: #232a34; }
.btkb-graph-node { stroke: #0d1117; stroke-width: 1; cursor: pointer; }
.btkb-graph-node.is-dim { opacity: 0.25; }
.btkb-graph-tip { position: absolute; left: 8px; bottom: 6px; font-size: 10px; color: var(--ds-muted); font-family: var(--ds-font-mono); pointer-events: none; max-width: 70%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btkb-graph-side { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; max-height: 190px; overflow: auto; }
.btkb-graph-side-sec h4 { margin: 0 0 4px; font-size: 11px; color: var(--ds-muted); font-weight: normal; text-transform: uppercase; letter-spacing: 0.08em; }
.btkb-graph-list { list-style: none; margin: 0; padding: 0; font-size: 11px; font-family: var(--ds-font-mono); }
.btkb-graph-list li { display: flex; align-items: center; gap: 6px; padding: 1px 0; }
.btkb-graph-list button { background: none; border: none; color: var(--ds-text); cursor: pointer; padding: 0; font: inherit; text-align: left; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.btkb-graph-list button:hover { color: var(--ds-signal); text-decoration: underline; }
.btkb-graph-badge { color: var(--ds-muted); font-size: 10px; }
.btkb-graph-dang { color: #d29922; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* ---- LLM Wiki 关联 ---- */
.btkb-llmwiki { display: flex; flex-direction: column; gap: 10px; height: 100%; min-height: 0; }
.btkb-llmwiki-stats { display: flex; gap: 14px; flex-wrap: wrap; font-size: 11px; color: var(--ds-muted); font-family: var(--ds-font-mono); }
.btkb-llmwiki-stats .is-warn { color: #d29922; }
.btkb-llmwiki-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; overflow: auto; flex: 1; min-height: 0; }
.btkb-llmwiki-col h4, .btkb-llmwiki-sec h4 { margin: 0 0 6px; font-size: 11px; color: var(--ds-muted); font-weight: normal; text-transform: uppercase; letter-spacing: 0.08em; }
.btkb-llmwiki-sec { margin-top: 12px; }
.btkb-llmwiki-list { list-style: none; margin: 0; padding: 0; font-size: 11px; font-family: var(--ds-font-mono); }
.btkb-llmwiki-list li { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; padding: 3px 0; border-bottom: 1px solid rgba(255,255,255,0.04); }
.btkb-llmwiki-title { background: none; border: none; color: var(--ds-text); cursor: pointer; padding: 0; font: inherit; text-align: left; }
.btkb-llmwiki-title:hover { color: var(--ds-signal); text-decoration: underline; }
.btkb-llmwiki-meta { color: var(--ds-muted); font-size: 10px; }
.btkb-llmwiki-src { color: var(--ds-muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.btkb-llmwiki-src.is-dead { color: #d29922; }

/* ---- Obsidian 插件 ---- */
.btkb-obs { display: flex; flex-direction: column; gap: 10px; height: 100%; min-height: 0; }
.btkb-obs-bar { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.btkb-obs-search { flex: 1; min-width: 180px; background: rgba(255,255,255,0.04); border: 1px solid var(--ds-border); color: var(--ds-text); padding: 4px 8px; border-radius: 4px; font: inherit; font-size: 12px; }
.btkb-obs-count, .btkb-obs-vault { color: var(--ds-muted); font-size: 10px; font-family: var(--ds-font-mono); }
.btkb-obs-vault { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40%; }
.btkb-obs-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 14px; overflow: auto; flex: 1; min-height: 0; }
.btkb-obs-col h4 { margin: 0 0 6px; font-size: 11px; color: var(--ds-muted); font-weight: normal; text-transform: uppercase; letter-spacing: 0.08em; }
.btkb-obs-list { list-style: none; margin: 0; padding: 0; font-size: 11px; }
.btkb-obs-list li { padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,0.05); }
.btkb-obs-row { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.btkb-obs-name { color: var(--ds-text); }
.btkb-obs-id, .btkb-obs-author { color: var(--ds-muted); font-size: 10px; font-family: var(--ds-font-mono); }
.btkb-obs-desc { color: var(--ds-muted); font-size: 10px; margin: 2px 0 4px; }
.btkb-obs-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.btkb-obs-install, .btkb-obs-uninstall { background: none; border: 1px solid var(--ds-border); color: var(--ds-text); padding: 1px 7px; border-radius: 3px; cursor: pointer; font: inherit; font-size: 10px; }
.btkb-obs-install:hover, .btkb-obs-uninstall:hover { border-color: var(--ds-signal); color: var(--ds-signal); }
.btkb-obs-badge { color: var(--ds-muted); font-size: 10px; border: 1px solid var(--ds-border); border-radius: 2px; padding: 0 5px; }
.btkb-obs-badge.is-on { color: #3fbf7f; border-color: #3fbf7f; }
.btkb-obs-confirm { color: #d29922; font-size: 10px; display: inline-flex; gap: 6px; align-items: center; }
.btkb-obs-yes { background: none; border: 1px solid #d29922; color: #d29922; padding: 1px 7px; border-radius: 3px; cursor: pointer; font: inherit; font-size: 10px; }
.btkb-memory { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.btkb-mem-stats { flex: none; display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--ds-border); font-family: var(--ds-font-mono); font-size: 11px; color: var(--ds-text); }
.btkb-mem-muted { color: var(--ds-muted); }
.btkb-mem-body { flex: 1; min-height: 0; display: grid; grid-template-columns: 1fr 1fr; gap: 0; overflow: hidden; }
.btkb-mem-left { min-height: 0; overflow-y: auto; padding: 12px 14px 24px; border-right: 1px solid var(--ds-border); }
.btkb-mem-right { min-height: 0; overflow-y: auto; padding: 12px 14px 24px; display: flex; flex-direction: column; gap: 14px; }
.btkb-mem-sec { display: flex; flex-direction: column; gap: 8px; }
.btkb-mem-sec-title { display: flex; align-items: center; gap: 10px; font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.1em; font-size: 11px; color: var(--ds-muted); }
.btkb-mem-list { display: flex; flex-direction: column; gap: 6px; }
.btkb-mem-empty { padding: 14px 0; font-size: 12px; color: var(--ds-muted); }
.btkb-mem-note { border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-surface); padding: 8px 10px; }
.btkb-mem-note.is-muted { opacity: 0.55; }
.btkb-mem-note-head { display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
.btkb-mem-type { font-family: var(--ds-font-mono); font-size: 9px; padding: 0 4px; border-radius: 2px; color: #58a6ff; border: 1px solid rgba(88, 166, 255, 0.5); }
.btkb-mem-status { font-family: var(--ds-font-mono); font-size: 9px; padding: 0 4px; border-radius: 2px; color: var(--ds-muted); border: 1px solid var(--ds-border); }
.btkb-mem-status.is-active { color: #3fb950; border-color: rgba(63, 185, 80, 0.5); }
.btkb-mem-imp { margin-left: auto; font-family: var(--ds-font-mono); font-size: 10px; color: #ffd23f; }
.btkb-mem-note-title { font-family: var(--ds-font-title); text-transform: uppercase; letter-spacing: 0.04em; font-size: 13px; color: var(--ds-text); }
.btkb-mem-note-text { font-size: 12px; color: var(--ds-text); line-height: 1.5; margin: 2px 0 4px; word-break: break-word; }
.btkb-mem-note-meta { display: flex; justify-content: space-between; gap: 10px; font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); overflow: hidden; }
.btkb-mem-time { flex: none; }
.btkb-mem-form { display: flex; flex-direction: column; gap: 6px; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--ds-border); }
.btkb-mem-form-row { display: flex; gap: 6px; }
.btkb-mem-select { flex: 1; padding: 6px 8px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); color: var(--ds-text); font-family: var(--ds-font-mono); font-size: 11px; outline: none; }
.btkb-mem-select:focus { border-color: var(--ds-signal); }
.btkb-mem-input { width: 100%; padding: 6px 8px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); color: var(--ds-text); font-size: 12px; outline: none; box-sizing: border-box; }
.btkb-mem-input:focus { border-color: var(--ds-signal); }
.btkb-mem-textarea { width: 100%; min-height: 52px; padding: 6px 8px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); color: var(--ds-text); font-size: 12px; resize: vertical; outline: none; box-sizing: border-box; }
.btkb-mem-textarea:focus { border-color: var(--ds-signal); }
.btkb-mem-form-actions { display: flex; align-items: center; gap: 8px; justify-content: flex-end; }
.btkb-mem-injected { margin: 0; padding: 10px 12px; border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-surface); color: var(--ds-text); font-family: var(--ds-font-mono); font-size: 11px; line-height: 1.6; white-space: pre-wrap; word-break: break-word; max-height: 260px; overflow-y: auto; }
.btkb-mem-dreamstats { font-family: var(--ds-font-mono); font-size: 11px; color: var(--ds-signal); }
.btkb-mem-ops { display: flex; flex-direction: column; gap: 6px; }
.btkb-mem-op { border: 1px solid var(--ds-border); border-radius: 3px; background: var(--ds-bg); padding: 8px 10px; }
.btkb-mem-op-head { display: flex; align-items: center; gap: 8px; margin-bottom: 3px; }
.btkb-mem-op-type { font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-signal); text-transform: uppercase; letter-spacing: 0.06em; }
.btkb-mem-op-conf { font-family: var(--ds-font-mono); font-size: 10px; color: var(--ds-muted); }
.btkb-mem-op-reason { font-size: 12px; color: var(--ds-text); line-height: 1.5; }
.btkb-mem-op-ev { font-family: var(--ds-font-mono); font-size: 10px; color: #d29922; margin-top: 3px; }
.btkb-mem-op-actions { display: flex; justify-content: flex-end; margin-top: 6px; }
.btkb-mem-ops-actions { display: flex; gap: 6px; justify-content: flex-end; margin-top: 8px; }
`;

    function highlightText(text, query) {
      const q = (query || '').trim();
      if (!q) return text;
      const lower = text.toLowerCase();
      const ql = q.toLowerCase();
      const out = [];
      let idx = 0;
      let i = lower.indexOf(ql);
      let k = 0;
      while (i !== -1) {
        if (i > idx) out.push(text.slice(idx, i));
        out.push(h('mark', { key: 'm' + k++, className: 'btkb-mark' }, text.slice(i, i + q.length)));
        idx = i + q.length;
        i = lower.indexOf(ql, idx);
      }
      if (idx < text.length) out.push(text.slice(idx));
      return out;
    }

    function renderHighlighted(text, annotations) {
      const quotes = (annotations || []).map(a => a.quote).filter(q => q && q.length > 1);
      if (quotes.length === 0) return text;
      quotes.sort((a, b) => b.length - a.length);
      const out = [];
      let idx = 0;
      let k = 0;
      while (idx < text.length) {
        let best = null;
        for (const q of quotes) {
          const i = text.indexOf(q, idx);
          if (i !== -1 && (!best || i < best.start)) best = { start: i, end: i + q.length };
        }
        if (!best) break;
        if (best.start > idx) out.push(text.slice(idx, best.start));
        out.push(h('mark', { key: 'hl' + k++, className: 'btkb-hl' }, text.slice(best.start, best.end)));
        idx = best.end;
      }
      if (idx < text.length) out.push(text.slice(idx));
      return out;
    }

    function truncate(s, n) {
      return s.length > n ? s.slice(0, n) + '…' : s;
    }

    function GitBadge({ git, t }) {
      if (!git || git === 'clean') return null;
      const label = git === 'modified' ? 'M' : git === 'staged' ? 'S' : 'U';
      const tip = git === 'modified' ? t('gitModified') : git === 'staged' ? t('gitStaged') : t('gitUntracked');
      return h('span', { className: 'btkb-git is-' + git, title: tip }, label);
    }

    function DefectDot({ file }) {
      if (!file.empty && !file.placeholder) return null;
      const tip = file.empty ? '空文件' : '占位串';
      return h('span', { className: 'btkb-defect', title: tip }, '!');
    }

    function defectKindLabel(kind, t) {
      switch (kind) {
        case 'empty': return t('defectEmpty');
        case 'placeholder': return t('defectPlaceholder');
        case 'broken-links': return t('defectBroken');
        case 'relative-dead': return t('defectRelativeDead');
        case 'orphan': return t('defectOrphan');
        default: return kind;
      }
    }

    function entryDefectKinds(entry) {
      const kinds = [];
      if (entry.empty) kinds.push('empty');
      if (entry.placeholder) kinds.push('placeholder');
      if (entry.brokenLinks && entry.brokenLinks.length > 0) kinds.push('broken-links');
      if (entry.relativeDead && entry.relativeDead.length > 0) kinds.push('relative-dead');
      if (entry.orphan) kinds.push('orphan');
      return kinds;
    }

    // ------------------------------------------------------------------
    // 组件
    // ------------------------------------------------------------------
    function StatusBar({ domains, activeDomainId, t }) {
      const items = [];
      domains.forEach((d, i) => {
        if (i > 0) items.push(h('span', { key: 'link' + i, className: 'btkb-status-link' }));
        const active = d.id === activeDomainId;
        items.push(h('div', { key: d.id, className: 'btkb-status-node' + (active ? ' is-active' : '') }, [
          h('span', { className: 'btkb-status-dot' }),
          h('span', { className: 'btkb-status-name' }, d.name),
        ]));
      });
      return h('div', { className: 'btkb-statusbar', role: 'status', 'aria-label': t('statusBarLabel') }, [
        h('span', { className: 'btkb-status-caption' }, t('statusBarLabel')),
        h('div', { className: 'btkb-status-line' }, items),
      ]);
    }

    function DomainNav({ domains, activeDomainId, onSelect, t }) {
      return h('nav', { className: 'btkb-nav' },
        domains.map(d => {
          const active = d.id === activeDomainId;
          return h('button', {
            key: d.id, type: 'button',
            className: 'btkb-nav-item' + (active ? ' is-active' : ''),
            onClick: () => onSelect(d.id),
          }, [
            h('span', { className: 'btkb-nav-name' }, d.name),
            h('span', { className: 'btkb-nav-count' }, String(d.count)),
          ]);
        }),
      );
    }

    function SourceBar({ source, sourceInput, setSourceInput, onChangeSource, onApplyInput, onReload, busy, t }) {
      const root = source ? source.root : '';
      return h('div', { className: 'btkb-sourcebar' }, [
        h('div', { className: 'btkb-sourcebar-title' }, t('sourceLabel')),
        h('div', { className: 'btkb-source-path', title: root }, root || '—'),
        h('input', {
          className: 'btkb-source-input', type: 'text',
          placeholder: t('sourcePlaceholder'), value: sourceInput,
          onChange: (e) => setSourceInput(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter') onApplyInput(); },
        }),
        h('div', { className: 'btkb-source-actions' }, [
          h('button', { type: 'button', className: 'btkb-source-btn', onClick: onChangeSource, disabled: busy }, t('changeSource')),
          h('button', { type: 'button', className: 'btkb-source-btn is-ghost', onClick: onReload, disabled: busy }, t('reload')),
        ]),
      ]);
    }

    function FolderRow({ folder, depth, expanded, onToggle }) {
      return h('button', {
        type: 'button',
        className: 'btkb-treenode btkb-folder' + (expanded ? ' is-open' : ''),
        style: { paddingLeft: (12 + depth * 14) + 'px' },
        onClick: () => onToggle(folder.path),
      }, [
        h('span', { className: 'btkb-twist' }, expanded ? '▾' : '▸'),
        h('span', { className: 'btkb-folder-name' }, folder.name),
      ]);
    }

    function FileRow({ file, depth, selected, onSelect, t }) {
      return h('button', {
        type: 'button',
        className: 'btkb-treenode btkb-file' + (selected ? ' is-selected' : ''),
        style: { paddingLeft: (12 + depth * 14) + 'px' },
        onClick: () => onSelect(file.id),
      }, [
        h('span', { className: 'btkb-twist' }),
        h('span', { className: 'btkb-file-title' }, file.title),
        h(GitBadge, { git: file.git, t }),
        h(DefectDot, { file }),
        h('time', { className: 'btkb-file-time', dateTime: file.updatedAt }, file.updatedAt),
      ]);
    }

    function TreeNodes({ path, depth, state, t }) {
      const node = state.childrenByPath[path];
      if (!node) {
        return h('div', { className: 'btkb-treeloading', style: { paddingLeft: (12 + depth * 14) + 'px' } }, t('loading'));
      }
      const out = [];
      for (const folder of node.folders || []) {
        const expanded = !!state.expanded[folder.path];
        out.push(h(FolderRow, { key: folder.path, folder, depth, expanded, onToggle: state.toggleFolder }));
        if (expanded) {
          out.push(h(TreeNodes, { key: folder.path + '::c', path: folder.path, depth: depth + 1, state, t }));
        }
      }
      for (const file of node.files || []) {
        out.push(h(FileRow, { key: file.id, file, depth, selected: state.selectedEntryId === file.id, onSelect: state.selectFile, t }));
      }
      if (out.length === 0) {
        return h('div', { className: 'btkb-tree-empty', style: { paddingLeft: (12 + depth * 14) + 'px' } }, t('emptyFolder'));
      }
      return out;
    }

    function SearchResults({ entries, query, selectedId, onSelect, t }) {
      if (!entries || entries.length === 0) {
        return h('div', { className: 'btkb-empty' }, [h('div', { className: 'btkb-empty-title' }, t('noResults'))]);
      }
      return entries.map(e => {
        const selected = e.id === selectedId;
        return h('button', {
          key: e.id, type: 'button',
          className: 'btkb-searchrow' + (selected ? ' is-selected' : ''),
          onClick: () => onSelect(e.id),
        }, [
          h('div', { className: 'btkb-searchrow-title' }, highlightText(e.title, query)),
          h('div', { className: 'btkb-searchrow-meta' }, [
            h('span', null, e.domainName + ' · ' + e.updatedAt),
            h(GitBadge, { git: e.git, t }),
          ]),
          h('div', { className: 'btkb-searchrow-summary' }, highlightText(e.summary, query)),
        ]);
      });
    }

    function ChangedList({ entries, selectedId, onSelect, t }) {
      if (!entries || entries.length === 0) {
        return h('div', { className: 'btkb-empty' }, [h('div', { className: 'btkb-empty-title' }, t('noResults'))]);
      }
      return entries.map(e => {
        const selected = e.id === selectedId;
        return h('button', {
          key: e.id, type: 'button',
          className: 'btkb-searchrow' + (selected ? ' is-selected' : ''),
          onClick: () => onSelect(e.id),
        }, [
          h('div', { className: 'btkb-searchrow-title' }, e.title),
          h('div', { className: 'btkb-searchrow-meta' }, [
            h('span', null, e.id),
            h(GitBadge, { git: e.git, t }),
          ]),
          h('div', { className: 'btkb-searchrow-summary' }, e.summary),
        ]);
      });
    }

    function DetailPanel({ entry, annotations, entryDefects, loading, onClose, onCaptureSelection, selectionQuote, commentOpen, commentDraft, setCommentDraft, onOpenComment, onSaveComment, onCancelComment, onDeleteAnnotation, manualMode, manualQuote, setManualQuote, onOpenManual, markError, t }) {
      if (loading) {
        return h('aside', { className: 'btkb-detail' }, [h('div', { className: 'btkb-detail-loading' }, t('loading'))]);
      }
      if (!entry) {
        return h('aside', { className: 'btkb-detail' }, [h('div', { className: 'btkb-detail-empty' }, t('detailEmpty'))]);
      }
      const anns = annotations || [];
      const bodyChildren = [];
      bodyChildren.push(h('div', { className: 'btkb-detail-text' }, renderHighlighted(entry.content, anns)));
      if (selectionQuote && !commentOpen) {
        bodyChildren.push(h('div', { className: 'btkb-hlbar' }, [
          h('span', { className: 'btkb-hlbar-quote' }, '「' + truncate(selectionQuote, 40) + '」'),
          h('button', { type: 'button', className: 'btkb-hlbar-btn', onClick: onOpenComment }, t('highlight')),
        ]));
      }
      if (commentOpen) {
        bodyChildren.push(h('div', { className: 'btkb-commentbox' }, [
          manualMode
            ? h('textarea', {
              className: 'btkb-comment-input', value: manualQuote,
              onChange: (e) => setManualQuote(e.target.value),
              placeholder: t('markQuotePlaceholder'), 'aria-label': t('markQuote'),
            })
            : h('div', { className: 'btkb-comment-quote' }, '「' + truncate(selectionQuote || '', 80) + '」'),
          h('textarea', { className: 'btkb-comment-input', value: commentDraft, onChange: (e) => setCommentDraft(e.target.value), placeholder: t('commentPlaceholder'), 'aria-label': t('commentPlaceholder') }),
          markError ? h('div', { className: 'btkb-mark-error' }, markError) : null,
          h('div', { className: 'btkb-comment-actions' }, [
            h('button', { type: 'button', className: 'btkb-comment-btn', onClick: onCancelComment }, t('cancel')),
            h('button', { type: 'button', className: 'btkb-comment-btn is-primary', onClick: onSaveComment }, t('save')),
          ]),
        ].filter(Boolean)));
      }
      return h('aside', { className: 'btkb-detail' }, [
        h('div', { className: 'btkb-detail-head' }, [
          h('div', { className: 'btkb-detail-title' }, entry.title),
          h('button', { type: 'button', className: 'btkb-detail-close', onClick: onClose, 'aria-label': t('collapse') }, '×'),
        ]),
        h('div', { className: 'btkb-detail-meta' }, [
          h('span', null, entry.domainName),
          h(GitBadge, { git: entry.git, t }),
          h('time', { dateTime: entry.updatedAt }, t('updatedAt') + ' ' + entry.updatedAt),
        ]),
        h('div', { className: 'btkb-flags' }, [
          ...entryDefectKinds(entry).map(k => h('span', { key: k, className: 'btkb-defectchip is-' + k }, defectKindLabel(k, t))),
          entry.staleMonths >= 12 ? h('span', { key: 'stale', className: 'btkb-defectchip is-orphan' }, t('staleLabel') + ' ' + entry.staleMonths + '月') : null,
          (entry.backlinks && entry.backlinks.length > 0)
            ? h('span', { key: 'bl', className: 'btkb-flags-label' }, t('backlinksLabel') + ': ' + entry.backlinks.length)
            : null,
        ].filter(Boolean)),
        h('div', { className: 'btkb-detail-body', onMouseUp: onCaptureSelection }, bodyChildren),
        h('div', { className: 'btkb-detail-hint' }, [
          h('span', null, t('selectText')),
          h('button', { type: 'button', className: 'btkb-manual-btn', onClick: onOpenManual, title: t('markManualHint') }, t('markManual')),
        ]),
        (entryDefects && entryDefects.length > 0)
          ? h('div', { className: 'btkb-detail-section' }, [
            h('div', { className: 'btkb-detail-section-title' }, t('defects') + ' (' + entryDefects.length + ')'),
            entryDefects.map(d => h('div', { key: d.family, className: 'btkb-defrow', style: { borderBottom: 'none', padding: '6px 0' } }, [
              h('div', { className: 'btkb-defrow-head' }, [
                h('span', { className: 'btkb-defectchip is-' + d.family }, d.label || d.family),
                h('span', { className: 'btkb-sev is-' + d.severity }, d.severity),
                h('span', { className: 'btkb-quad is-' + d.probe.quadrant }, quadLabelOf(d.probe.quadrant, t)),
                d.line ? h('span', { className: 'btkb-defrow-num' }, 'L' + d.line) : null,
              ]),
              h('div', { className: 'btkb-defrow-why' }, [h('b', null, t('whyLabel') + ': '), d.why]),
              h('div', { className: 'btkb-defrow-why' }, [h('b', null, t('actionLabel') + ': '), d.action]),
              d.hint ? h('div', { className: 'btkb-defrow-why' }, d.hint) : null,
            ])),
          ])
          : null,
        h('div', { className: 'btkb-detail-section' }, [
          h('div', { className: 'btkb-detail-section-title' }, t('annotations') + ' (' + anns.length + ')'),
          anns.length > 0
            ? anns.map(a => {
                const isAuto = a.origin === 'auto';
                return h('div', { key: a.id, className: 'btkb-ann' }, [
                  isAuto
                    ? h('div', { className: 'btkb-ann-comment' }, a.comment || a.quote)
                    : h('div', { className: 'btkb-ann-quote' }, '「' + a.quote + '」'),
                  !isAuto && a.comment ? h('div', { className: 'btkb-ann-comment' }, a.comment) : null,
                  h('div', { className: 'btkb-ann-meta' }, [
                    h('span', null, (a.createdAt || '').slice(0, 10)),
                    isAuto ? h('span', { className: 'btkb-ann-auto' }, t('autoTag')) : null,
                    h('button', { type: 'button', className: 'btkb-ann-del', onClick: () => onDeleteAnnotation(a.id), 'aria-label': t('collapse') }, '×'),
                  ]),
                ]);
              })
            : h('div', { className: 'btkb-ann-empty' }, t('noAnnotations')),
        ]),
      ]);
    }

    // ------------------------------------------------------------------
    // 态势视图（渐进式：总览 → 象限/族/区域 → 域 → 缺陷 → 证据）
    // ------------------------------------------------------------------
    const QUAD_CLASS = { 'probe-blind': 'is-blind', 'probe-missed': 'is-missed', 'probe-known': 'is-known', 'no-baseline': '' };

    function FilterChip({ on, label, count, cls, onClick }) {
      return h('button', {
        key: 'chip-' + label,
        type: 'button',
        className: 'btkb-chip' + (on ? ' is-on' : '') + (cls ? ' ' + cls : ''),
        onClick,
      }, [h('span', null, label), h('span', { className: 'btkb-chip-count' }, ' ' + String(count))]);
    }

    function PostureCard({ title, extra, children }) {
      return h('div', { className: 'btkb-posture-card' }, [
        h('div', { className: 'btkb-posture-card-title' }, [h('span', null, title), extra ? h('span', null, extra) : null]),
        children,
      ]);
    }

    /**
     * LLM Wiki 关联视图：这条知识从哪来。
     *
     * 识别的是知识页顶部的 `> Raw:` / `> Sources:` / `> Updated:` 标记
     * （不是 frontmatter —— LLM Wiki 的样例页就是这么写的）。
     */
    function LlmWikiView({ data, onSelect, t }) {
      const stats = data.stats || {};
      const pages = data.pages || [];
      const sources = data.sources || [];
      const dangling = data.danglingIndex || [];
      const unlisted = data.unlistedPages || [];
      const srcOf = new Map(sources.map(s => [s.id, s]));

      if (!pages.length) {
        return h('div', { className: 'btkb-empty' }, [
          h('div', { className: 'btkb-empty-title' }, t('llmwikiNoPages')),
          h('div', { className: 'btkb-empty-hint' }, t('llmwikiHint')),
        ]);
      }

      return h('div', { className: 'btkb-llmwiki' }, [
        h('div', { className: 'btkb-llmwiki-stats' }, [
          h('span', null, t('llmwikiPages') + ' ' + (stats.pages || 0)),
          h('span', null, t('llmwikiSources') + ' ' + (stats.sources || 0)),
          h('span', null, t('llmwikiIndexes') + ' ' + (stats.indexes || 0)),
          h('span', null, t('llmwikiIndexed') + ' ' + (stats.indexedPages || 0) + '/' + (stats.pages || 0)),
          (stats.unlistedPages || 0) ? h('span', { className: 'is-warn' }, t('llmwikiUnlisted') + ' ' + stats.unlistedPages) : null,
          (stats.danglingIndex || 0) ? h('span', { className: 'is-warn' }, t('llmwikiDangling') + ' ' + stats.danglingIndex) : null,
        ].filter(Boolean)),
        h('div', { className: 'btkb-llmwiki-cols' }, [
          h('div', { className: 'btkb-llmwiki-col' }, [
            h('h4', null, t('llmwikiPages')),
            h('ul', { className: 'btkb-llmwiki-list' }, pages.map(p => h('li', { key: 'pg-' + p.id }, [
              h('button', { type: 'button', className: 'btkb-llmwiki-title', onClick: () => onSelect && onSelect(p.id) }, p.id),
              p.updated ? h('span', { className: 'btkb-llmwiki-meta' }, p.updated) : null,
              p.rawId ? h('span', { className: 'btkb-llmwiki-src' + (p.rawAlive ? '' : ' is-dead'),
                title: p.rawId }, '→ ' + p.rawId) : null,
              p.sources ? h('span', { className: 'btkb-llmwiki-src', title: p.sources }, '源: ' + p.sources.slice(0, 60)) : null,
            ].filter(Boolean)))),
          ]),
          h('div', { className: 'btkb-llmwiki-col' }, [
            h('h4', null, t('llmwikiSources')),
            h('ul', { className: 'btkb-llmwiki-list' }, sources.map(s => h('li', { key: 'src-' + s.id }, [
              h('span', { className: 'btkb-llmwiki-title' }, s.id),
              h('span', { className: 'btkb-llmwiki-meta' }, '← ' + (s.linkedFrom || []).length + ' 页'),
            ]))),
            unlisted.length ? h('div', { className: 'btkb-llmwiki-sec' }, [
              h('h4', null, t('llmwikiUnlisted') + ' (' + unlisted.length + ')'),
              h('ul', { className: 'btkb-llmwiki-list' }, unlisted.slice(0, 20).map(x =>
                h('li', { key: 'unl-' + x }, h('button', { type: 'button', onClick: () => onSelect && onSelect(x) }, x)))),
            ]) : null,
            dangling.length ? h('div', { className: 'btkb-llmwiki-sec' }, [
              h('h4', null, t('llmwikiDangling') + ' (' + dangling.length + ')'),
              h('ul', { className: 'btkb-llmwiki-list' }, dangling.slice(0, 20).map((d, i) =>
                h('li', { key: 'dng-' + i }, h('span', { className: 'btkb-llmwiki-src is-dead' },
                  (d.index || '') + ' → ' + (d.target || ''))))),
            ]) : null,
          ].filter(Boolean)),
        ]),
      ]);
    }

    /**
     * Obsidian 社区插件视图：搜索官方清单、看已装、装/卸。
     *
     * 安装会把**第三方代码**写进 vault ⇒ 按钮点下去要再确认一次。
     */
    function ObsidianPluginsView({ data, onAction, busy, t }) {
      const [q, setQ] = useState('')
      const [confirmId, setConfirmId] = useState(null)
      const results = data.results || [];
      const installed = data.installed || [];

      return h('div', { className: 'btkb-obs' }, [
        h('div', { className: 'btkb-obs-bar' }, [
          h('input', {
            className: 'btkb-obs-search', type: 'text', value: q,
            placeholder: t('obsidianSearch'),
            onChange: (e) => setQ(e.target.value),
            onKeyDown: (e) => { if (e.key === 'Enter') onAction('search', q) },
          }),
          h('button', { type: 'button', className: 'btkb-toggle', onClick: () => onAction('search', q) }, t('obsidianSearch')),
          data.total ? h('span', { className: 'btkb-obs-count' }, t('obsidianPluginCount') + ' ' + data.total) : null,
          data.vaultRoot ? h('span', { className: 'btkb-obs-vault' }, 'vault: ' + data.vaultRoot) : null,
        ].filter(Boolean)),
        h('div', { className: 'btkb-obs-cols' }, [
          h('div', { className: 'btkb-obs-col' }, [
            h('h4', null, t('obsidianPlugins') + (data.total ? ' (' + data.total + ')' : '')),
            h('ul', { className: 'btkb-obs-list' }, results.map(r => h('li', { key: 'r-' + r.id }, [
              h('div', { className: 'btkb-obs-row' }, [
                h('span', { className: 'btkb-obs-name' }, r.name || r.id),
                h('span', { className: 'btkb-obs-id' }, r.id),
                h('span', { className: 'btkb-obs-author' }, r.author || ''),
              ]),
              h('div', { className: 'btkb-obs-desc' }, r.description || ''),
              h('div', { className: 'btkb-obs-actions' }, [
                r.installed
                  ? h('span', { className: 'btkb-obs-badge' }, t('obsidianInstalled'))
                  : (confirmId === r.id
                    ? h('span', { className: 'btkb-obs-confirm' }, [
                      h('span', null, t('obsidianConfirm')),
                      h('button', { type: 'button', className: 'btkb-obs-yes', onClick: () => { setConfirmId(null); onAction('install', r.id) } }, t('obsidianInstall')),
                      h('button', { type: 'button', onClick: () => setConfirmId(null) }, '×'),
                    ])
                    : h('button', { type: 'button', className: 'btkb-obs-install', onClick: () => setConfirmId(r.id) }, t('obsidianInstall'))),
              ]),
            ]))),
          ]),
          h('div', { className: 'btkb-obs-col' }, [
            h('h4', null, t('obsidianInstalled') + ' (' + installed.length + ')'),
            h('ul', { className: 'btkb-obs-list' }, installed.map(p => h('li', { key: 'i-' + p.id }, [
              h('div', { className: 'btkb-obs-row' }, [
                h('span', { className: 'btkb-obs-name' }, p.name || p.id),
                h('span', { className: 'btkb-obs-id' }, p.id),
                p.version ? h('span', { className: 'btkb-obs-author' }, 'v' + p.version) : null,
              ].filter(Boolean)),
              h('div', { className: 'btkb-obs-actions' }, [
                h('span', { className: 'btkb-obs-badge' + (p.enabled ? ' is-on' : '') }, p.enabled ? '已启用' : '未启用'),
                h('button', {
                  type: 'button', className: 'btkb-obs-uninstall',
                  onClick: () => { if (confirmId === 'un-' + p.id) { setConfirmId(null); onAction('uninstall', p.id) } else setConfirmId('un-' + p.id) },
                }, t('obsidianUninstall')),
                confirmId === 'un-' + p.id ? h('span', { className: 'btkb-obs-confirm' }, '确定删除该插件目录？') : null,
              ]),
            ]))),
          ]),
        ]),
      ]);
    }

    /**
     * 知识图谱视图。
     *
     * 渲染的是服务端算好的力导向布局坐标（客户端不重算 ⇒ 大图也不卡）。
     * 只画「有连接的节点」——孤立点没有连线，在图上是一堆散点，噪声大于信号；
     * 它们的数量在统计条里如实显示，点「孤立点」列表能逐条跳进去。
     */
    function GraphView({ data, onSelect, t }) {
      const stats = data.stats || {};
      const positions = data.positions || {};
      const nodes = data.nodes || [];
      const edges = data.edges || [];
      const [hover, setHover] = useState(null);
      const [onlyHubs, setOnlyHubs] = useState(false);

      // 邻接表（点选高亮用）
      const adj = useMemo(() => {
        const m = new Map();
        for (const e of edges) {
          if (!m.has(e.from)) m.set(e.from, new Set());
          if (!m.has(e.to)) m.set(e.to, new Set());
          m.get(e.from).add(e.to);
          m.get(e.to).add(e.from);
        }
        return m;
      }, [edges]);

      const W = 1200, H = 760;
      const placed = nodes.filter(n => positions[n.id]);
      const maxDeg = Math.max(1, ...placed.map(n => n.degree));
      const hubSet = new Set((data.hubs || []).slice(0, 12).map(h => h.id));
      const shown = onlyHubs ? placed.filter(n => hubSet.has(n.id)) : placed;

      // 颜色：按域分色，枢纽加亮
      const domains = [...new Set(placed.map(n => n.domain))];
      const dColor = new Map();
      const PALETTE = ['#4a9eff', '#ff8f3f', '#3fbf7f', '#c86bff', '#ff5a7a', '#ffd23f', '#4ad9d9', '#ff9ec7', '#9ee493', '#d4a373'];
      domains.forEach((d, i) => dColor.set(d, PALETTE[i % PALETTE.length]));
      const baseColor = '#4a5568';

      const nb = hover ? adj.get(hover) : null;

      return h('div', { className: 'btkb-graph' }, [
        h('div', { className: 'btkb-graph-stats' }, [
          h('span', null, t('graphNodes') + ' ' + (stats.nodes || 0)),
          h('span', null, t('graphEdges') + ' ' + (stats.edges || 0)),
          h('span', null, t('graphOrphans') + ' ' + (stats.orphans || 0)),
          h('span', null, t('graphDangling') + ' ' + (stats.dangling || 0)),
          h('span', null, t('graphClusters') + ' ' + (stats.clusters || 0)),
          h('span', null, t('graphCrossDomain') + ' ' + (stats.crossDomainNodes || 0)),
          h('button', {
            type: 'button', className: 'btkb-toggle' + (onlyHubs ? ' is-on' : ''),
            onClick: () => setOnlyHubs(!onlyHubs),
          }, t('graphOnlyHubs')),
        ]),
        h('div', { className: 'btkb-graph-legend' },
          domains.slice(0, 10).map((d, i) => h('span', { className: 'btkb-graph-legend-item', key: 'lg-' + d },
            [h('i', { style: { background: PALETTE[i % PALETTE.length] } }), h('span', null, d)]))),
        h('div', { className: 'btkb-graph-canvas' }, [
          h('svg', { width: '100%', viewBox: '0 0 ' + W + ' ' + H, className: 'btkb-graph-svg' }, [
            // 边
            h('g', null, edges.map((e, i) => {
              const a = positions[e.from], b = positions[e.to];
              if (!a || !b) return null;
              const active = hover && (e.from === hover || e.to === hover);
              return h('line', {
                key: 'e' + i, x1: a.x, y1: a.y, x2: b.x, y2: b.y,
                className: 'btkb-graph-edge' + (active ? ' is-active' : (hover ? ' is-dim' : '')),
              });
            }).filter(Boolean)),
            // 节点
            h('g', null, shown.map(n => {
              const p = positions[n.id];
              const r = 4 + Math.round(9 * (n.degree / maxDeg));
              const active = !hover || n.id === hover || (nb && nb.has(n.id));
              const fill = hubSet.has(n.id) ? '#ff8f3f' : (dColor.get(n.domain) || baseColor);
              return h('circle', {
                key: 'n' + n.id, cx: p.x, cy: p.y, r,
                fill, className: 'btkb-graph-node' + (active ? '' : ' is-dim'),
                onMouseEnter: () => setHover(n.id),
                onMouseLeave: () => setHover(null),
                onClick: () => onSelect && onSelect(n.id),
              });
            })),
          ]),
          h('div', { className: 'btkb-graph-tip' }, hover
            ? (nodes.find(n => n.id === hover) || {}).id || ''
            : t('graphHint')),
        ]),
        h('div', { className: 'btkb-graph-side' }, [
          h('div', { className: 'btkb-graph-side-sec' }, [
            h('h4', null, t('graphHubs')),
            h('ul', { className: 'btkb-graph-list' }, (data.hubs || []).slice(0, 10).map(x =>
              h('li', { key: 'hub-' + x.id }, [
                h('button', { type: 'button', onClick: () => onSelect && onSelect(x.id) }, x.id),
                h('span', { className: 'btkb-graph-badge' }, 'deg ' + x.degree),
              ]))),
          ]),
          h('div', { className: 'btkb-graph-side-sec' }, [
            h('h4', null, t('graphOrphanList') + ' (' + (data.orphans || []).length + ')'),
            h('ul', { className: 'btkb-graph-list' }, (data.orphans || []).slice(0, 12).map(x =>
              h('li', { key: 'orp-' + x }, h('button', { type: 'button', onClick: () => onSelect && onSelect(x) }, x)))),
          ]),
          (data.dangling || []).length ? h('div', { className: 'btkb-graph-side-sec' }, [
            h('h4', null, t('graphDanglingList') + ' (' + (data.dangling || []).length + ')'),
            h('ul', { className: 'btkb-graph-list' }, (data.dangling || []).slice(0, 12).map((x, i) =>
              h('li', { key: 'dng-' + i }, h('span', { className: 'btkb-graph-dang' }, x.from + ' → ' + x.target)))),
          ]) : null,
        ].filter(Boolean)),
      ]);
    }

    const NOTE_TYPE_LABEL = { user: '用户偏好', feedback: '纠正', project: '项目事实', reference: '参考' };
    const NOTE_STATUS_LABEL = { active: '活跃', superseded: '已取代', stale: '过时' };
    const NOTE_TYPE_OPTIONS = [
      { value: 'project', label: '项目事实' },
      { value: 'user', label: '用户偏好' },
      { value: 'feedback', label: '纠正' },
      { value: 'reference', label: '参考' },
    ];

    /**
     * 记忆视图（展示看板）：Claude 四层记忆的「注入层 + 笔记层 + dreaming」。
     *
     * 自包含：自己拉数据、自己写笔记、自己跑 dream 并采纳/丢弃。
     * 视觉沿用 DS2 体系（琥珀信号、DIN 标题、等宽数字）。
     */
    function MemoryView({ t }) {
      const [notes, setNotes] = useState(null);
      const [injected, setInjected] = useState(null);
      const [dreamJob, setDreamJob] = useState(null);
      const [dreamBusy, setDreamBusy] = useState(false);
      const [dreamMsg, setDreamMsg] = useState('');
      const [form, setForm] = useState({ type: 'project', title: '', text: '', source: '', importance: 5 });
      const [formMsg, setFormMsg] = useState('');

      const loadMemory = useCallback(() => {
        fetch(API.memory).then(r => r.json()).then(d => setNotes(Array.isArray(d.notes) ? d.notes : [])).catch(() => setNotes([]));
        fetch(API.memoryInjected).then(r => r.json()).then(d => setInjected(d)).catch(() => setInjected(null));
        fetch(API.dreamJobs).then(r => r.json()).then(d => {
          const jobs = Array.isArray(d.jobs) ? d.jobs : [];
          setDreamJob(jobs[0] || null);
        }).catch(() => {});
      }, []);

      useEffect(() => { loadMemory(); }, [loadMemory]);

      const runDream = useCallback(() => {
        setDreamBusy(true);
        setDreamMsg(t('memoryRunning'));
        fetch(API.dream, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}) })
          .then(r => r.json()).then(res => {
            setDreamBusy(false);
            setDreamMsg('');
            if (res.error) { setDreamMsg(res.error); return; }
            loadMemory();
          })
          .catch(() => { setDreamBusy(false); setDreamMsg(t('memoryFailed')); });
      }, [loadMemory, t]);

      const acceptOps = useCallback((jobId, opIds) => {
        fetch(API.dreamAccept, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId, opIds }) })
          .then(r => r.json()).then(() => loadMemory()).catch(() => {});
      }, [loadMemory]);

      const discardJob = useCallback((jobId) => {
        fetch(API.dreamDiscard, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId }) })
          .then(r => r.json()).then(() => loadMemory()).catch(() => {});
      }, [loadMemory]);

      const submitNote = useCallback(() => {
        const title = (form.title || '').trim();
        const text = (form.text || '').trim();
        const source = (form.source || '').trim();
        if (!title || !text || !source) { setFormMsg(t('memoryNoSource')); return; }
        setFormMsg('');
        fetch(API.memoryWrite, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: form.type, title, text, source, sourceKind: 'agent_inference', importance: Number(form.importance) || 5 }),
        })
          .then(r => r.json()).then(res => {
            if (res.error) { setFormMsg(res.error); return; }
            setForm({ type: 'project', title: '', text: '', source: '', importance: 5 });
            loadMemory();
          })
          .catch(() => setFormMsg(t('memoryFailed')));
      }, [form, loadMemory, t]);

      const active = (notes || []).filter(n => n.status === 'active');
      const superseded = (notes || []).filter(n => n.status !== 'active');
      const inj = injected || { text: '', total: 0, lines: 0, truncated: false };
      const stats = dreamJob && dreamJob.stats ? dreamJob.stats : null;
      const fmt = (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? vars[k] : ''));
      const appliedSet = new Set((dreamJob && dreamJob.applied) || []);
      const pendingOps = ((dreamJob && dreamJob.operations) || []).filter(op => !appliedSet.has(op.id));

      const noteRow = (n) => h('div', { className: 'btkb-mem-note' + (n.status !== 'active' ? ' is-muted' : ''), key: n.id }, [
        h('div', { className: 'btkb-mem-note-head' }, [
          h('span', { className: 'btkb-mem-type' }, NOTE_TYPE_LABEL[n.type] || n.type),
          h('span', { className: 'btkb-mem-status' + (n.status === 'active' ? ' is-active' : '') }, NOTE_STATUS_LABEL[n.status] || n.status),
          h('span', { className: 'btkb-mem-imp' }, '★' + (n.importance || 5)),
        ]),
        h('div', { className: 'btkb-mem-note-title' }, n.title),
        h('div', { className: 'btkb-mem-note-text' }, n.text),
        h('div', { className: 'btkb-mem-note-meta' }, [
          h('span', null, (n.source || '') .slice(0, 60)),
          h('span', { className: 'btkb-mem-time' }, (n.modified || '').slice(0, 10)),
        ]),
      ]);

      return h('div', { className: 'btkb-memory' }, [
        // 统计条
        h('div', { className: 'btkb-mem-stats' }, [
          h('span', null, t('memory') + ' · ' + fmt(t('memoryStats'), { a: active.length, s: superseded.length, i: inj.lines, n: inj.total })),
          h('span', { className: 'btkb-mem-muted' }, inj.truncated ? t('memoryInjectTruncated') : ''),
        ]),
        h('div', { className: 'btkb-mem-body' }, [
          // 左：笔记 + 写表单
          h('div', { className: 'btkb-mem-left' }, [
            h('div', { className: 'btkb-mem-sec-title' }, t('memoryNotes') + ' (' + (notes || []).length + ')'),
            h('div', { className: 'btkb-mem-list' }, (notes || []).length
              ? (notes || []).slice(0, 60).map(noteRow)
              : h('div', { className: 'btkb-mem-empty' }, t('memoryEmpty'))),
            h('div', { className: 'btkb-mem-form' }, [
              h('div', { className: 'btkb-mem-sec-title' }, t('memorySave')),
              h('div', { className: 'btkb-mem-form-row' }, [
                h('select', {
                  className: 'btkb-mem-select', value: form.type,
                  onChange: (e) => setForm({ ...form, type: e.target.value }),
                }, NOTE_TYPE_OPTIONS.map(o => h('option', { value: o.value, key: o.value }, o.label))),
                h('select', {
                  className: 'btkb-mem-select', value: String(form.importance),
                  onChange: (e) => setForm({ ...form, importance: Number(e.target.value) }),
                }, [3, 5, 7, 8, 9, 10].map(v => h('option', { value: String(v), key: v }, t('memoryImportance') + ' ' + v))),
              ]),
              h('input', { className: 'btkb-mem-input', placeholder: t('memoryTitle'), value: form.title, onChange: (e) => setForm({ ...form, title: e.target.value }) }),
              h('textarea', { className: 'btkb-mem-textarea', placeholder: t('memoryText'), value: form.text, onChange: (e) => setForm({ ...form, text: e.target.value }) }),
              h('input', { className: 'btkb-mem-input', placeholder: t('memorySource'), value: form.source, onChange: (e) => setForm({ ...form, source: e.target.value }) }),
              h('div', { className: 'btkb-mem-form-actions' }, [
                formMsg ? h('span', { className: 'btkb-mark-error' }, formMsg) : null,
                h('button', { type: 'button', className: 'btkb-comment-btn is-primary', onClick: submitNote }, t('memorySave')),
              ]),
            ]),
          ]),
          // 右：注入层 + dream
          h('div', { className: 'btkb-mem-right' }, [
            h('div', { className: 'btkb-mem-sec' }, [
              h('div', { className: 'btkb-mem-sec-title' }, t('memoryInjected') + ' (' + inj.lines + '/' + inj.total + ')'),
              h('pre', { className: 'btkb-mem-injected' }, inj.text || t('memoryEmpty')),
            ]),
            h('div', { className: 'btkb-mem-sec' }, [
              h('div', { className: 'btkb-mem-sec-title' }, [
                h('span', null, t('memoryRun')),
                h('button', { type: 'button', className: 'btkb-toggle' + (dreamBusy ? ' is-on' : ''), onClick: runDream, disabled: dreamBusy }, dreamBusy ? t('memoryRunning') : t('memoryRun')),
              ]),
              stats ? h('div', { className: 'btkb-mem-dreamstats' }, fmt(t('memoryDreamStats'), { m: stats.merged, r: stats.replaced, c: stats.corrected, g: stats.insights, t: stats.transcripts })) : null,
              dreamMsg ? h('div', { className: 'btkb-mark-error' }, dreamMsg) : null,
              dreamJob && dreamJob.operations && dreamJob.operations.length
                ? (pendingOps.length
                  ? [
                    h('div', { className: 'btkb-mem-ops' }, pendingOps.map(op => h('div', { className: 'btkb-mem-op', key: op.id }, [
                      h('div', { className: 'btkb-mem-op-head' }, [
                        h('span', { className: 'btkb-mem-op-type' }, op.type),
                        h('span', { className: 'btkb-mem-op-conf' }, (op.confidence !== undefined ? '· ' + op.confidence : '')),
                      ]),
                      h('div', { className: 'btkb-mem-op-reason' }, op.reason),
                      op.evidence && op.evidence.length ? h('div', { className: 'btkb-mem-op-ev' }, t('memoryEvidence') + ': ' + op.evidence[0].sessionId + ':' + op.evidence[0].line) : null,
                      h('div', { className: 'btkb-mem-op-actions' }, [
                        (op.type === 'merge' || op.type === 'replace' || op.type === 'correct')
                          ? h('button', { type: 'button', className: 'btkb-comment-btn is-primary', onClick: () => acceptOps(dreamJob.id, [op.id]) }, t('memoryAccept'))
                          : null,
                      ]),
                    ]))),
                    h('div', { className: 'btkb-mem-ops-actions' }, [
                      h('button', { type: 'button', className: 'btkb-comment-btn is-primary', onClick: () => acceptOps(dreamJob.id, null) }, t('memoryAcceptAll')),
                      h('button', { type: 'button', className: 'btkb-comment-btn', onClick: () => discardJob(dreamJob.id) }, t('memoryDiscard')),
                    ]),
                  ]
                  : h('div', { className: 'btkb-mem-empty' }, t('memoryDreamEmpty')))
                : h('div', { className: 'btkb-mem-empty' }, t('memoryDreamEmpty')),
            ]),
          ]),
        ]),
      ]);
    }

    function PostureView({ data, filters, setFilters, selectedId, onSelect, t }) {
      const totals = data.totals || {};
      const quadrants = data.quadrants || {};
      const families = data.families || {};
      const zones = data.zones || {};
      const domains = data.domains || [];
      const probe = data.probe || {};
      const f = filters;

      const set = (patch) => setFilters({ ...f, ...patch });

      const scoped = (data.defects || []).filter(x =>
        (!f.quadrant || x.probe.quadrant === f.quadrant) &&
        (!f.family || x.family === f.family) &&
        (!f.zone || x.zone === f.zone) &&
        (!f.domain || x.domain === f.domain));

      const scopeEntries = probe.scopeEntries || 0;
      const outEntries = probe.outOfScopeEntries || 0;
      const totalEntries = scopeEntries + outEntries;
      const scopePct = totalEntries > 0 ? Math.round((scopeEntries / totalEntries) * 100) : 0;
      const suppressedTotal = Object.values(data.suppressed || {}).reduce((a, b) => a + (b || 0), 0)
      const snap = data.snapshot || null;

      const quadItems = [
        { id: 'probe-blind', label: t('quadBlind') },
        { id: 'probe-missed', label: t('quadMissed') },
        { id: 'probe-known', label: t('quadKnown') },
        { id: 'no-baseline', label: t('quadNoBase') },
      ];
      const zoneLabels = { active: t('zoneActive'), archive: t('zoneArchive'), generated: t('zoneGenerated'), vendor: t('zoneVendor'), scratch: t('zoneScratch') };

      return h('div', { className: 'btkb-posture' }, [
        // L0 · 状态总览
        h(PostureCard, { key: 'kpi', title: t('posture'), extra: data.scannedAt ? data.scannedAt.slice(0, 19).replace('T', ' ') : '' }, [
          h('div', { className: 'btkb-kpis' }, [
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value' }, String(totals.entries || 0)),
              h('div', { className: 'btkb-kpi-label' }, t('coverage') + ' · ' + t('inScope') + ' ' + scopeEntries + ' / ' + (totals.entries || 0)),
            ]),
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value is-signal' }, String(quadrants['probe-blind'] || 0)),
              h('div', { className: 'btkb-kpi-label' }, t('quadBlind')),
            ]),
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value' }, String(quadrants['probe-missed'] || 0)),
              h('div', { className: 'btkb-kpi-label' }, t('quadMissed')),
            ]),
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value' }, String(totals.defects || 0)),
              h('div', { className: 'btkb-kpi-label' }, t('defects')),
            ]),
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value' }, String(totals.beyondPreview || 0)),
              h('div', { className: 'btkb-kpi-label' }, t('deepOnly')),
            ]),
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value' }, String(suppressedTotal)),
              h('div', { className: 'btkb-kpi-label' }, t('suppressed')),
            ]),
            h('div', { className: 'btkb-kpi' }, [
              h('div', { className: 'btkb-kpi-value' }, String(totals.skippedLarge || 0)),
              h('div', { className: 'btkb-kpi-label' }, t('skippedLarge')),
            ]),
          ]),
          h('div', { className: 'btkb-coverage', style: { marginTop: '10px' } }, [
            h('span', null, t('outScope') + ' ' + outEntries),
            h('div', { className: 'btkb-coverage-line' }, [h('span', { style: { width: scopePct + '%' } })]),
            h('span', null, scopePct + '%'),
          ]),
          snap ? h('div', { className: 'btkb-snapshot' + (snap.concurrent ? ' is-dirty' : '') }, [
            h('span', { className: 'btkb-snapshot-tag' }, t('snapshot')),
            h('span', null, snap.concurrent
              ? t('snapshotDirty') + '（' + t('snapshotDrift', { a: snap.drift?.added ?? 0, d: snap.drift?.removed ?? 0, m: snap.drift?.modified ?? 0 }) + '）'
              : t('snapshotClean')),
            h('span', { className: 'btkb-snapshot-time' }, (snap.startedAt || '').slice(11, 19) + '→' + (snap.finishedAt || '').slice(11, 19)),
          ]) : null,
        ].filter(Boolean)),

        // L1 · 象限（与探针的关系）
        h(PostureCard, { key: 'quad', title: t('quadLabel'), extra: probe.name || '' }, [
          h('div', { className: 'btkb-chips' }, quadItems.map(qi => h(FilterChip, {
            key: qi.id,
            on: f.quadrant === qi.id,
            cls: QUAD_CLASS[qi.id],
            label: qi.label,
            count: quadrants[qi.id] || 0,
            onClick: () => set({ quadrant: f.quadrant === qi.id ? '' : qi.id }),
          }))),
          h('div', { className: 'btkb-bar', style: { marginTop: '10px' } }, [
            h('span', { className: 'seg-blind', style: { width: pctOf(quadrants['probe-blind'], quadrants) } }),
            h('span', { className: 'seg-missed', style: { width: pctOf(quadrants['probe-missed'], quadrants) } }),
            h('span', { className: 'seg-known', style: { width: pctOf(quadrants['probe-known'], quadrants) } }),
          ]),
        ]),

        // L1 · 缺陷族 + 区域
        h(PostureCard, { key: 'fam', title: t('familyLabel') + ' · ' + t('zoneLabel') }, [
          h('div', { className: 'btkb-chips' }, Object.keys(families).map(k => h(FilterChip, {
            key: 'f-' + k,
            on: f.family === k,
            label: k,
            count: families[k],
            onClick: () => set({ family: f.family === k ? '' : k }),
          }))),
          h('div', { className: 'btkb-chips', style: { marginTop: '8px' } }, Object.keys(zones).map(k => h(FilterChip, {
            key: 'z-' + k,
            on: f.zone === k,
            label: zoneLabels[k] || k,
            count: zones[k],
            onClick: () => set({ zone: f.zone === k ? '' : k }),
          }))),
        ]),

        // L2 · 按域
        h(PostureCard, { key: 'dom', title: t('domainLabel'), extra: t('postureHint') }, [
          h('div', { style: { display: 'flex', flexDirection: 'column' } }, domains.slice(0, 40).map(d => h('button', {
            key: d.domain,
            type: 'button',
            className: 'btkb-domrow' + (f.domain === d.domain ? ' is-on' : ''),
            onClick: () => set({ domain: f.domain === d.domain ? '' : d.domain }),
          }, [
            h('span', { className: 'btkb-domrow-name' }, d.domain),
            h('span', { className: 'btkb-domrow-num' }, String(d.entries) + ' 条'),
            h('span', { className: 'btkb-domrow-num' }, String(d.defects) + ' 缺陷'),
            h('span', { className: 'btkb-domrow-num' }, t('quadBlind') + ' ' + d.blind),
            h('span', { className: 'btkb-domrow-num' }, t('quadMissed') + ' ' + d.missed),
          ]))),
        ]),

        // L3 · 缺陷清单（带证据与建议）
        h(PostureCard, {
          key: 'list',
          title: t('defects') + ' · ' + scoped.length,
          extra: (f.quadrant || f.family || f.zone || f.domain) ? t('allFilters') + ' / ' + scoped.length : '',
        }, [
          scoped.length === 0
            ? h('div', { className: 'btkb-defrow-why' }, t('noResults'))
            : scoped.slice(0, 200).map(d => h('div', {
              key: d.id + ':' + d.family,
              className: 'btkb-defrow' + (selectedId === d.id ? ' is-selected' : ''),
              onClick: () => onSelect(d.id),
            }, [
              h('div', { className: 'btkb-defrow-head' }, [
                h('span', { className: 'btkb-defrow-path' }, d.id + (d.line ? ':' + d.line : '')),
                h('span', { className: 'btkb-sev is-' + d.severity }, d.severity),
                h('span', { className: 'btkb-quad is-' + d.probe.quadrant }, quadLabelOf(d.probe.quadrant, t)),
                h('span', { className: 'btkb-zone' }, zoneLabels[d.zone] || d.zone),
                h('span', { className: 'btkb-defectchip is-' + d.family }, d.label || d.family),
                d.beyondPreview ? h('span', { className: 'btkb-zone' }, t('deepOnly')) : null,
              ]),
              d.snippet ? h('div', { className: 'btkb-defrow-snippet' }, d.snippet) : null,
              h('div', { className: 'btkb-defrow-why' }, [
                h('b', null, t('whyLabel') + ': '), d.why,
                h('div', null, [h('b', null, t('actionLabel') + ': '), d.action]),
                d.hint ? h('div', null, d.hint) : null,
                (d.candidates && d.candidates.length && !d.hint) ? h('div', null, t('candidateLabel') + ': ' + d.candidates.join('、')) : null,
              ]),
            ])),
        ]),
      ]);
    }

    function pctOf(n, quadrants) {
      const total = Object.values(quadrants || {}).reduce((a, b) => a + (b || 0), 0)
      if (!total) return '0%'
      return Math.round(((n || 0) / total) * 100) + '%'
    }

    function quadLabelOf(id, t) {
      if (id === 'probe-blind') return t('quadBlind');
      if (id === 'probe-missed') return t('quadMissed');
      if (id === 'probe-known') return t('quadKnown');
      return t('quadNoBase');
    }

    // ------------------------------------------------------------------
    // 详情面板宽度：拖拽把手（持久化到 localStorage）
    // ------------------------------------------------------------------
    const DETAIL_W_KEY = 'btkb.detailWidth';
    const DETAIL_W_DEFAULT = 340;
    const DETAIL_W_MIN = 220;
    const DETAIL_W_MAX_RATIO = 0.78;
    const DETAIL_W_MAX_FALLBACK = 1200;

    function maxDetailWidth() {
      const vw = window.innerWidth || 0;
      if (vw > 0) return Math.max(DETAIL_W_MIN, Math.floor(vw * DETAIL_W_MAX_RATIO));
      return DETAIL_W_MAX_FALLBACK;
    }

    /**
     * 宽度读回：两个来源取更合理的一个 ——
     * ① localStorage（同一 origin 内最快）
     * ② Host 的 /prefs（存在插件目录的文件里 ⇒ DSH 换端口/重启后仍在）
     * 只接受纯数字，且上下界都校验（窗口变小后旧值可能已超上限）。
     */
    function readStoredWidth() {
      let n = NaN;
      try {
        const v = window.localStorage ? window.localStorage.getItem(DETAIL_W_KEY) : null;
        n = v ? parseInt(v, 10) : NaN;
      } catch { /* storage 不可用 */ }
      return Number.isFinite(n) && n >= DETAIL_W_MIN ? Math.min(maxDetailWidth(), n) : DETAIL_W_DEFAULT;
    }

    /** 宽度写回：Host 为主（跨 origin 可靠），localStorage 为辅（同 origin 即时生效）。 */
    function persistDetailWidth(w) {
      const v = Math.round(w);
      try { if (window.localStorage) window.localStorage.setItem(DETAIL_W_KEY, String(v)); } catch { /* 存不了就靠 Host */ }
      try {
        fetch(API.prefs, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ detailWidth: v }),
        }).catch(() => {});
      } catch { /* fetch 不可用 ⇒ 只靠 localStorage */ }
    }

    /** 启动时从 Host 拉一次（跨 origin 的持久值）。 */
    function fetchHostDetailWidth(onValue) {
      try {
        fetch(API.prefs)
          .then(r => r.json())
          .then(res => {
            const w = res && res.prefs && Number(res.prefs.detailWidth);
            if (Number.isFinite(w) && w >= DETAIL_W_MIN) onValue(Math.min(maxDetailWidth(), Math.round(w)));
          })
          .catch(() => {});
      } catch { /* 忽略 */ }
    }

    function DetailResizer({ width, onResize, onReset, onDraggingChange, t }) {
      const [dragging, setDragging] = useState(false);
      const dragRef = useRef(null);
      const cleanupRef = useRef(null);

      const setDrag = useCallback((v) => {
        setDragging(v);
        if (onDraggingChange) onDraggingChange(v);
      }, [onDraggingChange]);

      const onPointerDown = useCallback((e) => {
        // 只忽略明确的非左键；某些环境/合成事件没有 button 字段，不该因此整个功能失效
        if (e.button !== undefined && e.button !== 0) return;
        e.preventDefault();
        // 用传入的当前宽度作基准（不量 DOM：布局未就绪时 getBoundingClientRect 会是 0）
        dragRef.current = { startX: e.clientX, startW: width };
        setDrag(true);
        const move = (ev) => {
          if (!dragRef.current) return;
          const startX = dragRef.current.startX;
          const x = ev.clientX;
          // 起点或位移缺失 ⇒ 位移按 0 处理（否则会算出巨大负数，把宽度直接拽到下界）
          const d = (Number.isFinite(startX) && Number.isFinite(x)) ? (startX - x) : 0;
          // innerWidth 可能为 0（未布局/隐藏容器）⇒ 退回一个足够大的上限，而不是算出 NaN
          const vw = window.innerWidth || 0;
          const max = vw > 0
            ? Math.max(DETAIL_W_MIN, Math.floor(vw * DETAIL_W_MAX_RATIO))
            : DETAIL_W_MAX_FALLBACK;
          const next = Math.min(max, Math.max(DETAIL_W_MIN, dragRef.current.startW + d));
          onResize(Number.isFinite(next) ? next : DETAIL_W_DEFAULT);
        };
        const up = () => {
          dragRef.current = null;
          setDrag(false);
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        // 组件卸载时兜底清理：拖拽中关掉面板会泄漏监听器并对已卸载组件 setState
        cleanupRef.current = up;
      }, [width, onResize]);

      useEffect(() => () => {
        if (cleanupRef.current) { cleanupRef.current(); cleanupRef.current = null; }
      }, []);

      const onKeyDown = useCallback((e) => {
        const step = e.shiftKey ? 48 : 16;
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        // 传绝对值而不是 updater：updater 会被持久化逻辑误当成数值写入 localStorage
        const delta = e.key === 'ArrowLeft' ? step : -step;
        const next = Math.min(maxDetailWidth(), Math.max(DETAIL_W_MIN, width + delta));
        onResize(Number.isFinite(next) ? next : DETAIL_W_DEFAULT);
      }, [width, onResize]);

      return h('div', {
        className: 'btkb-resizer' + (dragging ? ' is-dragging' : ''),
        role: 'separator',
        'aria-orientation': 'vertical',
        'aria-label': t('resize'),
        title: t('resize') + ' · ' + t('resizeReset'),
        tabIndex: 0,
        onPointerDown,
        onKeyDown,
        onDoubleClick: onReset,
      });
    }

    // ------------------------------------------------------------------
    // 选区读取：跨 shadow root / 跨 document 兜底
    // ------------------------------------------------------------------
    /**
     * 取「当前有效的选区对象」—— 取文与守卫必须用**同一个** Selection，
     * 否则两者可能分叉（一个按「文本长度>1」挑、另一个按「rangeCount>0」挑），
     * 导致「守卫校验的是 A、引文取自 B」。
     */
    function readSelectionRaw(event) {
      const candidates = [];
      const push = (sel) => { if (sel && candidates.indexOf(sel) === -1) candidates.push(sel); };
      const node = event && event.target;
      if (node && typeof node.getRootNode === 'function') {
        const root = node.getRootNode();
        if (root && typeof root.getSelection === 'function') push(root.getSelection());
        if (root && root.ownerDocument) push(root.ownerDocument.getSelection());
      }
      if (typeof document !== 'undefined') push(document.getSelection());
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') push(window.getSelection());
      for (const sel of candidates) {
        if (sel && sel.rangeCount > 0 && String(sel.toString() || '').trim().length > 1) return sel;
      }
      for (const sel of candidates) {
        if (sel && sel.rangeCount > 0) return sel;
      }
      return candidates[0] || null;
    }

    /** 取选区文本（与守卫用同一个 Selection）。 */
    function readSelectionQuote(event) {
      const sel = readSelectionRaw(event);
      if (!sel) return '';
      const text = String(sel.toString() || '').trim();
      return text.length > 1 ? text : '';
    }

    /** 选区是否落在正文（.btkb-detail-text）里？UI 区域（高亮条/评论框）的选区不算。 */
    function selectionInsideContent(event) {
      const sel = readSelectionRaw(event);
      if (!sel || sel.rangeCount === 0) return true; // 没有选区就交给上层判断
      const range = sel.getRangeAt(0);
      const startEl = range.startContainer && range.startContainer.nodeType === 3
        ? range.startContainer.parentElement : range.startContainer;
      const endEl = range.endContainer && range.endContainer.nodeType === 3
        ? range.endContainer.parentElement : range.endContainer;
      const contentOf = (el) => (el && typeof el.closest === 'function' ? el.closest('.btkb-detail-text') : null);
      const c1 = contentOf(startEl);
      const c2 = contentOf(endEl);
      // 起止必须都在同一个正文节点内；起点不在正文（含取不到）⇒ 视为 UI 区域或外部选区，拒绝
      if (!c1) return false;
      return c1 === c2;
    }

    function BeachTerminal({ t }) {
      const [source, setSource] = useState(null);
      const [sourceInput, setSourceInput] = useState('');
      const [domains, setDomains] = useState(null);
      const [loadError, setLoadError] = useState(false);
      const [activeDomainId, setActiveDomainId] = useState(null);
      const [childrenByPath, setChildrenByPath] = useState({});
      const [expanded, setExpanded] = useState({});
      const [selectedEntryId, setSelectedEntryId] = useState(null);
      const [entryDetail, setEntryDetail] = useState(null);
      const [entryLoading, setEntryLoading] = useState(false);
      const [annotations, setAnnotations] = useState([]);
      const [query, setQuery] = useState('');
      const [searchResults, setSearchResults] = useState(null);
      const [changedOnly, setChangedOnly] = useState(false);
      const [changedEntries, setChangedEntries] = useState(null);
      const [busy, setBusy] = useState(false);
      const [selectionQuote, setSelectionQuote] = useState('');
      const [commentOpen, setCommentOpen] = useState(false);
      const [commentDraft, setCommentDraft] = useState('');
      const [manualMode, setManualMode] = useState(false);
      const [manualQuote, setManualQuote] = useState('');
      const [markError, setMarkError] = useState('');
      const [detailWidth, setDetailWidth] = useState(readStoredWidth);
      const [resizing, setResizing] = useState(false);
      // ⚠ hooks 必须无条件调用：放在任何提前 return 之前（React hooks 顺序敏感）
      const applyDetailWidth = useCallback((w) => {
        const v = Number.isFinite(w) ? Math.round(w) : DETAIL_W_DEFAULT;
        setDetailWidth(v);
        persistDetailWidth(v);
      }, []);
      const [posture, setPosture] = useState(null);
      const [postureBusy, setPostureBusy] = useState(false);
      const [postureMode, setPostureMode] = useState(false);
      const [graphMode, setGraphMode] = useState(false);
      const [llmMode, setLlmMode] = useState(false);
      const [llm, setLlm] = useState(null);
      const [llmBusy, setLlmBusy] = useState(false);
      const [llmMsg, setLlmMsg] = useState('');
      const [obsMode, setObsMode] = useState(false);
      const [obs, setObs] = useState(null);
      const [obsBusy, setObsBusy] = useState(false);
      const [memoryMode, setMemoryMode] = useState(false);
      const [graph, setGraph] = useState(null);
      const [graphBusy, setGraphBusy] = useState(false);
      const [graphMsg, setGraphMsg] = useState('');
      const [postureMsg, setPostureMsg] = useState('');
      const [pFilters, setPFilters] = useState({ quadrant: '', family: '', zone: '', domain: '' });
      const loadedRef = useRef(new Set());

      const loadLibrary = useCallback(() => {
        setBusy(true);
        Promise.all([
          fetch(API.source).then(r => r.json()),
          fetch(API.kb).then(r => r.json()),
        ]).then(([src, kb]) => {
          setSource(src);
          const ds = Array.isArray(kb.domains) ? kb.domains : [];
          setDomains(ds);
          setChildrenByPath({});
          setExpanded({});
          setSearchResults(null);
          setChangedOnly(false);
          setChangedEntries(null);
          setPostureMode(false);
          setPostureMsg('');
          setGraphMode(false);
          setMemoryMode(false);
          setSelectedEntryId(null);
          setEntryDetail(null);
          setAnnotations([]);
          loadedRef.current = new Set();
          setActiveDomainId(ds[0] ? ds[0].id : null);
          setLoadError(false);
          setBusy(false);
        }).catch(() => { setLoadError(true); setBusy(false); });
      }, []);

      useEffect(() => { loadLibrary(); }, [loadLibrary]);
      // 面板宽度：从 Host 的 /prefs 取（跨 origin/重启可靠），比 localStorage 更权威
      useEffect(() => { fetchHostDetailWidth((w) => setDetailWidth(w)); }, []);

      const loadChildren = useCallback((path) => {
        if (loadedRef.current.has(path)) return;
        loadedRef.current.add(path);
        fetch(API.children + '?path=' + encodeURIComponent(path))
          .then(r => r.json())
          .then(data => setChildrenByPath(prev => ({ ...prev, [path]: data })))
          .catch(() => { loadedRef.current.delete(path); });
      }, []);

      useEffect(() => {
        if (activeDomainId) loadChildren(activeDomainId);
      }, [activeDomainId, loadChildren]);

      const toggleFolder = useCallback((path) => {
        setExpanded(prev => ({ ...prev, [path]: !prev[path] }));
        loadChildren(path);
      }, [loadChildren]);

      const loadAnnotations = useCallback((entryId) => {
        fetch(API.annotations + '?entry=' + encodeURIComponent(entryId))
          .then(r => r.json())
          .then(data => setAnnotations(Array.isArray(data.annotations) ? data.annotations : []))
          .catch(() => setAnnotations([]));
      }, []);

      const resetMarkState = useCallback(() => {
        setSelectionQuote('');
        setManualMode(false);
        setManualQuote('');
        setCommentOpen(false);
        setCommentDraft('');
        setMarkError('');
      }, []);

      const selectFile = useCallback((id) => {
        setSelectedEntryId(id);
        setEntryLoading(true);
        resetMarkState();
        fetch(API.entry + '?id=' + encodeURIComponent(id))
          .then(r => r.json())
          .then(e => { setEntryDetail(e); setEntryLoading(false); })
          .catch(() => { setEntryLoading(false); });
        loadAnnotations(id);
      }, [loadAnnotations, resetMarkState]);

      const closeDetail = useCallback(() => {
        setSelectedEntryId(null); setEntryDetail(null); setAnnotations([]);
        resetMarkState();
      }, [resetMarkState]);

      const applySource = useCallback((root) => {
        const r = (root || '').trim();
        if (!r || busy) return;
        setBusy(true);
        fetch(API.source, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ root: r }) })
          .then(res => res.json()).then(res => {
            if (res.error) { window.alert(res.error); setBusy(false); return; }
            setSourceInput('');
            loadLibrary();
          }).catch(() => setBusy(false));
      }, [busy, loadLibrary]);

      const changeSource = useCallback(() => {
        if (pickDirectoryFn) {
          pickDirectoryFn().then(root => { if (root) applySource(root); });
        } else {
          applySource(sourceInput);
        }
      }, [applySource, sourceInput]);

      const reload = useCallback(() => { loadLibrary(); }, [loadLibrary]);

      // 搜索（域内，防抖 250ms）
      useEffect(() => {
        const q = query.trim();
        if (!q) { setSearchResults(null); return; }
        const timer = setTimeout(() => {
          fetch(API.search + '?q=' + encodeURIComponent(q) + '&domain=' + encodeURIComponent(activeDomainId || ''))
            .then(r => r.json())
            .then(data => setSearchResults(Array.isArray(data.entries) ? data.entries : []))
            .catch(() => setSearchResults([]));
        }, 250);
        return () => clearTimeout(timer);
      }, [query, activeDomainId]);

      // 只看改动
      const toggleChanged = useCallback(() => {
        if (changedOnly) { setChangedOnly(false); return; }
        setChangedOnly(true);
        if (changedEntries === null) {
          fetch(API.changed).then(r => r.json()).then(data => setChangedEntries(Array.isArray(data.entries) ? data.entries : [])).catch(() => setChangedEntries([]));
        }
      }, [changedOnly, changedEntries]);

      // 态势（全库深扫 + 与探针对照）
      const togglePosture = useCallback(() => {
        if (postureMode) { setPostureMode(false); return; }
        setPostureMode(true);
        setChangedOnly(false);
        setQuery('');
        setSearchResults(null);
        if (posture) return;
        setPostureBusy(true);
        setPostureMsg(t('postureScan'));
        fetch(API.posture)
          .then(r => r.json())
          .then(data => {
            setPosture(data);
            setPostureBusy(false);
            setPostureMsg('');
          })
          .catch(() => { setPostureBusy(false); setPostureMsg(t('postureFailed')); });
      }, [postureMode, posture, t]);

      // 知识图谱（与服务端同一套解析口径；布局在服务端算，客户端只渲染）
      const toggleGraph = useCallback(() => {
        if (graphMode) { setGraphMode(false); return; }
        setGraphMode(true);
        setPostureMode(false);
        setChangedOnly(false);
        setQuery('');
        setSearchResults(null);
        if (graph) return;
        setGraphBusy(true);
        setGraphMsg(t('graphLoading'));
        fetch(API.graph)
          .then(r => r.json())
          .then(data => { setGraph(data); setGraphBusy(false); setGraphMsg('') })
          .catch(() => { setGraphBusy(false); setGraphMsg(t('graphFailed')) });
      }, [graphMode, graph, t]);

      // 记忆（Claude 四层记忆 + dreaming 看板）
      const toggleMemory = useCallback(() => {
        if (memoryMode) { setMemoryMode(false); return; }
        setMemoryMode(true);
        setPostureMode(false);
        setGraphMode(false);
        setChangedOnly(false);
        setQuery('');
        setSearchResults(null);
      }, [memoryMode]);

      // LLM Wiki 关联视图
      const toggleLlm = useCallback(() => {
        if (llmMode) { setLlmMode(false); return; }
        setLlmMode(true);
        setGraphMode(false);
        setObsMode(false);
        setChangedOnly(false);
        setQuery('');
        setSearchResults(null);
        if (llm) return;
        setLlmBusy(true);
        setLlmMsg(t('llmwikiLoading'));
        fetch(API.llmwiki)
          .then(r => r.json())
          .then(d => { setLlm(d); setLlmBusy(false); setLlmMsg('') })
          .catch(() => { setLlmBusy(false); setLlmMsg(''); setLlm({ stats: {}, pages: [], error: t('llmwikiFailed') }) });
      }, [llmMode, llm, t]);

      // Obsidian 社区插件
      // 注意：直接拼相对路径，不用 new URL(..., location.origin) ——
      // 后者在 origin 为 "null" 的环境（about:blank）会抛 Invalid base URL。
      const obsAction = useCallback((action, arg) => {
        setObsBusy(true);
        try {
          const qs = new URLSearchParams({ action })
          if (action === 'search' && arg) qs.set('q', arg)
          if ((action === 'install' || action === 'uninstall') && arg) qs.set('id', arg)
          fetch(API.obsidian + '?' + qs.toString())
            .then(r => r.json())
            .then(d => {
              if (d && d.error) { setObs({ ...(obs || {}), error: d.error }); setObsBusy(false); return; }
              setObs(d); setObsBusy(false);
            })
            .catch(() => { setObsBusy(false); setObs({ ...(obs || {}), error: t('llmwikiFailed') }) });
        } catch (e) {
          setObsBusy(false);
          setObs({ ...(obs || {}), error: String((e && e.message) || e) });
        }
      }, [obs, t]);

      const toggleObs = useCallback(() => {
        if (obsMode) { setObsMode(false); return; }
        setObsMode(true);
        setLlmMode(false);
        setGraphMode(false);
        setChangedOnly(false);
        setQuery('');
        setSearchResults(null);
        if (obs) return;
        obsAction('search', '');
      }, [obsMode, obs, obsAction]);

      // 文本选中捕获
      // 宿主（DSH）默认对多数区域 user-select:none，且面板可能渲染在 shadow root 里 ⇒
      // ① 显式允许正文可选（CSS）；② 从事件所在文档/根节点取选区，而不是只认 window；
      // ③ 取不到时给「手动标注」兜底，不让功能整体不可用。
      const onCaptureSelection = useCallback((event) => {
        const picked = readSelectionQuote(event);
        if (picked) {
          // 防御：只接受来自正文（.btkb-detail-text）的选区。
          // 高亮条/评论框等 UI 区域即使被选中（宿主不支持 user-select:none 时会），
          // 也不该拿按钮文案当引文覆盖用户真正选中的内容。
          if (!selectionInsideContent(event)) return;
          setSelectionQuote(picked);
          setCommentOpen(false);
          setMarkError('');
          // 手动模式开着时又选了正文 ⇒ 回到选区模式，否则用户刚选的引文会被静默丢弃
          if (manualMode) { setManualMode(false); setManualQuote(''); }
        }
      }, [manualMode]);

      const onOpenComment = useCallback(() => { setCommentOpen(true); setMarkError(''); }, []);
      const onCancelComment = useCallback(() => { resetMarkState(); }, [resetMarkState]);

      // 手动标注：正文选不中时的兜底路径（引文与评论都手写）
      const onOpenManual = useCallback(() => {
        setManualMode(true);
        setCommentOpen(true);
        setMarkError('');
        setSelectionQuote('');
      }, []);

      const onSaveComment = useCallback(() => {
        if (!selectedEntryId) { setMarkError(t('markSaveFailed')); return; }
        const quote = (manualMode ? manualQuote : selectionQuote || '').trim();
        const comment = commentDraft.trim();
        if (!quote) { setMarkError(t('markSaveFailed')); return; }
        fetch(API.annotations, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: selectedEntryId, quote, comment }),
        })
          .then(r => r.json().then(b => ({ ok: r.ok, body: b })))
          .then(res => {
            if (!res.ok) { setMarkError((res.body && res.body.error) || t('markSaveFailed')); return; }
            setSelectionQuote('');
            setManualMode(false);
            setManualQuote('');
            setCommentOpen(false);
            setCommentDraft('');
            setMarkError('');
            loadAnnotations(selectedEntryId);
          })
          .catch(() => { setMarkError(t('markSaveFailed')); });
      }, [selectedEntryId, selectionQuote, manualMode, manualQuote, commentDraft, loadAnnotations, t]);

      // 取消/切换条目/关闭详情 ⇒ 必须清掉手动模式，否则下次选区评论会把引文与评论写反

      const onDeleteAnnotation = useCallback((annId) => {
        fetch(API.annotations + '?id=' + encodeURIComponent(annId), { method: 'DELETE' })
          .then(() => { if (selectedEntryId) loadAnnotations(selectedEntryId); })
          .catch(() => {});
      }, [selectedEntryId, loadAnnotations]);

      if (domains === null) {
        return h('div', { className: 'btkb' }, [
          h('style', null, CSS),
          h('div', { className: 'btkb-empty btkb-empty-full' }, [h('div', { className: 'btkb-empty-title' }, t('loading'))]),
        ]);
      }
      if (loadError || domains.length === 0) {
        return h('div', { className: 'btkb' }, [
          h('style', null, CSS),
          h('div', { className: 'btkb-empty btkb-empty-full' }, [
            h('div', { className: 'btkb-empty-title' }, loadError ? t('errorLoad') : t('emptyTitle')),
            h('div', { className: 'btkb-empty-hint' }, t('emptyHint')),
          ]),
          h('div', { className: 'btkb-body' }, [
            h('div', { className: 'btkb-nav' }, [
              h(SourceBar, { source, sourceInput, setSourceInput, onChangeSource: changeSource, onApplyInput: () => applySource(sourceInput), onReload: reload, busy, t }),
            ]),
          ]),
        ]);
      }

      const activeDomain = domains.find(d => d.id === activeDomainId) || domains[0];
      const treeState = { childrenByPath, expanded, toggleFolder, selectFile, selectedEntryId };

      let centerContent;
      if (memoryMode) {
        centerContent = h(MemoryView, { t });
      } else if (llmMode) {
        centerContent = llmBusy
          ? h('div', { className: 'btkb-treeloading' }, llmMsg || t('llmwikiLoading'))
          : llm
            ? h(LlmWikiView, { data: llm, onSelect: selectFile, t })
            : h('div', { className: 'btkb-treeloading' }, t('llmwikiFailed'));
      } else if (obsMode) {
        centerContent = h(ObsidianPluginsView, { data: obs || {}, onAction: obsAction, busy: obsBusy, t });
      } else if (graphMode) {
        centerContent = graphBusy
          ? h('div', { className: 'btkb-treeloading' }, graphMsg || t('graphLoading'))
          : graph
            ? h(GraphView, { data: graph, onSelect: selectFile, t })
            : h('div', { className: 'btkb-treeloading' }, t('graphFailed'));
      } else if (postureMode) {
        centerContent = postureBusy
          ? h('div', { className: 'btkb-treeloading' }, postureMsg || t('postureScan'))
          : posture
            ? h(PostureView, {
              data: posture, filters: pFilters, setFilters: setPFilters,
              selectedId: selectedEntryId, onSelect: selectFile, t,
            })
            : h('div', { className: 'btkb-treeloading' }, postureMsg || t('postureFailed'));
      } else if (query.trim()) {
        centerContent = h(SearchResults, { entries: searchResults, query, selectedId: selectedEntryId, onSelect: selectFile, t });
      } else if (changedOnly) {
        centerContent = h(ChangedList, { entries: changedEntries, selectedId: selectedEntryId, onSelect: selectFile, t });
      } else {
        centerContent = h(TreeNodes, { path: activeDomain.id, depth: 0, state: treeState, t });
      }

      return h('div', { className: 'btkb' + (resizing ? ' is-resizing' : ''), style: { '--btkb-detail-w': detailWidth + 'px' } }, [
        h('style', null, CSS),
        h(StatusBar, { domains, activeDomainId: activeDomain.id, t }),
        h('div', { className: 'btkb-body' }, [
          h('div', { className: 'btkb-nav' }, [
            h(DomainNav, { domains, activeDomainId: activeDomain.id, onSelect: (id) => { setActiveDomainId(id); setQuery(''); setSearchResults(null); setChangedOnly(false); }, t }),
            h(SourceBar, { source, sourceInput, setSourceInput, onChangeSource: changeSource, onApplyInput: () => applySource(sourceInput), onReload: reload, busy, t }),
          ]),
          h('main', { className: 'btkb-center' }, [
            h('div', { className: 'btkb-searchbar' }, [
              h('input', {
                className: 'btkb-search', type: 'search',
                placeholder: t('searchPlaceholder'), value: query,
                onChange: (e) => setQuery(e.target.value),
              }),
              h('button', { type: 'button', className: 'btkb-toggle' + (changedOnly ? ' is-on' : ''), onClick: toggleChanged }, t('changedOnly')),
              h('button', { type: 'button', className: 'btkb-toggle' + (postureMode ? ' is-on' : ''), onClick: togglePosture, disabled: postureBusy }, postureBusy ? t('postureScan') : t('posture')),
              h('button', { type: 'button', className: 'btkb-toggle' + (graphMode ? ' is-on' : ''), onClick: toggleGraph, disabled: graphBusy }, graphBusy ? t('graphLoading') : t('graph')),
              h('button', { type: 'button', className: 'btkb-toggle' + (llmMode ? ' is-on' : ''), onClick: toggleLlm, disabled: llmBusy }, llmBusy ? t('llmwikiLoading') : t('llmwiki')),
              h('button', { type: 'button', className: 'btkb-toggle' + (obsMode ? ' is-on' : ''), onClick: toggleObs, disabled: obsBusy }, obsBusy ? t('obsidianInstalling') : t('obsidianPlugins')),
              h('button', { type: 'button', className: 'btkb-toggle' + (memoryMode ? ' is-on' : ''), onClick: toggleMemory }, t('memory')),
            ]),
            h('div', { className: 'btkb-center-scroll' }, centerContent),
          ]),
          h(DetailResizer, {
            t,
            width: detailWidth,
            onResize: applyDetailWidth,
            onReset: () => applyDetailWidth(DETAIL_W_DEFAULT),
            onDraggingChange: (v) => setResizing(v),
          }),
          h(DetailPanel, {
            entry: entryDetail, annotations, loading: entryLoading, onClose: closeDetail,
            entryDefects: posture && selectedEntryId ? posture.defects.filter(d => d.id === selectedEntryId) : [],
            onCaptureSelection, selectionQuote, commentOpen, commentDraft, setCommentDraft,
            onOpenComment, onSaveComment, onCancelComment, onDeleteAnnotation,
            manualMode, manualQuote, setManualQuote, onOpenManual, markError, t,
          }),
        ]),
      ]);
    }

    function BeachTerminalIcon({ size = 24 }) {
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, 'aria-hidden': true,
      }, [
        h('path', { d: 'M5 17 L12 7 L19 17', strokeLinecap: 'round', strokeLinejoin: 'round' }),
        h('circle', { cx: 5, cy: 17, r: 2 }),
        h('circle', { cx: 12, cy: 7, r: 2 }),
        h('circle', { cx: 19, cy: 17, r: 2 }),
      ]);
    }

    // 测试缝：把关键组件挂到 window.__BTKB_TEST__，供离线渲染冒烟测试使用。
    if (typeof window !== 'undefined') {
      window.__BTKB_TEST__ = Object.assign(window.__BTKB_TEST__ || {}, {
        components: { PostureView, MemoryView, BeachTerminal, DetailPanel },
      });
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {        try {
          const uiWorkspace = ctx.get('uiWorkspace');
          if (uiWorkspace && typeof uiWorkspace.pickDirectory === 'function') {
            pickDirectoryFn = async () => {
              try {
                const p = await uiWorkspace.pickDirectory();
                return (typeof p === 'string' && p) ? p : null;
              } catch { return null; }
            };
          }
        } catch { /* uiWorkspace 不可用时退化为手动输入 */ }
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'beach-terminal-kb: dictionaries');

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, locale: NS,
        }, BeachTerminal));

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 100,
          label: () => t('panel'), locale: NS,
        }, BeachTerminalIcon));
      },
    };
  },
});
