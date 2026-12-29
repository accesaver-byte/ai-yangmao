// Diagnostics are local only. Never attach these to the run result or its note.
export function localDiagnostic(error: unknown, content: string[] = []) {
  if (!(error instanceof TypeError)) return {};
  if (error.cause != null) {
    const code = (error.cause as { code?: unknown }).code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? { cause: code } : {};
  }
  const message = error.message.trim();
  if (
    !message ||
    /[\r\n<>]|https?:|bearer|authorization|cookie|secret|password|token|api.?key|sk-|[\w-]{32,}|网页正文/i.test(message)
  )
    return {};
  const prefix = Array.from(message).slice(0, 120).join('');
  if (content.some((text) => text && (text.includes(prefix) || (text.length >= 6 && prefix.includes(text))))) return {};
  return { message: prefix };
}
