// Focus going back to the button that opened a dialog or menu: with the focus ring only when the dialog was used with
// the keyboard. Chrome shows the ring for any focus moved by code, so after a click on Close the opener looked bigger
// than the buttons beside it.
let keyboard = false;
if (typeof window !== "undefined") {
  window.addEventListener("keydown", (e) => { if (!e.metaKey && !e.ctrlKey && !e.altKey) keyboard = true; }, true);
  window.addEventListener("pointerdown", () => { keyboard = false; }, true);
}

export function restoreFocus(el: HTMLElement | null | undefined) {
  el?.focus({ focusVisible: keyboard } as FocusOptions);
}
