FROM python:3.14-slim-bookworm

ARG NODE_VERSION=24.13.1

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        xz-utils \
        universal-ctags \
        cscope \
        ripgrep \
    && rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
        amd64) node_arch="linux-x64" ;; \
        arm64) node_arch="linux-arm64" ;; \
        *) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-${node_arch}.tar.xz" -o /tmp/node.tar.xz; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm -f /tmp/node.tar.xz; \
    node -v; \
    npm -v; \
    python3.14 -V; \
    ctags-universal --version; \
    cscope -V; \
    rg --version

ENV CODEINDEX_PYTHON=/usr/local/bin/python3.14 \
    CODEINDEX_CTAGS=/usr/bin/ctags-universal \
    CODEINDEX_CSCOPE=/usr/bin/cscope

WORKDIR /opt/codeindex

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY bin/ ./bin/
COPY src/ ./src/
COPY skills/ ./skills/
COPY README.md ./

WORKDIR /workspace

ENTRYPOINT ["node", "/opt/codeindex/bin/codeindex.js"]
CMD ["help"]
