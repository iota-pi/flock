import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import wasm from 'vite-plugin-wasm'

import { visualizer } from 'rollup-plugin-visualizer'
import { appVersionPlugin } from './src/site/appVersionPlugin'

/**
 * A built app gets its API from src/deployments.ts by hostname. On any other hostname it would use
 * VITE_VAULT_ENDPOINT, so a build that has one could talk to an unintended API (local values live in
 * .env.development, which only the dev server loads).
 *
 * This is a plugin so that it only runs in real builds. Knip loads this config as a development build,
 * which reads .env.development.
 */
function refuseFallbackEndpointPlugin(): Plugin {
  return {
    name: 'flock:refuse-fallback-endpoint',
    apply: 'build',
    configResolved({ env }) {
      if (env.VITE_VAULT_ENDPOINT) {
        throw new Error(
          `VITE_VAULT_ENDPOINT is set (${env.VITE_VAULT_ENDPOINT}) for a build. Builds must only use the APIs in src/deployments.ts.`,
        )
      }
    },
  }
}

export default defineConfig({
  base: '/',
  plugins: [
    refuseFallbackEndpointPlugin(),
    wasm(),
    react(),
    appVersionPlugin(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'service-worker.ts',
      injectManifest: {
        rollupFormat: 'es',
        // Must fit the Automerge wasm (4.7 MB in 3.6), which the app needs offline. The build fails if it does not.
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,wasm,woff2}'],
        // Only needed by some devices, or rarely: the service worker caches them on first use
        globIgnores: [
          'migrate/**',
          'assets/migrate-*.js',
          'assets/migrate.worker-*.js',
          'assets/zxcvbn-dictionaries-*.js',
        ],
      },
      // The app decides when a new version takes over (src/app/appUpdate.ts)
      registerType: 'prompt',
      manifest: {
        // What browsers already derived from start_url, set explicitly so installs keep their identity
        id: '/',
        short_name: 'Flock',
        name: 'Flock',
        description: 'A secure notebook to help you care for your flock',
        icons: [
          {
            src: '/android-chrome-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/android-chrome-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
          {
            src: '/maskable-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'maskable',
          },
        ],
        start_url: '.',
        display: 'standalone',
        // Launching the installed app focuses its open window (Chromium only). A new window would make
        // updates reload (and lock) more windows, and navigating the open one would reload it and lock
        // it, so the app routes the launch URL itself (src/app/AppInitializer.tsx).
        launch_handler: { client_mode: 'focus-existing' },
        theme_color: '#004d40',
        background_color: '#202020',
      },
    }),
    visualizer() as any,
  ],
  resolve: {
    tsconfigPaths: true,
  },
  server: {
    port: 3000,
  },
  optimizeDeps: {
    // Only imported from @vault/client's sync worker, which the dep scanner doesn't crawl.
    // Without this, discovery on first load triggers a full page reload.
    include: ['@automerge/automerge/slim', 'bs58check'],
  },
  build: {
    target: 'es2022',
    outDir: 'dist/app',
    // CI sends these to Sentry and keeps them out of what it deploys (.github/workflows/deploy.yml)
    sourcemap: true,
    rollupOptions: {
      // The migration app (src/migrate/) is a second page, served at /migrate/
      input: {
        main: 'index.html',
        migrate: 'migrate/index.html',
      },
      output: {
        manualChunks(id) {
          // Has to run before any chunk with schemas, so it goes with Zod
          if (id.includes('/src/app/zodConfig')) {
            return 'vendor-utils'
          }
          if (id.includes('node_modules')) {
            if (id.match(/react\/|react-dom\//)) {
              return 'vendor-react'
            }
            if (id.match(/@emotion\/react|@emotion\/styled/)) {
              return 'vendor-emotion'
            }
            if (id.match(/@mui\/lab/)) {
              return 'vendor-mui-lab'
            }
            if (id.match(/@mui\/material|@mui\/system/)) {
              return 'vendor-mui-core'
            }
            if (id.match(/@mui\/icons-material/)) {
              return 'vendor-icons'
            }
            // The date pickers are left to the default chunking, so they only load with the lazy views
            // that use them (see DateLocalization). A manual chunk would also take in their
            // dependencies, such as React and MUI, and so be needed by the first load.
            if (id.match(/date-fns/)) {
              return 'vendor-date-fns'
            }
            if (id.match(/@tanstack\/react-query/)) {
              return 'vendor-utils'
            }
            // Only the scorer: usePasswordStrength imports the (multi-MB) dictionaries lazily, and
            // pulling them in here would make every page that scores passwords wait for them
            if (id.match(/@zxcvbn-ts\/core/)) {
              return 'vendor-security'
            }
            // Named so the service worker can leave them out of the precache
            if (id.match(/@zxcvbn-ts\/language-/)) {
              return 'zxcvbn-dictionaries'
            }
            if (id.match(/lodash-es|zod|@trpc\//)) {
              return 'vendor-utils'
            }
          }
        },
      },
    },
  },
  worker: {
    format: 'es',
    plugins: () => [
      wasm(),
    ],
  },
})
