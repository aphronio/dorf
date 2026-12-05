FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
WORKDIR /gate
COPY package.json bun.lock ./
RUN --mount=from=oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643,source=/usr/local/bin/bun,target=/usr/local/bin/bun bun install --frozen-lockfile --ignore-scripts --production
ARG SUBSTRATE_VERSION
ADD --chmod=644 https://raw.githubusercontent.com/agent-substrate/substrate/${SUBSTRATE_VERSION}/api/ateapi/v1/ateapi.proto ./
COPY ateapi.ts gate.ts ./
USER node
CMD ["node", "gate.ts"]
