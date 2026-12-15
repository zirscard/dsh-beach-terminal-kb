# 回归测试

冥滩终端 KB 的回归套件。**不进 npm 包**（不在 `package.json` 的 `files` 里），
但随仓库公开，便于复现与二次开发。

## 跑法

```bash
cd test
npm install          # 只装 devDependencies（jsdom / react / react-dom）
npm test             # 跑全部四套
npm run test:obsidian   # 只跑 Obsidian 插件层
```

单独跑某个套件：`node obsidian-suite.mjs`（退出码 0 = 通过）。

## 套件

| 套件 | 覆盖什么 |
|---|---|
| `obsidian-suite.mjs` | 社区插件清单（缓存/完整性/残缺拒绝）、搜索、安装/卸载、**路径穿越负对照**、缺 main.js 负对照 |
| `dom-suite.mjs` | 真实 DOM（jsdom+react）：详情面板拖拽缩放、方向键、双击复位、选区捕获、高亮→评论→保存 |
| `shadow-suite.mjs` | 面板渲染在 **shadow root** 里时的选区捕获（跨 shadow 边界兜底） |
| `prefs-suite.mjs` | 详情宽度在 localStorage 与 Host `/prefs` 两处落盘、启动恢复、Host 挂了时的退化 |

## 为什么要负对照

`obsidian-suite` 里 O25–O29 是**修复前会红**的断言：

- 修复前 `uninstallPlugin(vault, '..')` 会删掉整个 `<vault>/.obsidian`（含所有设置与已装插件）；
  `id='../../../x'` 会删掉 vault **之外**的目录。
- 修复前 `vault=<任意已存在目录>` 能把第三方 JS 写进那个目录。
- 修复前缺 `main.js` 的发布物会被「安装成功 + 写进启用清单」，装出来是个加载不了的空壳。

⇒ 这些断言是回归护栏：**任何人再把 id 校验或 vault 校验删掉，套件立刻变红。**

## 路径无关性

所有路径都由 `import.meta.url` 推导（`fileURLToPath`），不写死本机绝对路径 ——
发布时的脱敏扫描会拦下以 `/Users/` 开头的本机绝对路径。
