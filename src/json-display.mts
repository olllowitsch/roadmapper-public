// Validate the grammar, then change whitespace only. Re-serializing the
// parsed value would round large numbers and discard duplicate object keys.
export function formatJson(text: string): string | DocumentFragment {
  if (!/^[\t\n\r ]*[[{]/.test(text)) return text;
  try { JSON.parse(text); } catch { return text; }
  let depth = 0;
  let previous = '';
  let formatted = '';
  let expanded: DocumentFragment | undefined;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    const closing = token === ']' || token === '}';
    const opening = previous === '[' || previous === '{';
    if (closing) depth--;
    if ((closing && !opening) || (!closing && opening) || previous === ',') {
      // Very deep nesting can expand a small result to gigabytes of spaces.
      // Keep the same two monospace columns per level using visual indentation.
      if (expanded || depth > 256 || formatted.length > 8 * 1024 * 1024) {
        expanded ??= document.createDocumentFragment();
        const indent = document.createElement('span');
        indent.style.paddingInlineStart = (depth * 2) + 'ch';
        expanded.append(formatted, '\n', indent);
        formatted = '';
      } else {
        formatted += '\n' + '  '.repeat(depth);
      }
    }
    formatted += token === ':' ? ': ' : token;
    if (token === '[' || token === '{') depth++;
    previous = token;
  }
  expanded?.append(formatted);
  return expanded ?? formatted;
}

export function jsonDisplay(view: HTMLElement, toolbar: HTMLElement) {
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy original';
  copy.hidden = true;
  toolbar.append(copy);
  let original: string | undefined;
  let suffix = '';
  let presentationKey: string | undefined;
  copy.addEventListener('click', async () => {
    if (original === undefined) return;
    try { await navigator.clipboard.writeText(original); }
    catch { window.alert('Cannot copy the original text. Check clipboard permissions.'); }
  });
  return (value: string, notice = '', presentation?: { key: string; render: () => HTMLElement }) => {
    if (original === value && suffix === notice && presentationKey === presentation?.key && view.hasChildNodes()) return;
    original = value;
    suffix = notice;
    presentationKey = presentation?.key;
    if (presentation) {
      copy.hidden = false;
      view.replaceChildren(presentation.render(), notice);
      return;
    }
    const formatted = formatJson(value);
    copy.hidden = formatted === value && !notice;
    if (typeof formatted !== 'string') view.replaceChildren(formatted, notice);
    else if (view.textContent !== formatted + notice) view.textContent = formatted + notice;
  };
}
