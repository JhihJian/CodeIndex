# CodeIndex 与 Graphify 对比

本文将 [Graphify](https://github.com/Graphify-Labs/graphify) 列为竞品，目标是明确产品边界和可复现的横向测量口径。结论基于以下版本快照，不代表对 Graphify Cloud 或其他未公开实现的判断：

| 项目 | CodeIndex | Graphify |
| --- | --- | --- |
| 定位 | 面向大型代码仓库的确定性结构化索引、关系查询和源码证据 | 面向 AI 编程助手的多模态知识图谱、图查询和导航 |
| 版本快照 | `0.4.0`，验证记录使用 `dec7a41` | `v8`，提交 `dac063456bc1f5d92354ec3936fd9dd1513a83f3`，公开包版本 `0.9.96` |
| 主要输入 | 源码和文本文件 | 源码、文档、PDF、Office、图片、音视频等，部分输入需要可选语义模型 |
| 主要解析方式 | TypeScript AST、CPython AST、Universal Ctags、Cscope、SQLite FTS | Tree-sitter AST、Python dict、NetworkX，以及可选 LLM 语义提取 |
| 主要产物 | 不可变快照、符号与关系索引、正文索引、带摘要校验的源码证据 | `graph.json`、`graph.html`、报告、Wiki、Obsidian vault，以及 SVG、GraphML、Cypher 等导出 |
| 增量能力 | digest 对比、反向依赖失效、原子发布、与全量 oracle 等价校验 | changed-file 缓存、`update`、watch、hook 和可选图合并 |

## 结论摘要

两者在以下代码事实能力上存在可比交集：文件覆盖、符号定位、部分直接关系、查询延迟、增量更新、资源消耗和源码证据。两者的核心差异在于，CodeIndex 把快照、解析状态、关系边和证据完整性作为主要产品契约，Graphify 把代码事实与社区聚类、自然语言查询、多模态内容和 Agent 工作流组合成知识图谱。

因此，Graphify 的 LOCOMO、LongMemEval、ERPNext 任务覆盖率不能直接与 CodeIndex 的文件命中率或关系题命中率合并排名。它们可以作为各自产品方向的公开参考数据，但不是同一问题集上的索引质量结论。

## 能力对照

| 能力 | CodeIndex | Graphify v8 | 对比判断 |
| --- | --- | --- | --- |
| 文件和正文定位 | 文件、符号和全文 FTS，返回快照绑定的源码范围 | 图节点、源码位置和图查询结果 | 可以在相同文件清单和题集上直接比较，但必须统一返回层级和 `k` |
| 符号解析 | JS/TS、Python，以及 C/C++ 等由 Ctags 支持的符号 | Tree-sitter 支持约 40 种语言，具体可用解析器和可选 extra 需单独核验 | 可以比较共同语言的符号召回与定位准确率，不能只比较宣传语言数量 |
| 调用和其他关系 | 导入、调用、继承、实现等关系，保存解析状态和来源证据 | `calls`、`imports`、`inherits` 等 `EXTRACTED` 边，也有 `INFERRED`、`AMBIGUOUS` 等图语义 | 只对规范化后的直接、显式关系做直接 precision、recall、F1；推断边单独测 |
| 自然语言问答 | 提供结构化检索和证据，不把模型答案作为索引事实 | `query`、`path`、`explain`，可通过 MCP 和 Agent 使用 | 可以在相同模型、提示词、工具预算和金标准下比较任务效果，否则只能能力对照 |
| 路径和架构导航 | 关系查询和源码证据 | 路径查询、社区聚类、god nodes、报告和可视化 | 路径存在性可以比较，社区质量和架构报告需要独立评价集 |
| 多模态内容 | 当前主要面向代码和文本索引 | 支持文档、PDF、Office、图片、音视频等扩展 | 不能与 CodeIndex 的代码索引吞吐直接合并排名；可单独记录输入类型覆盖 |
| 增量和 watch | 原子快照、删除和重命名语义、与全量构建等价校验 | changed-file 缓存、watch、Git hook | 可以直接比较更新延迟和结果等价性，但需统一变更场景 |
| 外部存储和导出 | SQLite、快照目录和查询适配器 | JSON、HTML、Wiki、Obsidian、GraphML、Cypher、Neo4j/FalkorDB 等 | 可以统计导出成功率、耗时和产物大小；格式数量不等于质量 |

## 可以直接量化比较的指标

以下指标适合在同一代码语料、同一提交、同一硬件和同一资源上测量。所有测量都应同时记录成功、部分成功、跳过、超时和 OOM，不能只报告成功运行的结果。

| 类别 | 指标和定义 | 直接比较条件 |
| --- | --- | --- |
| 输入覆盖 | `indexed_files / input_files`、解析成功率、partial 数、unsupported 数、输入字节数和 LOC | 使用相同文件清单、符号链接策略、忽略规则和 Git 提交；分别报告文件纳入和 AST 解析，不把 unsupported 隐藏在分母之外 |
| 符号质量 | 定义、类、方法、变量等目标符号的 `precision`、`recall`、F1；目标符号在前 `k` 个结果中的 `hit@k` | 只比较共同语言和共同符号类型；金标准由源码和固定提交生成，重复名称、生成代码和宏单独标记 |
| 文件定位 | `file localization hit@k`、MRR、nDCG | CodeIndex 现有的路径命中应明确称为文件定位命中，不应直接命名为通用 `recall@k`；两端必须返回同样数量的不同文件 |
| 关系质量 | 对 `imports`、直接 `calls`、`inherits` 等公共关系分别统计 precision、recall、F1 和 unresolved 比例 | 只纳入人工标注的直接、显式关系；Graphify 的 `INFERRED` 和 `AMBIGUOUS` 边单独报告，不与确定性边混算 |
| 证据完整性 | 返回结果中同时具备路径、行号或字节范围、源码内容和版本绑定的比例；源码摘要校验通过率 | 命中必须在同一快照的原始源码中复核；陈旧行号、错误路径和无法回溯的图节点计为失败 |
| 建库性能 | 完整流程墙钟时间、代码解析和持久化时间、CPU 时间、吞吐量（文件/秒、MiB/秒） | 明确流程边界。Graphify 的 extract、build、cluster、report、export 与 CodeIndex 的完整发布流程不能混称为“解析时间” |
| 运行资源 | 峰值进程树 RSS、cgroup `memory.peak`、CPU 时间、磁盘临时空间 | 同一主机、禁用 swap、相同并发度和超时；峰值 RSS 与 cgroup 峰值分开，避免重复计算或把页缓存混入进程 RSS |
| 索引产物 | 产物总字节数、源码副本字节数、元数据字节数、压缩前后大小 | 统一统计范围。Graphify 的 HTML、SVG、Wiki 等导出物必须和核心图数据分开统计 |
| 查询性能 | 相同题集的冷启动、首次查询、热查询 p50、p95、p99，按查询类型分组 | 统一进程生命周期、文件缓存、返回字节预算和是否包含源码证据；不要把一次启动时间和热查询时间混在一起 |
| 增量性能 | no-op、单文件修改、增加、删除、重命名和跨文件依赖变化的耗时 | 更新后必须检查新增结果、删除结果、旧题保持，并与独立全量 oracle 做规范化等价比较 |
| 更新正确性 | 增量结果与全量结果的文件、符号、关系、正文和证据差异数 | 先固定输入字节和提交，再比较标准化结果；“更新命令成功”不等于索引结果正确 |
| 离线和模型成本 | 代码-only 流程的模型调用次数、输入输出 token、USD、API 请求数；本地 CPU、内存和磁盘成本 | Graphify 的代码-only 与 CodeIndex 可比较；文档、图片、音视频语义提取必须另列，不能用“代码图构建 0 LLM credits”代表整个产品 |
| 上下文压缩 | 同一问题的完整语料 token、检索上下文 token、压缩比例，以及答案中的金标准事实覆盖率 | 统一模型、提示词、上下文预算和 token 估算器；Graphify 的 token reduction 只能在同一实现和数据集重跑后比较 |

### 现有公开数字的正确用法

CodeIndex 已有的 0.4 可靠性记录可作为本项目当前基线：CPython、VS Code、LLVM 的三次完整构建中位数分别为 11.47 秒、11.96 秒和 115.40 秒；峰值 cgroup 内存范围分别约为 0.873 至 0.891 GiB、1.722 至 1.731 GiB 和 3.545 至 3.955 GiB。记录还包含文件状态、符号数量、关系数量、查询命中、源码摘要校验和增量等价检查。详细口径见 [parser-reliability.md](parser-reliability.md)。这些数字是在 CodeIndex 固定环境和自身完整流程下的基线，不是 Graphify 的实测结果。

Graphify v8 的 `BENCHMARKS.md` 公开了以下方向性结果：LOCOMO QA accuracy 为 45.3%，LOCOMO recall@10 为 0.497，LongMemEval-S QA accuracy 为 76%，ERPNext 跨工具 key-fact coverage 为 82.0%，代码图构建的 LLM credits 为 0，LOCOMO ingest 成本约为 1.40 美元。这些数据使用不同数据集、问题集、代理和评价协议，当前只能作为 Graphify 官方基准引用，不能拼接为 CodeIndex 与 Graphify 的横向排名。

特别需要注意：

- CodeIndex 的现有 `path hit` 是文件定位验收，应在新报告中写为 `file localization hit@k`。
- Graphify README 的语言覆盖宣传约 40 种，其他文档存在不同数量口径。比较语言支持时应列出实际解析器、启用的 extra、成功文件数和失败文件数。
- Graphify 的 `EXTRACTED`、`INFERRED`、`AMBIGUOUS` 边语义不同。节点数、边数、图密度、社区数和 god node 数不能直接作为索引质量排名。
- Graphify 的 ERPNext 结果是固定模型和多轮 Agent 工具任务中的事实覆盖率，不等于符号召回、关系召回或文件命中率。

## 建议的统一实验协议

第一轮直接横评应只选代码-only 交集，使用相同的隔离输入副本和固定 Git 提交。建议至少包含一个小型 Python 项目、一个 TypeScript 大仓和一个 C/C++ 大仓，CodeIndex 现有 CPython、VS Code、LLVM 输入可以作为起点，但需要确认 Graphify 的文件过滤和语言解析器均能处理同一清单。

每个语料至少重复三次建库，报告中位数和范围。查询集至少包含 30 道带金标准的文件、符号和关系题；关系质量至少人工标注 50 条公共直接关系。保留冷启动和热查询两组结果。更新实验覆盖 no-op、单文件修改、新增、删除、重命名和影响已有关系的跨文件修改，并与独立全量结果比较。

完整流程至少拆为以下阶段：

1. 输入扫描和文件过滤。
2. 语法解析、符号提取和关系提取。
3. 核心索引或图数据持久化。
4. 聚类、报告、可视化和其他可选导出。
5. 查询服务启动和查询执行。

公开结论应只在共同阶段和共同指标上比较。Graphify 的自然语言问答、社区聚类、多模态抽取和 Agent 任务另设专项基准，CodeIndex 若参与，必须统一模型、提示词、工具权限、最大轮数、token 预算和独立评价方法。

## 暂不直接比较的指标

下列内容可以记录为能力矩阵或专项实验，但不应和代码索引性能合成单一排名：

- 支持的 IDE、Agent、MCP、hook 和安装平台数量。
- HTML、SVG、Wiki、Obsidian、GraphML、Cypher 等导出格式数量。
- 社区发现、god nodes、架构报告的数量和图可视化节点数。
- LOCOMO、LongMemEval 等对话记忆数据集结果。
- 混合文档、图片、音频和视频语料的覆盖率，除非 CodeIndex 也实现相同输入类型。
- Graphify Cloud 的跨仓库、Sentry、Jira、形式化验证和代码审查等公开产品声明，除非其实现、版本和运行条件可复现。

## 参考资料

- [Graphify v8 README](https://github.com/Graphify-Labs/graphify/tree/v8)
- [Graphify v8 BENCHMARKS.md](https://github.com/Graphify-Labs/graphify/blob/v8/BENCHMARKS.md)
- [Graphify v8 ARCHITECTURE.md](https://github.com/Graphify-Labs/graphify/blob/v8/ARCHITECTURE.md)
- [CodeIndex 0.4 解析可靠性与全文检索验收](parser-reliability.md)
- [CodeIndex 竞品实测与复现](competitors/README.md)
- [代码索引工具对比](index-tool-comparison.md)