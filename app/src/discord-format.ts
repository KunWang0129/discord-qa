// Pure helper: split agent output for Discord's 2000-char message cap.
//
// Contract:
//   splitForDiscord(content, { maxLen = 1900, fileThreshold = 6000 })
//     -> { mode: 'chunks', parts: string[] }   // every part.length <= maxLen
//      | { mode: 'file', content: string }      // content was too large to chunk
//
// Rules:
//   - content.length > fileThreshold            -> send as a file
//   - otherwise split into ordered parts, preferring newline boundaries
//   - never split inside a ``` code fence: when a fence would span a part
//     boundary, close it (```), then reopen it (with its language tag) at the
//     start of the next part
//   - a single line/fence longer than maxLen is hard-split at maxLen so no part
//     can ever exceed the limit

export interface SplitOptions {
  maxLen?: number;
  fileThreshold?: number;
}

export type SplitResult =
  | { mode: 'chunks'; parts: string[] }
  | { mode: 'file'; content: string };

const FENCE = '```';

export function splitForDiscord(content: string, opts: SplitOptions = {}): SplitResult {
  const maxLen = opts.maxLen ?? 1900;
  const fileThreshold = opts.fileThreshold ?? 6000;

  if (content.length > fileThreshold) {
    return { mode: 'file', content };
  }
  if (content.length <= maxLen) {
    return { mode: 'chunks', parts: [content] };
  }

  const parts: string[] = [];
  let fenceHeader: string | null = null; // the opening fence line while inside a fence
  let current = '';

  // Room to reserve for a closing fence ("\n```") when we may split mid-fence.
  const reserve = () => (fenceHeader ? FENCE.length + 1 : 0);
  const seedLen = () => (fenceHeader ? fenceHeader.length + 1 : 0);
  const sep = () => (current.length && !current.endsWith('\n') ? '\n' : '');

  // Close the current part (adding a fence terminator if mid-fence) and reseed
  // the next part with the reopened fence header.
  const flush = () => {
    let chunk = current;
    if (fenceHeader) {
      if (chunk.length && !chunk.endsWith('\n')) chunk += '\n';
      chunk += FENCE;
    }
    if (chunk.length) parts.push(chunk);
    current = fenceHeader ? fenceHeader + '\n' : '';
  };

  const appendLine = (line: string) => {
    if (current.length + sep().length + line.length + reserve() <= maxLen) {
      current += sep() + line;
      return;
    }
    // Doesn't fit. Flush the accumulated content first, then retry on a fresh part.
    if (current.length > seedLen()) {
      flush();
      if (current.length + sep().length + line.length + reserve() <= maxLen) {
        current += sep() + line;
        return;
      }
    }
    // Still too long even alone -> hard-split at maxLen.
    let rest = line;
    while (rest.length) {
      const room = maxLen - current.length - sep().length - reserve();
      const take = Math.min(rest.length, Math.max(1, room));
      current += sep() + rest.slice(0, take);
      rest = rest.slice(take);
      if (rest.length) flush();
    }
  };

  for (const line of content.split('\n')) {
    const isFence = line.trimStart().startsWith(FENCE);
    appendLine(line);
    if (isFence) {
      fenceHeader = fenceHeader ? null : line; // toggle in/out of a fence
    }
  }

  if (current.length > seedLen()) flush();

  return { mode: 'chunks', parts };
}
