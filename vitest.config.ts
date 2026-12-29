import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const r = (p: string): string => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@pobuddy/protocol': r('./packages/protocol/src/index.ts'),
      '@pobuddy/mysql': r('./packages/mysql/src/index.ts'),
      '@pobuddy/session-store': r('./packages/session-store/src/index.ts'),
      '@pobuddy/workspaces': r('./packages/workspaces/src/index.ts'),
      '@pobuddy/attachments': r('./packages/attachments/src/index.ts'),
      '@pobuddy/durable-task': r('./packages/durable-task/src/index.ts'),
      '@pobuddy/exec-host': r('./packages/exec-host/src/index.ts'),
      '@pobuddy/artifact-store': r('./packages/artifact-store/src/index.ts'),
      '@pobuddy/office-compiler': r('./packages/office-compiler/src/index.ts'),
      '@pobuddy/dsh-kernel': r('./packages/dsh-kernel/src/index.ts'),
      '@pobuddy/governance/quota': r('./packages/governance/src/quota.ts'),
      '@pobuddy/governance': r('./packages/governance/src/index.ts'),
      '@pobuddy/client-app': r('./packages/client-app/src/index.ts'),
      '@pobuddy/test-support': r('./packages/test-support/src/index.ts'),
      '@pobuddy/model-gateway': r('./apps/model-gateway/src/index.ts'),
      '@pobuddy/control-plane': r('./apps/control-plane/src/index.ts'),
    },
  },
  test: {
    include: [
      'packages/*/src/**/*.test.ts',
      'packages/*/src/**/*.test.js',
      'apps/*/src/**/*.test.ts',
      'apps/*/src/**/*.test.js',
      'tests/**/*.test.ts',
    ],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
  },
})
