FROM node:24.24.0-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY t3/packages/shared/src/a2ui.ts ./t3/packages/shared/src/a2ui.ts
COPY native ./native
COPY scripts ./scripts
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev && cc -O2 -Wall -Wextra -Werror native/session.c -o /app/quotient-session && cc -O2 -Wall -Wextra -Werror native/git.c -o /app/quotient-git
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM debian:trixie-slim AS runtime
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends ca-certificates libstdc++6 && rm -rf /var/lib/apt/lists/*

FROM runtime AS base
WORKDIR /app
ENV NODE_ENV=production QUOTIENT_CONFIG=/app/quotient.yaml
COPY --from=build /usr/local/bin/node /usr/local/bin/node
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY knowledge ./knowledge
ARG QUOTIENT_CONFIG_SOURCE=quotient.example.yaml
COPY ${QUOTIENT_CONFIG_SOURCE} ./quotient.yaml
# The gateway's sockets. A new volume copies this owner from whichever container mounts it first.
RUN install -d -o 1000 -g 1000 -m 0700 /gateway

# Docker's static CLI build: Debian's docker-cli is compiled with an older Go whose standard library
# misses the Go 1.26.12 / 1.27.5 security fixes. 29.10.2 is built with Go 1.27.5.
FROM debian:trixie-slim AS docker-cli
ARG TARGETARCH
ARG DOCKER_CLI_VERSION=29.10.2
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && case "$TARGETARCH" in \
      amd64) arch=x86_64; sum=6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9 ;; \
      arm64) arch=aarch64; sum=99b00c61e432feedd1c723fb95c9d8b639e7d46948d527346764f467611d205f ;; \
      *) echo "Unsupported architecture $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/$arch/docker-$DOCKER_CLI_VERSION.tgz" \
    && echo "$sum  /tmp/docker.tgz" | sha256sum -c - \
    && tar -xzf /tmp/docker.tgz -C /usr/local/bin --strip-components=1 docker/docker \
    && rm /tmp/docker.tgz && /usr/local/bin/docker --version

FROM debian:trixie-slim AS github-cli
ARG TARGETARCH
# src/github.ts refuses flags by name; recheck its lists when changing this version.
ARG GITHUB_CLI_VERSION=2.108.0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && case "$TARGETARCH" in \
      amd64) sum=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e ;; \
      arm64) sum=46bb1b078dc84ce817b6a14dc1eeb3e1d7c7e6c16f61a84b73ed8a2f4466df02 ;; \
      *) echo "Unsupported architecture $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/gh.tgz "https://github.com/cli/cli/releases/download/v$GITHUB_CLI_VERSION/gh_${GITHUB_CLI_VERSION}_linux_$TARGETARCH.tar.gz" \
    && echo "$sum  /tmp/gh.tgz" | sha256sum -c - \
    && tar -xzf /tmp/gh.tgz -C /usr/local/bin --strip-components=2 "gh_${GITHUB_CLI_VERSION}_linux_$TARGETARCH/bin/gh" \
    && rm /tmp/gh.tgz && /usr/local/bin/gh --version

# Download-only internet access for sandboxes. openssl comes with ca-certificates.
FROM base AS gateway
RUN openssl version
USER 1000:1000
CMD ["node", "dist/src/cli.js", "gateway"]

FROM base AS spawner
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
CMD ["node", "dist/src/cli.js", "spawner"]

FROM node:24.24.0-trixie-slim AS provider-build
WORKDIR /providers
COPY providers ./
RUN npm ci --no-audit --no-fund

# Everything of the orchestrator but the AI CLIs.
FROM base AS orchestrator-base
COPY --from=build /app/quotient-session /usr/local/bin/quotient-session
COPY --from=github-cli /usr/local/bin/gh /usr/local/bin/gh
RUN apt-get update && apt-get install -y --no-install-recommends bsdutils git && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 node && useradd --uid 1000 --gid node --create-home --shell /bin/bash node \
    && mkdir -p /data/quotient /projects /scratch /sessions && chmod 0711 /sessions && install -d -m 0700 /github && chmod 0755 /usr/local/bin/quotient-session
ENV HOME=/home/node QUOTIENT_BUNDLED_ADAPTERS=1 GH_CONFIG_DIR=/github
CMD ["node", "dist/src/cli.js", "serve"]

# The server's image, with the AI CLIs built in.
FROM orchestrator-base AS orchestrator
COPY --from=provider-build /providers/node_modules/@anthropic-ai /usr/local/lib/node_modules/@anthropic-ai
COPY --from=provider-build /providers/node_modules/@openai /usr/local/lib/node_modules/@openai
COPY --from=provider-build /providers/node_modules/@qoder-ai /usr/local/lib/node_modules/@qoder-ai
COPY --from=provider-build /providers/node_modules/@moonshot-ai /usr/local/lib/node_modules/@moonshot-ai
RUN ln -s /usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe /usr/local/bin/claude \
    && ln -s /usr/local/lib/node_modules/@openai/codex/bin/codex.js /usr/local/bin/codex \
    && ln -s /usr/local/lib/node_modules/@qoder-ai/qodercli/bundle/qoder-npm-dispatcher.cjs /usr/local/bin/qoder \
    && ln -s /usr/local/lib/node_modules/@qoder-ai/qodercli/bundle/qodercli.js /usr/local/bin/qodercli \
    && ln -s /usr/local/lib/node_modules/@moonshot-ai/kimi-code/dist/main.mjs /usr/local/bin/kimi
RUN codex_binary="$(find /usr/local/lib/node_modules/@openai/codex/node_modules -path '*/vendor/*/bin/codex' -type f -print -quit)" && test -x "$codex_binary" && test -x "$(dirname "$codex_binary")/codex-code-mode-host" && ln -s "$codex_binary" /usr/local/bin/quotient-codex

# The local stack's image. It is published, so it holds none of the AI CLIs, only their lockfile and npm: the
# install-providers command downloads them into the volume its links point to.
FROM orchestrator-base AS orchestrator-local
COPY --from=build /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
COPY providers ./providers
ENV QUOTIENT_PROVIDERS=/usr/local/lib/quotient-providers
RUN install -d -m 0755 "$QUOTIENT_PROVIDERS" && node --input-type=module -e 'import { linkProviders, providerInstall } from "/app/dist/src/provider-install.js"; linkProviders(providerInstall())'

FROM node:26.15.1-trixie-slim AS fork-build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git build-essential python3 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.26.0
COPY t3 ./t3
RUN pnpm --dir t3 install --ignore-scripts --frozen-lockfile && pnpm --dir t3 rebuild node-pty
RUN pnpm --dir t3 run build:quotient
RUN pnpm --dir t3 --filter quotient-t3 --prod deploy --legacy --ignore-scripts /opt/quotient-t3 \
    && if [ -d t3/apps/server/node_modules/node-pty/build ]; then \
      mkdir -p /opt/quotient-t3/node_modules/node-pty/build \
      && cp -a t3/apps/server/node_modules/node-pty/build/. /opt/quotient-t3/node_modules/node-pty/build/; \
    fi \
    && cd /opt/quotient-t3 && node -e 'require("node-pty")'

FROM runtime AS client
WORKDIR /app
# "~" in the project picker must be a folder that persists and that the core and sandboxes also mount.
ENV NODE_ENV=production QUOTIENT_CONFIG=/app/quotient.yaml HOME=/projects GH_CONFIG_DIR=/github
COPY --from=github-cli /usr/local/bin/gh /usr/local/bin/gh
# Shadows /usr/bin/git for T3, so repositories agents can write to cannot run commands here.
COPY --from=build /app/quotient-git /usr/local/bin/git
RUN apt-get update && apt-get install -y --no-install-recommends git libatomic1 && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 /github && git config --system credential.https://github.com.helper '!/usr/local/bin/gh auth git-credential' && ln -s git /usr/local/bin/quotient-askpass
COPY --from=fork-build /usr/local/bin/node /usr/local/bin/node
RUN node --version
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY --from=base /app/quotient.yaml ./quotient.yaml
COPY --from=fork-build /opt/quotient-t3 ./t3/apps/server
CMD ["node", "dist/src/cli.js", "t3", "--fork-home", "/fork-state", "--url", "http://orchestrator:4317", "--host", "0.0.0.0", "--port", "4319", "--no-browser"]
