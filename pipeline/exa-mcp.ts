export const EXA_MCP = 'https://mcp.exa.ai/mcp';

/** Exa may send a JSON response or a stream with progress events before the result. */
export function parseExaMcp(body: string) {
  let message: any;
  try {
    message = JSON.parse(body);
  } catch {
    const messages = body.split(/\r?\n\r?\n/).flatMap((block) => {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (!data) return [];
      try {
        return [JSON.parse(data)];
      } catch {
        return [];
      }
    });
    message = messages.find((x) => x?.result || x?.error);
  }
  const content = message?.result?.content;
  const text = Array.isArray(content)
    ? content
        .filter((c) => c?.type === 'text' && typeof c.text === 'string')
        .map((c) => c.text)
        .join('\n')
    : '';
  return {
    text,
    failed: !!message?.error || !!message?.result?.isError || !Array.isArray(content),
    limited: message?.error?.code === -32000 || /^You've hit Exa's free MCP rate limit/i.test(text.trimStart()),
  };
}
