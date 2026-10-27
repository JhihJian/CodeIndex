# 跨文件关系能力验证

这是一轮最小能力验证，不是完整 benchmark。目标是确认 CodeIndex 是否能在真实项目中把“调用方或模块”定位到另一个文件里的目标，并检查是否能继续走第二跳。

## 验证对象

- 项目：PageIndex，固定提交 `fdd0c3ee9eca068717d30c54f3211a4e770ba7b4`
- 索引快照：`snapshot:repo-bd9cf8796bf4f90863e3:e1eb8d86352573524fd75005`
- 索引规模：155 个文件、2,686 个符号、19,056 条关系
- 跨文件关系：5,399 条，其中调用 2,402 条、导入 2,987 条
- 覆盖状态：`partial`。112 个文件完成解析，43 个文件属于不支持或部分解析文件；本轮只对已解析且关系状态为 `resolved` 的样本下结论。

重建索引命令：

```sh
node bin/codeindex.js index \
  --repo .data/competitors/inputs/pageindex \
  --store /tmp/codeindex-cross-file-validation \
  --workers 4 \
  --python /home/jhihjian/.local/bin/python3.14
```

运行验证：

```sh
node benchmarks/cross-file-validation.mjs \
  /tmp/codeindex-cross-file-validation \
  benchmarks/results/cross-file-validation-pageindex.json
```

## 结果

| 能力 | 结果 |
| --- | ---: |
| 直接关系 API 精确命中 | 4/4 |
| 关系问句命中目标 | 4/4 |
| 命中目标确实位于其他文件 | 4/4 |
| 普通符号检索直接带回目标 | 0/4 |
| 两跳调用链完整闭合 | 1/1 |

四个直接样本如下：

| 起点 | 关系 | 目标 | 目标证据 |
| --- | --- | --- | --- |
| `pageindex/agent_tools.py:_refetch_entry` | calls | `pageindex/client.py:PageIndexClient.get_document` | `client.py:1998` |
| `pageindex/agent_tools.py:_all_documents` | calls | `pageindex/client.py:PageIndexClient.list_documents` | `client.py:2041` |
| `pageindex/agent_tools.py:_get_document_structure` | calls | `pageindex/client.py:PageIndexClient.get_tree` | `client.py:973` |
| `pageindex/__init__.py:pageindex` | imports | `pageindex/client.py:pageindex.client` | `client.py:1` |

两跳样本是：

```text
pageindex.agent_tools._get_document_structure
  -> pageindex.client.PageIndexClient.get_tree
  -> pageindex.utils._subtree
```

每一跳都返回了目标符号、文件路径和声明行。完整原始结果见 [`cross-file-validation-pageindex.json`](results/cross-file-validation-pageindex.json)。

## 结论

这轮验证支持以下有限结论：

1. 在当前 Python 真实项目和当前索引格式下，CodeIndex 可以通过已解析的调用、导入关系，把跨文件目标定位到精确符号并返回声明行证据。
2. 直接关系查询可以组合成至少两跳的依赖路径，当前验证没有要求新增多跳 API。
3. 仅依靠普通符号检索时，查询中只给出调用方名称不会自动返回被调用目标。关系查询确实提供了额外定位能力。

这轮验证不支持以下更强结论：

- 不能据此声称所有语言、所有解析状态或所有关系类型都具备同等准确率。
- 当前 `queryIndex` 的自然语言关系路由仍依赖有限的关系词和候选选择。更自然的泛化问法可能选错起点，不能把本轮固定问句的 4/4 当作自然语言问答指标。
- 当前关系是语法级解析结果，不包含编译器级重载、函数指针和动态分派消歧。
- 当前验证只覆盖 4 个直接样本和 1 条两跳路径，不能替代 RepoBench 对照集或系统化多跳题集。