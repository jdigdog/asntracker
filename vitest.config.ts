import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      'packages/contracts',
      'packages/storage',
      'packages/providers',
      'apps/worker',
      'apps/ui',
      {
        test: {
          name: 'guardrails',
          include: ['tests/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
  },
});
