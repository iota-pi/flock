import type { StateCreator } from 'zustand'
import type { AlertColor } from '@mui/material/Alert'
import type { AppStore } from '../store'

interface ToastAction {
  label: string
  onClick: () => void
}

export interface BaseToastMessage {
  severity?: AlertColor
  message: string
  /** A button that answers the message, such as Undo. Each message with one is shown afresh. */
  action?: ToastAction
}

type ToastMessage = BaseToastMessage & Required<Pick<BaseToastMessage, 'severity'>>

export interface ToastSlice {
  message: ToastMessage | null
  setMessage: (payload: BaseToastMessage) => void
  clearMessage: () => void
}

export const createToastSlice: StateCreator<
  AppStore,
  [],
  [],
  ToastSlice
> = set => ({
  message: null,
  setMessage: payload => {
    set(() => ({
      message: {
        severity: payload.severity || 'success',
        message: payload.message,
        action: payload.action,
      },
    }))
  },
  clearMessage: () => {
    set(() => ({ message: null }))
  },
})
