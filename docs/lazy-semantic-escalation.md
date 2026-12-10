# 按需语义增强（Lazy Semantic Escalation）

本文档记录 CodeIndex 在 JS/TS 调用链追踪中引入 **按需语义增强（Lazy Semantic Escalation）** 的背景、架构设计、优化过程与实测对比结果。

## 1. 背景与问题诊断

CodeIndex 的构建期（`index` / `update`）采用纯语法解析，以保证大仓库（如 LLVM、Linux、大型 TS Monorepo）下的低内存与快速冷启动。但在 `ranges` / `ranges-batch` 下游遍历中，纯语法交叉引用存在三类典型断点：

1. **带接收者的方法调用**：如 `this.storage.withLock()`、`options.settingsManager.getTheme()`、`sm.getHeader()`。语法层缺少类型推导，无法将实例/字段名映射到定义类。
2. **Monorepo 跨包别名与同名冲突**：如多包仓库中存在多个同名函数（`getModel`），仅靠叶节点名称无法唯一消歧，而 `tsconfig.json` `paths` 或工作区 `package.json` `exports` 才能确定实际目标。
3. **外部与标准库调用噪音**：如 `console.log`、`JSON.stringify`、`chalk.red` 与仓内未解析调用混杂在 `unresolved` 列表中。

另一方面，直接全仓运行重型编译器（`tsc`）在大型 Monorepo 上代价过高且常因未预构建项目引用（`TS6305`）而中断。

## 2. 架构设计

核心原则：**构建期保持 100% 纯语法与不可变快照，仅在 `ranges` / `ranges-batch` 开启 `--semantic`（或 `semantic: true`）且遇到 JS/TS `unresolved` 调用时按需拉起局部语义引擎**。

关键实现模块：

- **快照绑定语义引擎**（`src/lib/semantic-ts.js`）
  - **虚拟 `ts.CompilerHost`**：将仓库映射到 `/__codeindex_repo__/`，所有仓内文件均从 CodeIndex 快照（`source/` blob）读取，严格保证工作区修改不影响已发布快照的查询一致性。
  - **跳过 `node_modules` `.d.ts` 爬取**：默认启用 `noLib: true`、`types: []`、`skipLibCheck: true` 并过滤 `/node_modules/`，同时结合 `tsconfig.json` `paths` 与快照内 `package.json` `exports`/`main` 直接解析工作区包源码，绕开 `TS6305` 预构建依赖。
  - **按需局部 `ts.Program` 与缓存复用**：仅将含 `unresolved` 调用的文件加入 `rootNames`，按 `snapshotId + tsconfig` 缓存并借助 `oldProgram` 增量扩展。
  - **全局预过滤与符号表缓存**：先基于 `KNOWN_GLOBALS` 对标准库/全局调用直接归类为 `status: 'external'`（纯全局节点不再触发 `ts.createProgram`），并按文件缓存符号列表（`fileSymbols`）在内存中完成声明行区间映射。
- **关系查找前置存在性过滤**（`src/lib/relations.js`）
  - `targetFor` 在路径扩展探测前先通过 `index.getFile(candidatePath)` 做 O(1) 内存存在性过滤，避免对不存在路径触发大量无效 SQLite 查询。
- **遍历集成与指标计量**（`src/lib/source-ranges.js`、`bin/codeindex.js`）
  - 在 `ranges` 与 `ranges-batch` 中集成 `resolveSemanticCalls`，打通解析后的仓内调用边继续 BFS 遍历；将确认的外部/标准库调用标记为 `status: 'external'`；在 `ranges-batch` 指标中输出 `timing.phases.semantic_ms`、`resource.semantic_*` 与 `cache.semantic_*`。

## 3. 使用方式

```bash
# 单入口语义增强范围查询
node bin/codeindex.js ranges --store /path/to/index \
  --entry '{"path":"packages/coding-agent/src/main.ts","symbol":"main"}' \
  --semantic --json

# 批量语义增强范围查询（批内复用 ts.Program 与符号缓存）
node bin/codeindex.js ranges-batch --store /path/to/index \
  --requests requests.jsonl --output results.jsonl \
  --metrics-output metrics.json --semantic --json
```

库接口同样支持 `querySourceRanges(index, { entry, semantic: true })` 与 `querySourceRangesBatch(index, requests, { semantic: true })`。

## 4. 性能与覆盖实测对比

以下实测均在 `systemd-run --user --scope -p MemoryMax=4G -p MemorySwapMax=0`（4 GiB 内存上限、禁用 swap）下完成。

### 4.1 对比全仓/单包重型编译器（`tsc`）

| 测试仓库 | 重型编译器 `tsc` | CodeIndex `--semantic`（优化后） | 对比结果 |
|---|---|---|---|
| **`affine`**（10,761 文件，55 个 `tsconfig.json`） | 单包 `tsc -p`：**9.07s ~ 13.61s**，**1.36 ~ 1.49 GiB RSS**（且因 `TS6305` **失败**） | `server.ts` `run()`：**2.83s**，**608 MB RSS**（成功跨包解析） | **提速 3.2 ~ 4.8 倍，内存减少 55% ~ 59%**，且不依赖构建产物 |
| **`pi-mono`**（667 文件 / 499 `.ts/.tsx`） | 全仓 `tsc`：**3.04s**，**498 MB RSS** | `main()`：**2.38s**，**427 MB RSS** | **耗时减少 21.7%，内存减少 14.3%** |
| **`pi-mono`**（`ranges-batch` 10 条入口） | 全仓 `tsc`：**3.04s**，**498 MB RSS** | `ranges-batch`：**2.23s**（`total_ms: 1915`），**416 MB RSS** | **耗时减少 26.6%，内存减少 16.5%**，`Program` 缓存命中率 **99.8%（556/557）** |

### 4.2 对比纯语法基线与二次优化前后

| 场景 | 语法基线 | 初版 `--semantic` | 优化后 `--semantic` | 效果说明 |
|---|---|---|---|---|
| **`pi-mono` `main()`** | `<0.5s`，34 文件范围 | 3.58s，527 MB RSS | **2.38s（-33.5%）**，**427 MB（-19.0%）** | 下游文件范围 **34 → 79（+132%）**，新解析 253 条仓内边，归类 641 条 `external` |
| **`pi-mono` `ranges-batch` (10条)** | 1.35s，179 MB，398 节点 | 2.66s，426 MB RSS | **2.23s（-16.2%）**，**416 MB** | 访问节点 **398 → 889（+123%）**，新解析 490 条边，归类 943 条 `external` |
| **`affine` `server.ts` `run()`** | 0.45s，149 MB，7 文件范围 | 2.78s，590 MB RSS | **2.83s**，**608 MB** | 穿透至 8 个文件范围，归类 6 条 `external` |

`pi-mono` `main()` 优化前后内部阶段指标变化：
- `relation_symbol_misses`：`11,562 → 2,111`（**-81.7%**）
- `relation_assembly_ms`：`1,209 ms → 697 ms`（**-42.3%**）
- `semantic_queries`：`318 → 282`（纯全局调用节点跳过 `TypeChecker`）

## 5. 验证

- `npm run check`：通过。
- `npm test`：142 项测试中 **141 项通过，0 项失败**（1 项可选外部 LLVM 样本跳过），包含新增的 `test/semantic-ts.test.js`。
