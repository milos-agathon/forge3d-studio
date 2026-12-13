import { useLayoutEffect, useRef, type KeyboardEvent, type ReactNode } from "react";

/** WebView2 can hand focus back to its native host at either end of a
 * modal. Keep both tab directions inside the currently visible dialog. */
export function cycleDialog(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.ctrlKey || event.altKey || event.metaKey) return;
  const dialog = event.currentTarget;
  const available = [...dialog.querySelectorAll<HTMLElement>(
    'button, input, select, textarea, a[href], summary, [tabindex]',
  )].filter(element => element.closest("dialog[open]") === dialog && element.tabIndex >= 0 &&
    !element.matches(":disabled") && element.getClientRects().length &&
    getComputedStyle(element).visibility === "visible");
  if (!available.length) return;
  const current = available.findIndex(control => control === document.activeElement);
  if (current >= 0 && current !== (event.shiftKey ? 0 : available.length - 1)) return;
  event.preventDefault();
  event.stopPropagation();
  available[event.shiftKey ? available.length - 1 : 0].focus();
}

/** Place nested dialogs in the browser's modal stack so keyboard focus,
 * Escape and assistive technology follow the innermost open dialog. */
export function ModalBackdrop({ agentId, label, close, returnTo, children }: {
  agentId: string;
  label: string;
  close(): void;
  returnTo: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      queueMicrotask(() => {
        if (document.activeElement && document.activeElement !== document.body) return;
        const target = previous instanceof HTMLElement && previous.isConnected && previous !== document.body
          ? previous : document.querySelector<HTMLElement>(`[data-agent-id="${CSS.escape(returnTo)}"]`);
        target?.focus();
      });
    };
  }, [returnTo]);
  return (
    <dialog ref={ref} data-agent-id={agentId} className="modal-backdrop" role="dialog"
      aria-modal="true" aria-label={label}
      onKeyDown={event => {
        if (event.key === "Tab") {
          if ((event.target as Element).closest("dialog[open]") === event.currentTarget) cycleDialog(event);
          return;
        }
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
        // A WebView can consume the platform close request after a shortcut.
        // Handle the physical key while focus still belongs to this dialog.
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onCancel={event => {
        // React forwards cancel to ancestor dialogs. Escape belongs to the top one.
        event.stopPropagation();
        event.preventDefault();
        close();
      }}
      onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
      {children}
    </dialog>
  );
}
