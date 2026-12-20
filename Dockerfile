FROM node:24.23.0-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
COPY native ./native
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev linux-libc-dev && cc -O2 -Wall -Wextra -Werror native/session.c -o /app/quotient-session
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24.23.0-bookworm-slim AS base
WORKDIR /app
ENV NODE_ENV=production QUOTIENT_CONFIG=/app/quotient.yaml
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY knowledge ./knowledge

FROM base AS spawner
RUN apt-get update && apt-get install -y --no-install-recommends docker.io && rm -rf /var/lib/apt/lists/*
CMD ["node", "dist/src/cli.js", "spawner"]

FROM base AS orchestrator
COPY --from=build /app/quotient-session /usr/local/bin/quotient-session
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates bsdutils && rm -rf /var/lib/apt/lists/* \
    && npm install -g @anthropic-ai/claude-code@2.1.337 @openai/codex@0.174.0 @qoder-ai/qodercli@1.1.107 @moonshot-ai/kimi-code@2.9.0 \
    && mkdir -p /data/quotient /projects /scratch /sessions && chmod 0711 /sessions && chmod 0755 /usr/local/bin/quotient-session
RUN codex_binary="$(find /usr/local/lib/node_modules/@openai/codex/node_modules -path '*/vendor/*/bin/codex' -type f -print -quit)" && test -x "$codex_binary" && ln -s "$codex_binary" /usr/local/bin/quotient-codex
ENV HOME=/home/node
CMD ["node", "dist/src/cli.js", "serve"]

FROM node:26.14.0-bookworm-slim AS fork-base
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git && rm -rf /var/lib/apt/lists/*

FROM fork-base AS fork-build
RUN apt-get update && apt-get install -y --no-install-recommends build-essential python3 && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12.26.0
COPY t3 ./t3
RUN pnpm --dir t3 install --ignore-scripts --frozen-lockfile && pnpm --dir t3 rebuild node-pty
RUN pnpm --dir t3 run build:quotient

FROM fork-base AS client
ENV NODE_ENV=production QUOTIENT_CONFIG=/app/quotient.yaml
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY --from=fork-build /app/t3 ./t3
CMD ["node", "dist/src/cli.js", "t3", "--fork-home", "/fork-state", "--url", "http://orchestrator:4317", "--host", "0.0.0.0", "--port", "4319", "--no-browser"]
