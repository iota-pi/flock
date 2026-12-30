// Registers the Trusted Types policy before any module reaches a sink
import './app/trustedTypes'
// Stops Zod trying `new Function`, which the CSP forbids
import './app/zodConfig'
// Configures the vault before any other module can use it
import './app/vault/setup'
import './fonts'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { initAppSentry } from './app/sentry'
// eslint-disable-next-line import-x/no-unresolved
import { registerSW } from 'virtual:pwa-register'
import { registerAppUpdates } from './app/appUpdate'
import { lockVault } from './app/vault/session'
import { isCypress } from './app/vault/cypress'
import { hasApiAuthToken } from '@vault/client'
import { createLogger } from 'src/utils/logger'
import ThemedApp from './ThemedApp'

const log = createLogger('App')

initAppSentry({ app: 'main' })

function initializeApp() {
  try {
    const rootElement = document.getElementById('root')!
    const root = createRoot(rootElement)
    root.render(
      <StrictMode>
        <ThemedApp />
      </StrictMode>,
    )

    registerAppUpdates(registerSW, { lockBeforeReload: lockVault })

    if (isCypress) {
      window.hasApiAuthToken = hasApiAuthToken
      window.vault = import('@vault/client')
      window.mutations = import('./features/items/mutations/itemMutations')
      window.syncBridge = import('./app/vault/syncBridge').then(mod => mod.SyncBridge)
    }
  } catch (error) {
    log.error('Failed to initialize application core:', error)
    const rootElement = document.getElementById('root')
    if (rootElement) {
      rootElement.innerText = 'Failed to initialize application core. Please refresh the page.'
    }
  }
}

initializeApp()
