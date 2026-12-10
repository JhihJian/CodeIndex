# Docker 与 Docker Compose 部署指南

本文档说明如何使用仓库根目录的 [`Dockerfile`](../Dockerfile) 与 [`docker-compose.yml`](../docker-compose.yml) 构建并运行 CodeIndex 容器，覆盖镜像选型、快速上手命令以及卷挂载和资源配置建议。

## 基础镜像选型说明

- **为什么选择 Debian Bookworm slim（`glibc` + `apt`）而非 Alpine（`musl`）**：
  CodeIndex 0.4 在索引 C/C++ 及多语言仓库时依赖 `universal-ctags`、`cscope`（以及可选的 `ripgrep`），并在构建与查询中依赖 Node.js 24+ 内置的 `node:sqlite` 与 CPython 3.14+。Debian Bookworm slim 基于 `glibc`，可直接通过 `apt-get` 安装预编译的 `universal-ctags` 与 `cscope`，无需从源码编译，也与官方 Node.js Linux 二进制分发完全兼容；同时原生子进程依赖的 `LC_ALL=C` 排序与路径行为在标准 Debian 环境下经过完整验证。
- **为什么采用 `python:3.14-slim-bookworm` + Node 24 二进制包**：
  Debian Bookworm 官方软件源默认不包含 CPython 3.14，若以 Node 镜像为底座则需要自行编译 Python 3.14。反过来以官方 `python:3.14-slim-bookworm` 为基础镜像，再按目标架构（`amd64` / `arm64`）解压官方 Node.js 24 二进制 tarball（`NODE_VERSION=24.13.1`）到 `/usr/local`，即可实现**零编译**同时就绪 CPython 3.14、Node.js 24 与 `apt` 原生工具链。镜像已预设环境变量 `CODEINDEX_PYTHON=/usr/local/bin/python3.14`、`CODEINDEX_CTAGS=/usr/bin/ctags-universal`、`CODEINDEX_CSCOPE=/usr/bin/cscope`。
- **无需 Python 时的轻量替代（`node:24-bookworm-slim`）**：
  如果目标仓库不包含 Python 代码（仅需索引 C/C++、JS/TS、Java/Go/PHP/Rust 等），可以改用 `node:24-bookworm-slim` 作为基础镜像，仅通过 `apt-get` 安装 `universal-ctags` 和 `cscope`（纯 JS/TS 仓库甚至无需这两个原生工具），从而省去 Python 运行时并减小镜像体积。

## Docker Compose 快速开始

### 1. 构建镜像

在仓库根目录执行：

```bash
docker compose build
```

### 2. 配置仓库与索引目录

通过环境变量或根目录 `.env` 文件指定待索引的宿主机仓库路径与索引输出目录：

```bash
export CODEINDEX_REPO=/path/to/your/repository
export CODEINDEX_STORE=/path/to/your/store
```

或创建 `.env` 文件（未设置时，`docker-compose.yml` 默认将当前目录 `.` 挂载到 `/workspace/repo`，将 `./.data/docker-store` 挂载到 `/workspace/store`）：

```dotenv
CODEINDEX_REPO=/path/to/your/repository
CODEINDEX_STORE=/path/to/your/store
CODEINDEX_WORKERS=4
```

### 3. 常用命令示例

容器入口已固定为 `node /opt/codeindex/bin/codeindex.js`，可直接通过 `docker compose run --rm codeindex ...` 执行各子命令：

```bash
# 1) 建库前形态预检（非源码目录会熔断并返回退出码 2）
docker compose run --rm codeindex preflight --repo /workspace/repo --json

# 2) 全量构建索引（带形态预检与进度输出）
docker compose run --rm codeindex index --repo /workspace/repo --store /workspace/store --require-source --progress

# 3) 增量更新索引
docker compose run --rm codeindex update --repo /workspace/repo --store /workspace/store --progress

# 4) 查看已发布快照清单与覆盖统计
docker compose run --rm codeindex inspect --store /workspace/store

# 5) 查看单文件符号大纲（零源码读取）
docker compose run --rm codeindex outline --store /workspace/store --path src/lib/indexer.js --json

# 6) 按行号读取带 SHA-256 校验的源码片段
docker compose run --rm codeindex slice --store /workspace/store --path src/lib/indexer.js --start-line 1 --end-line 40 --json

# 7) 查询符号、正文或调用关系
docker compose run --rm codeindex query --store /workspace/store --query "vfs_open"

# 8) 查询入口下游按文件聚合的源码范围
docker compose run --rm codeindex ranges --store /workspace/store \
  --entry '{"repository":"/workspace/repo","entry":{"path":"src/lib/ndpi_main.c","symbol":"ndpi_detection_process_packet","line":7199}}' \
  --json
```

> 说明：在容器内执行 `ranges` 时，`--entry` 中的 `repository` 字段应填写容器内挂载路径 `/workspace/repo`。

## 卷挂载、临时空间与资源配置说明

- **只读源码挂载（`/workspace/repo:ro`）**：
  `docker-compose.yml` 将 `${CODEINDEX_REPO:-.}` 以 `:ro` 只读方式挂载到 `/workspace/repo`，确保索引构建和查询过程不会意外修改宿主机源码目录。
- **独立的持久化索引目录（`/workspace/store`）**：
  索引快照（包含 `manifest.json`、`index.db`、`source/`、`tree/`、`native/` 及原子发布指针）必须写入容器外独立的可写目录（默认 `./.data/docker-store`），不要放到待索引仓库内部，以免污染源码工作区或被重复扫描。
- **`/tmp` 可写空间（用于 Cscope 短路径视图）**：
  当仓库路径或文件名包含空白字符时，原生 Cscope 适配层会在 `/tmp` 下创建临时短路径/别名视图；原生子进程也会使用临时空间。请确保容器内 `/tmp` 保持可写且有足够剩余空间；若在生产环境启用只读根文件系统（`read_only: true`），需显式挂载可写 `tmpfs` 到 `/tmp`。
- **并行度（`CODEINDEX_WORKERS`）与内存上限**：
  `docker-compose.yml` 默认设置 `CODEINDEX_WORKERS=${CODEINDEX_WORKERS:-4}`（有效范围 `1..8`），分别限制 Python 批次、JS/TS 池与 Ctags 分片并行度（Cscope 作为独立任务并行运行）。对于大型仓库（如百万行级 C/C++ 或大型多语言项目），建议将容器内存上限配置在 **`4g`–`12g`**（对应本仓库基准测试的 `12 GiB` 内存受限口径）；若宿主机内存较紧张，可适当调低 `CODEINDEX_WORKERS`（例如设为 `2`）以减少并发子进程峰值内存。
