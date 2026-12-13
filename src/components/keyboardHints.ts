import { useEffect, useId } from "react";

/** Reuse the control's own help. No tab stops or document-wide name overrides. */
export function useKeyboardHints(enabled: boolean) {
  const id = useId();
  useEffect(() => {
    const tip = document.createElement("div");
    tip.id = id;
    tip.className = "keyboard-help";
    tip.setAttribute("role", "tooltip");
    let owner: HTMLElement | null = null;
    const dismiss = () => {
      tip.remove();
      if (!owner) return;
      const keep = owner.getAttribute("aria-describedby")?.split(/\s+/).filter(item => item && item !== id);
      if (keep?.length) owner.setAttribute("aria-describedby", keep.join(" "));
      else owner.removeAttribute("aria-describedby");
      owner = null;
    };
    const show = (control: HTMLElement, explicit: boolean) => {
      dismiss();
      const label = control.closest("label")?.querySelector(".field-label, .toggle__label")?.textContent;
      const constraints = control instanceof HTMLInputElement && /^(number|range)$/.test(control.type)
        ? [control.min && "min " + control.min, control.max && "max " + control.max, control.step && "step " + control.step]
          .filter(Boolean).join(", ") : "";
      const help = control.title || control.closest<HTMLElement>("[title]")?.title ||
        [label, constraints].filter(Boolean).join(" · ") || control.getAttribute("aria-label") || control.textContent;
      if (!help?.trim() || (!explicit && (!control.title || control.title === control.textContent?.trim()))) return;
      const box = control.getBoundingClientRect();
      if (!box.width || !box.height) return;
      owner = control;
      tip.textContent = help.trim();
      (control.closest("dialog[open]") ?? document.body).append(tip);
      control.setAttribute("aria-describedby", [control.getAttribute("aria-describedby"), id].filter(Boolean).join(" "));
      const rect = tip.getBoundingClientRect();
      const above = box.top - rect.height - 6;
      const below = box.bottom + 6;
      const top = below + rect.height + 8 <= innerHeight ? below : above;
      tip.style.left = Math.max(8, Math.min(box.left, innerWidth - rect.width - 8)) + "px";
      tip.style.top = Math.max(8, Math.min(top, innerHeight - rect.height - 8)) + "px";
    };
    const focus = (event: FocusEvent) => {
      if (enabled && event.target instanceof HTMLElement && event.target.matches(":focus-visible")) {
        show(event.target, false);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") dismiss();
      if (event.key !== "F1" || event.altKey || event.ctrlKey || event.metaKey ||
          !(event.target instanceof HTMLElement) || event.target === document.body) return;
      event.preventDefault();
      if (!event.repeat) show(event.target, true);
    };
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", dismiss);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("scroll", dismiss, true);
    document.addEventListener("keydown", key);
    window.addEventListener("resize", dismiss);
    window.addEventListener("blur", dismiss);
    return () => {
      dismiss();
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", dismiss);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("keydown", key);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("blur", dismiss);
    };
  }, [enabled, id]);
}
