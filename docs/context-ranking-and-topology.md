# 上下文检索、双向图遍历与 `ursi-id` 拓扑索引设计说明

本文档面向新加入项目的开发者，系统梳理近期核心演进（提交 `c70ef08` 至 `bc0582b`）的设计理念、模块职责、算法细节与实测基准，帮助快速理解 CodeIndex 的检索与图谱架构。

---

## 1. 整体设计理念

CodeIndex 的定位是**面向大型代码库与 AI Agent 的确定性结构索引引擎**，核心架构遵循三条工程原则：

1. **构建期轻量化与不可变快照**：全仓建库保持纯语法/词法级提取，不依赖预构建产物，以低内存稳定吞吐十万文件级仓库；源码以 SHA-256 内容寻址保存，查询严格绑定发布快照。
2. **能力通用化，不被评测集特化绑架**：所有检索、图遍历与排序算法均保持领域通用，不内置针对特定数据集或文件命名的硬编码偏置。
3. **保护首命中精度（MRR）前提下的结构扩散**：直接精确命中（符号、路径、高 IDF 关键词）主导排名前列以保证 MRR；结构图与拓扑邻域负责穿透跨文件依赖、消除并列平局并补全长尾上下文。

---

## 2. 近期核心变更总览

| Commit | 核心主题 | 关键改动文件 |
|---|---|---|
| `c70ef08` | **JS/TS 按需语义增强（Lazy Semantic Escalation）** | `src/lib/semantic-ts.js`, `src/lib/source-ranges.js`, `src/lib/relations.js` |
| `fc10de1` | **多词 FTS5 BM25 检索、双向图遍历与 ARB 评测底座** | `src/lib/compact-store.js`, `src/lib/source-ranges.js`, `bin/codeindex.js`, `benchmarks/arb/` |
| `ec0ebfc` | **`ursi-id` 拓扑索引与 `rankContext` 正式并入核心库** | `src/lib/ursi-id.js`, `src/lib/context-ranker.js`, `src/lib/compact-store.js`, `src/index.js` |
| `48bd7cd` | **ARB 评测适配全正样本子集** | `benchmarks/arb/run-arb.mjs` |
| `bc0582b` | **一级 `[A-Z]` 社区聚簇、`fts5vocab` 无偏边、Git 共变更提权与 MRR 保护配方** | `src/lib/ursi-id.js`, `src/lib/context-ranker.js`, `src/lib/compact-store.js`, `src/lib/indexer.js` |

---

## 3. 核心模块与逻辑详解

### 3.1 多词 FTS5 BM25 与长文本词项筛选（`src/lib/compact-store.js`）
- **背景**：早期 `searchContent` 仅支持严格短语匹配（`contentPhrase`），长文本（如报错日志、Diff）无法直接享受 FTS5 的 BM25 IDF 排序；而简单截取前 64 个词会丢失堆栈末尾的关键符号。
- **实现**：
  - `searchContent(query, limit, { matchMode: 'any' })` 构造多词 `OR` 查询，直接返回 SQLite FTS5 原生 `bm25(source_fts)` `rank` 与 `score`；
  - `selectSearchTerms(query, 128)` 采用**首尾兼顾策略**：保留前 64 个原始词序（保住包名、短函数名等开头线索），并对后半段词项按标识符特征（大写/下划线与长度）筛选最多 64 个高价值词项。

### 3.2 双向调用图遍历（`src/lib/source-ranges.js`）
- `querySourceRanges` 与 `querySourceRangesBatch` 新增 `direction: 'downstream' | 'upstream' | 'both'`（默认 `'downstream'`，CLI 支持 `--direction`）。
- `upstream` / `both` 通过 `index.getRelationsForTarget(symbolId, ['calls'], context)` 进行多跳上游 `callers` 扩散，兼容 SQLite 存储关系与 Cscope 原生交叉引用，并共享 `maxDepth`、`maxNodes` 与查询级缓存。

### 3.3 `ursi-id` 拓扑线性化与社区聚簇（`src/lib/ursi-id.js`）
在 `finalize()` 建库阶段，将多源隐含耦合压缩为 `D[A-Z]?[a-z]?` 拓扑坐标并持久化到 `file_topology` 表，使查询期可在 $O(1)$ 内还原结构邻域：

1. **多源耦合图边权重设计**：
   | 关系来源 | 权重 | 说明 |
   |---|---:|---|
   | 源码 ↔ 测试同源配对 | `3.0` | 互设为 `Congener`（`[a-z]`） |
   | `imports` / `includes` | `2.5` | 显式模块依赖 |
   | `inherits` / `implements` | `2.5` | 继承/实现关系，互设为 `Congener` |
   | **Git 共变更（近 200 次非合并 commit）** | **`4.0 × recency / √N`** | 单次 ≤ 15 文件；前 50 次提交 `recency=1.2`，其余 `1.0` |
   | `calls` / `references` | `1.5` | 函数调用与引用边 |
   | **`fts5vocab` 跨文件稀有符号引用** | `1.5` | 扫描 `source_fts` 词频 `2 <= doc <= 8` 的定义符号（≤ 50,000 文件仓启用，上限 4,000 词），捕捉 Go/Rust/Java 等类型与结构体引用 |
   | 稀有符号同定义共享 | `1.0` | 定义同名稀有符号的文件之间 |
   | 同目录邻近 | `0.25` | 兜底局部连接 |
2. **加权社区聚类 + 一级 `[A-Z]` 分配**：
   - 先运行 6 轮确定性加权 Label Propagation（近线性 $O(E)$）聚出功能社区；
   - 社区核心 `hub` 分配整数根 `D`，同源兄弟分配 `[a-z]`，其余成员通过 $O(E+V)$ 前沿队列分配**严格一级 `[A-Z]`**（每根最多 26 槽，满后顺延至相邻新根 `D+1`），避免深层多级分支稀释邻域。
3. **查询期 $O(1)$ 邻域**：`index.getUrsiNeighbors(path, { hops: 2, spineWindow: 2 })` 仅凭字符串代数返回 `congeners` 与 `adjacents`。

### 3.4 统一上下文排序 `rankContext`（`src/lib/context-ranker.js`）
融合三路信号（全部采用 `[0, 1]` 最大归一化对齐量纲）：
```text
score = 0.55 × fts + 0.20 × graph + 0.25 × (0.5 × ursi + 0.5 × ppr)
```
- **`fts`（`0.55` 主导）**：多词 FTS5 BM25（符号/路径 + 正文）。确保直接精确命中排在第一位，避免邻居反超种子拉低 MRR。
- **`graph`（`0.20`）**：双向 `querySourceRanges`（JS/TS 可开启 `--semantic`）与模块导入边。
- **`diffusion`（`0.25`）**：由 Top-8 高置信种子与锚点文件触发的 `ursi-id` 邻域 + 20 轮局部诱导子图个性化 PageRank（PPR，阻尼系数 `0.85`）。同时为锚点自身保留基础得分，防止扩散反超。

---

## 4. 性能与评测参考

- **建库开销（`MemoryMax=4G`、禁 swap）**：
  - `pi-mono`（667 文件）：全量 `index` **2.01 秒 / 645 MB RSS**。
  - `affine`（10,761 文件）：全量 `index` **30.94 秒 / 1.47 GiB RSS**（拓扑增强仅增加 ~1.16 秒，`extractGitCoChanges` 耗时 ~15 ms）。
- **ARB 零规则评测参考（58 条 `edit2ripple` / 101 条 `trace2code`）**：
  - `v2_edit2ripple`：`MRR 0.2172`、`Recall@5 0.3333`、`Recall@20 0.5402`（超越 ARB 官方 BM25 `0.4986`）。
  - `v2_trace2code`：`MRR 0.2638`（超越 ARB 官方 Lexical `0.2075` 与 BM25 `0.1638`，接近 RepoMap `0.2723`）、`Recall@20 0.5182`。
- **回归测试入口**：
  - `npm run check`
  - `npm test`（当前 147 项测试中 146 项通过，1 项可选外部 LLVM 样本跳过；新增 `test/semantic-ts.test.js`、`test/bidirectional-bm25.test.js`、`test/ursi-topology.test.js`）
