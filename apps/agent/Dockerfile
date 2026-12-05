FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS web
COPY --from=oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /web
COPY web/package.json web/bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY web ./
RUN NEXT_TELEMETRY_DISABLED=1 bun run build

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
WORKDIR /agent
COPY agent/package.json agent/bun.lock ./
RUN --mount=from=web,source=/usr/local/bin/bun,target=/usr/local/bin/bun bun install --frozen-lockfile --ignore-scripts --production
COPY agent/src ./src
COPY --from=web /web/out ./web
USER node
CMD ["node", "src/main.ts"]
