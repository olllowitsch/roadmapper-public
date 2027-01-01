// Credential issuance and file downloads are absent from dispatch. Also guard
// against accidentally returning authentication fields or labelled secrets in
// free-form project text and job output. Token usage counters remain visible.
const sensitive = /(?:password|passwd|authorization|cookie|secret|(?:api|private)[_-]?key|token)(?:[_-](?:digest|sha256|hash))?$/i;
export function operatorText(value: string) {
  return value
    .replace(/\bBearer\s+[\w.+/=-]+/gi, 'Bearer [redacted]')
    .replace(/((?:\b|_)(?:password|passwd|token|secret|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|__Host-roadmapper)["']?[ \t]*[:=][ \t]*)(?:"[^"\n]*"|'[^'\n]*'|[^\n,;]+)/gi, '$1[redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/\bsk-[a-zA-Z0-9_-]{16,}/g, '[redacted]');
}

export function operatorJson(data: unknown) {
  return JSON.stringify(data, function (key, value) {
    if ((sensitive.test(key) && key !== 'operator_authorization') ||
        (key === 'content' && this.encoding === 'base64')) return '[redacted]';
    return typeof value === 'string' ? operatorText(value) : value;
  });
}
