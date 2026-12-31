import type { StateCreator } from 'zustand'
import { DEFAULT_FILTER_CRITERIA, type FilterCriterion } from '../../utils/customFilter'
import { getOnlineState } from '@vault/client'
import type { AppStore } from '../store'
import type { UpdateNotice } from '../../app/updateNotice'

export interface UIState {
  activeRequests: number
  appUpdateReady: boolean
  /** The user chose to update later, so the prompt stays hidden (Settings still offers it) */
  appUpdateDismissed: boolean
  /**
   * The update can't be applied from here for now, as this window is locked or displaced and another
   * one is active, which taking the update would interrupt (see src/app/appUpdate.ts)
   */
  appUpdateHeld: boolean
  /** The page is about to reload into a new version, and may be locking first */
  appUpdateApplying: boolean
  /** What to say about the update this page has just come back from, until that's been shown */
  appUpdateNotice: UpdateNotice | null
  darkMode: boolean | null
  /**
   * Whether the delete account dialog is open. It lives in the store, and the dialog in App, because
   * deleting stops sync, which replaces the page (and anything mounted in it) with a spinner.
   */
  deleteAccountOpen: boolean
  filters: FilterCriterion[]
  justCreatedAccount: boolean
  /** The page to open from a prayer reminder that came while Flock was focused, until it's dismissed */
  prayerReminderTarget: string | null
  showArchived: boolean
}

type SetUiPayload = Partial<UIState>

export interface UiSlice extends UIState {
  setAppUpdateReady: (ready: boolean) => void
  setAppUpdateHeld: (held: boolean) => void
  dismissAppUpdate: () => void
  setUi: (payload: SetUiPayload) => void
  startRequest: () => void
  finishRequest: (error?: string) => void
}

/** Whether a new version is ready and can be applied from this window */
export function isAppUpdateAvailable(state: UIState): boolean {
  return state.appUpdateReady && !state.appUpdateHeld
}

/** Whether to prompt for the update, which stops once the user has put it off */
export function isAppUpdatePromptOpen(state: UIState): boolean {
  return isAppUpdateAvailable(state) && !state.appUpdateDismissed
}

const initialUiState: UIState = {
  activeRequests: 0,
  appUpdateReady: false,
  appUpdateDismissed: false,
  appUpdateHeld: false,
  appUpdateApplying: false,
  appUpdateNotice: null,
  darkMode: null,
  deleteAccountOpen: false,
  filters: DEFAULT_FILTER_CRITERIA,
  justCreatedAccount: false,
  prayerReminderTarget: null,
  showArchived: false,
}

export const createUiSlice: StateCreator<
  AppStore,
  [],
  [],
  UiSlice
> = (set, get) => ({
  ...initialUiState,
  // A newer version prompts again, even if the user put off the last one
  setAppUpdateReady: ready => set({ appUpdateReady: ready, appUpdateDismissed: false }),
  setAppUpdateHeld: held => set({ appUpdateHeld: held }),
  dismissAppUpdate: () => set({ appUpdateDismissed: true }),
  setUi: payload => {
    set(() => ({ ...payload }))
  },
  startRequest: () => {
    set(state => ({
      activeRequests: state.activeRequests + 1,
    }))
  },
  finishRequest: error => {
    set(state => ({
      activeRequests: Math.max(0, state.activeRequests - 1),
    }))

    if (error && getOnlineState()) {
      get().setMessage({
        severity: 'error',
        message: error,
      })
    }
  },
})
