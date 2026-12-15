export function feedback(target: HTMLElement, text: string, error = false): void {
  target.classList.toggle('dialog-error', error);
  if (error) target.setAttribute('role', 'alert');
  else target.removeAttribute('role');
  target.setAttribute('aria-live', error ? 'assertive' : 'polite');
  if (target.textContent !== text) target.textContent = text;
}

export function pendingFeedback(target: HTMLElement, text: string): void {
  if (target.getAttribute('role') !== 'alert') feedback(target, text);
}
