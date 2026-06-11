// Smoke test for splitForDiscord. Run: npx tsx test/discord-format.smoke.ts
import assert from 'node:assert';
import { splitForDiscord, SplitResult } from '../src/discord-format.js';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  ok - ${name}`);
}

const countFences = (s: string) => (s.match(/```/g) || []).length;
const asChunks = (r: SplitResult): string[] => {
  assert.strictEqual(r.mode, 'chunks', 'expected chunks mode');
  return (r as { mode: 'chunks'; parts: string[] }).parts;
};

// (c) plain short input -> single chunk, unchanged
check('short input is a single chunk', () => {
  const r = splitForDiscord('hello world', { maxLen: 1900, fileThreshold: 6000 });
  const parts = asChunks(r);
  assert.strictEqual(parts.length, 1);
  assert.strictEqual(parts[0], 'hello world');
});

// (b) over fileThreshold -> file
check('over-threshold input becomes a file', () => {
  const big = 'x'.repeat(7000);
  const r = splitForDiscord(big, { maxLen: 1900, fileThreshold: 6000 });
  assert.strictEqual(r.mode, 'file');
  assert.strictEqual((r as { mode: 'file'; content: string }).content, big);
});

// (a) fence-spanning input -> never split inside a fence; every part balanced + within maxLen
check('code fence is preserved across boundaries', () => {
  const body = Array.from({ length: 30 }, (_, i) => `code line number ${i}`).join('\n');
  const content = `intro text\n\`\`\`python\n${body}\n\`\`\`\ntrailing text`;
  const maxLen = 60;
  const parts = asChunks(splitForDiscord(content, { maxLen, fileThreshold: 100000 }));
  assert.ok(parts.length > 1, 'expected multiple parts');
  for (const p of parts) {
    assert.ok(p.length <= maxLen, `part exceeds maxLen (${p.length} > ${maxLen}): ${JSON.stringify(p)}`);
    assert.strictEqual(countFences(p) % 2, 0, `unbalanced fence in part: ${JSON.stringify(p)}`);
  }
  // Reopened fences must carry the language tag.
  const reopened = parts.filter((p) => p.startsWith('```python'));
  assert.ok(reopened.length >= 1, 'expected a reopened ```python fence');
});

// (d) single line longer than maxLen -> hard-split, every part within maxLen, lossless
check('oversized single line hard-splits losslessly', () => {
  const line = 'a'.repeat(500);
  const maxLen = 80;
  const parts = asChunks(splitForDiscord(line, { maxLen, fileThreshold: 100000 }));
  assert.ok(parts.length >= Math.ceil(500 / maxLen), 'expected enough parts');
  for (const p of parts) {
    assert.ok(p.length <= maxLen, `part exceeds maxLen: ${p.length}`);
  }
  assert.strictEqual(parts.join(''), line, 'hard-split must be lossless for fence-free text');
});

console.log(`\n${passed}/4 splitForDiscord smoke checks passed.`);
