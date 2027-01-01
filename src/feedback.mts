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

// Keep the original controls and event handlers in their form. A detail view
// has no stored open state and never expands its surrounding panel.
export function detailView(title: string, host = document.createElement('section')) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = title;
  button.setAttribute('aria-haspopup', 'dialog');
  const dialog = document.createElement('dialog');
  dialog.className = 'detail-view';
  const heading = document.createElement('h3');
  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = 'Close';
  close.onclick = () => dialog.close();
  const header = document.createElement('div');
  header.className = 'settings-title';
  header.append(heading);
  const footer = document.createElement('div');
  footer.className = 'dialog-footer';
  footer.append(close);
  const body = document.createElement('div');
  body.className = 'dialog-body';
  body.append(...host.childNodes);
  dialog.append(header, body, footer);
  host.append(button, dialog);
  button.onclick = () => {
    const roadmap = host.closest('#roadmap-panel');
    const context = [document.querySelector('#project-settings-heading')?.getAttribute('data-project'),
      roadmap?.querySelector('#roadmap-heading')?.textContent,
      roadmap?.querySelector('#roadmap-revision-label')?.textContent,
      host.closest('#product-release') && document.querySelector<HTMLSelectElement>('#roadmap-version')?.selectedOptions[0]?.text,
      button.textContent].filter(Boolean).join(' · ');
    heading.title = heading.textContent = context;
    dialog.setAttribute('aria-label', context);
    dialog.showModal();
    body.scrollTop = 0;
  };
  return { host, button, dialog, body };
}
