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

FROM base AS spawner
RUN apt-get update && apt-get install -y --no-install-recommends docker.io && rm -rf /var/lib/apt/lists/*
CMD ["node", "dist/src/cli.js", "spawner"]

FROM base AS orchestrator
COPY --from=build /app/quotient-session /usr/local/bin/quotient-session
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* && npm install -g @anthropic-ai/claude-code@2.1.337 && mkdir -p /data/quotient /projects /sessions && chmod 0711 /sessions && chmod 0755 /usr/local/bin/quotient-session
ENV HOME=/home/node
CMD ["node", "dist/src/cli.js", "serve"]
