# syntax=docker/dockerfile:1.7

# 单镜像承载两个 server 侧节点：控制面（control-plane）与模型网关（model-gateway）。
# 两者共用 workspace 依赖，用 compose 的 command 区分入口。
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    NODE_ENV=production
RUN corepack enable \
 && corepack prepare pnpm@12.6.0 --activate
WORKDIR /app

FROM base AS build
ENV NODE_ENV=development
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json tsconfig.json vitest.config.ts ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/mysql/package.json packages/mysql/
COPY packages/session-store/package.json packages/session-store/
COPY packages/durable-task/package.json packages/durable-task/
COPY packages/exec-host/package.json packages/exec-host/
COPY packages/artifact-store/package.json packages/artifact-store/
COPY packages/dsh-kernel/package.json packages/dsh-kernel/
COPY packages/governance/package.json packages/governance/
COPY packages/client-app/package.json packages/client-app/
COPY packages/workspaces/package.json packages/workspaces/
COPY packages/attachments/package.json packages/attachments/
COPY packages/test-support/package.json packages/test-support/
COPY apps/control-plane/package.json apps/control-plane/
COPY apps/model-gateway/package.json apps/model-gateway/
COPY apps/desktop/package.json apps/desktop/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm typecheck

FROM base AS runtime
WORKDIR /app
COPY --from=build /app /app
# 会话内核的 jsonl 目录与治理密钥文件都落在 /data（命名卷）。
RUN mkdir -p /data && chown node:node /data
USER node
ENV POBUDDY_DATA_DIR=/data
EXPOSE 8787 8788
CMD ["node", "--import", "tsx", "apps/control-plane/src/index.ts"]
