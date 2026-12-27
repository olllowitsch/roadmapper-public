// A deliberately small Markdown dialect. Never interpret HTML or load embedded resources.
function inline(parent: HTMLElement, line: string): void {
  let offset = 0;
  for (const match of line.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|\[([^\[\]]+)\]\((https?:\/\/[^\s)]+)\)/gi)) {
    parent.append(line.slice(offset, match.index));
    const [, code, bold, emphasis, label, url] = match;
    const element = document.createElement(code ? 'code' : bold ? 'strong' : emphasis ? 'em' : 'a');
    element.textContent = code ?? bold ?? emphasis ?? label;
    if (element instanceof HTMLAnchorElement) {
      element.href = url;
      element.rel = 'noreferrer';
    }
    parent.append(element);
    offset = match.index + match[0].length;
  }
  parent.append(line.slice(offset));
}

export function renderDefinition(target: HTMLElement, source: string): void {
  const fragment = document.createDocumentFragment();
  let block: HTMLElement | undefined;
  let fence: string | undefined;
  const code: string[] = [];
  function flushCode() {
    const pre = document.createElement('pre');
    pre.textContent = code.join('\n');
    fragment.append(pre);
    code.length = 0;
    fence = undefined;
  }
  for (const line of source.split(/\r\n?|\n/)) {
    if (fence) {
      if (line.trim() === fence) flushCode();
      else code.push(line);
      continue;
    }
    fence = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence || !line.trim()) { block = undefined; continue; }
    const match = line.match(/^\s*(#{1,6}|[-+*]|\d{1,9}\.|>)\s+(.*)$/);
    const marker = match?.[1] ?? '';
    const tag = !marker ? 'p' : marker.startsWith('#') ? 'h' + Math.min(6, marker.length + 2)
      : marker === '>' ? 'blockquote' : marker.endsWith('.') ? 'ol' : 'ul';
    if (block?.localName !== tag || tag.startsWith('h')) {
      block = document.createElement(tag);
      fragment.append(block);
    }
    let item = block;
    if (tag === 'ol' || tag === 'ul') {
      item = document.createElement('li');
      if (tag === 'ol') item.setAttribute('value', marker.slice(0, -1));
      block.append(item);
    } else if (item.hasChildNodes()) item.append(document.createElement('br'));
    inline(item, match?.[2] ?? line);
  }
  if (fence) flushCode();
  target.replaceChildren(fragment);
}

// Older engines need a new measurement on input, panel resize and tab reveal.
export function growWithContent(field: HTMLTextAreaElement) {
  if (CSS.supports('field-sizing', 'content')) return () => {};
  let width = 0;
  function fit() {
    if (!field.clientWidth) return;
    field.style.height = 'auto';
    field.style.height = field.scrollHeight + field.offsetHeight - field.clientHeight + 'px';
  }
  field.addEventListener('input', fit);
  new ResizeObserver(() => {
    if (width === field.clientWidth) return;
    width = field.clientWidth;
    fit();
  }).observe(field);
  return fit;
}

// Keep the original form control as the sole source of truth, including unsaved edits.
export function definitionView(field: HTMLTextAreaElement) {
  const fit = growWithContent(field);
  let renderedSource: string | undefined;
  const preview = document.createElement('div');
  preview.className = 'definition-markdown';
  preview.id = field.id + '-preview';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'definition-toggle';
  toggle.setAttribute('aria-controls', field.id + ' ' + preview.id);
  field.before(toggle, preview);
  function display(rendered: boolean) {
    field.hidden = rendered;
    preview.hidden = !rendered;
    toggle.textContent = rendered ? (field.readOnly ? 'Source' : 'Edit Markdown') : 'Preview';
    if (!rendered) fit();
    else if (renderedSource !== field.value) {
      renderDefinition(preview, field.value);
      renderedSource = field.value;
    }
  }
  toggle.addEventListener('click', () => {
    display(!field.hidden);
    if (!field.hidden) field.focus();
  });
  return (reset: boolean) => {
    if (reset) display(!!field.value && (field.readOnly || /[\n*`]|^\s*(?:#|>|[-+]|\d+\.)\s|\]\(/.test(field.value)));
    else display(field.hidden);
  };
}
