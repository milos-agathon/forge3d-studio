import { useEffect, useRef } from "react";

export type Decision = "save" | "discard" | "cancel";

export function UnsavedDialog({ name, action, respond }: {
  name: string; action: string; respond: (decision: Decision) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} className="forge-dialog confirm-project" aria-labelledby="confirm-title"
    onCancel={e => { e.preventDefault(); respond("cancel"); }}>
    <h2 id="confirm-title">Save changes to “{name}”?</h2>
    <p>Save your edits before you {action}. Discarding changes will lose unsaved work.</p>
    <div className="confirm-project__actions">
      <button type="button" className="button" autoFocus onClick={() => respond("cancel")}>Cancel</button>
      <button type="button" className="button" onClick={() => respond("discard")}>Discard</button>
      <button type="button" className="button button--primary" onClick={() => respond("save")}>Save and continue</button>
    </div>
  </dialog>;
}
