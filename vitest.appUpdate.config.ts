import { defineConfig } from 'vitest/config'

// Kept apart from `yarn test`, as it needs a production build and Chrome (e2e/app-update/)
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['e2e/app-update/**/*.e2e.ts'],
    testTimeout: 30_000,
    // Chrome can take over ten seconds (the default) to close on a busy machine
    hookTimeout: 30_000,
    expect: { poll: { timeout: 15_000 } },
  },
})
