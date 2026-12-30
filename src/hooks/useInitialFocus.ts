import { type RefObject, useEffect, useRef } from 'react'

/**
 * Focuses an element once, when the component mounts with `enabled` set. Use it only where the user
 * has just asked for something whose first step is this field, such as naming a new item.
 *
 * If focus would be lost when the component unmounts, it goes back to where it came from. Modals do
 * this themselves, but a docked drawer doesn't.
 */
export function useInitialFocus(ref: RefObject<HTMLElement | null>, enabled: boolean) {
  const enabledOnMountRef = useRef(enabled)

  useEffect(
    () => {
      if (!enabledOnMountRef.current) return

      const previous = document.activeElement
      // A drawer may still be sliding in, and scrolling to the field would disrupt that
      ref.current?.focus({ preventScroll: true })

      return () => {
        const focusLost = !document.activeElement || document.activeElement === document.body
        if (focusLost && previous instanceof HTMLElement && previous.isConnected) {
          previous.focus({ preventScroll: true })
        }
      }
    },
    [ref],
  )
}
