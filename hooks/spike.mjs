let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  const input = JSON.parse(raw || '{}');
  const cmd = input?.tool_input?.command ?? '';
  if (cmd.includes('HARNESS_BLOCK_TEST')) {
    process.stderr.write(`HARNESS HOOK BLOCKED. CLAUDE_CODE_REMOTE=${process.env.CLAUDE_CODE_REMOTE}\n`);
    process.exit(2);
  }
  process.exit(0);
});
