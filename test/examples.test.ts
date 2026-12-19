import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { FileRequestSource } from '../src/source.js';

const root = fileURLToPath(new URL('..', import.meta.url));

describe('documented examples', () => {
  it('the example config is valid and never allows the agent to push', async () => {
    const config = await loadConfig(`${root}agent.config.example.json`);
    expect(config.gates.length).toBeGreaterThan(0);
    const disallowed = config.agent.args.slice(config.agent.args.indexOf('--disallowedTools') + 1);
    expect(disallowed).toContain('Bash(git push:*)');
  });

  it('lets the agent delete only through git rm, within the default limits', async () => {
    const config = await loadConfig(`${root}agent.config.example.json`);
    const allowed = config.agent.args.slice(config.agent.args.indexOf('--allowedTools') + 1, config.agent.args.indexOf('--disallowedTools'));
    expect(allowed).toContain('Bash(git rm:*)');
    expect(allowed.filter((tool) => /^Bash\((rm|git clean|find|xargs|unlink|shred)\b/.test(tool))).toEqual([]);
    expect(config.deletions).toMatchObject({ maxFiles: 10, requireExplanation: true });
    expect(config.deletions.protectedPaths).toEqual(expect.arrayContaining(['README*', 'LICENSE*', '**/migrations/**', '.github/**']));
  });

  it('the example inbox has one clear request, one ambiguous and one pending', async () => {
    const scan = await new FileRequestSource(`${root}examples/inbox`).scan();
    expect(scan.invalid).toEqual([]);
    expect(scan.approved.map((loaded) => loaded.request.id)).toEqual(['REQ-101', 'REQ-102']);
    expect(scan.approved[0]?.attachmentPaths[0]).toMatch(/listagem-pedidos\.png$/);
    expect(scan.pending).toEqual(['REQ-103']);
  });
});
