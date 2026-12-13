import { describe, expect, it } from 'vitest';
import { nodeVersionProblem } from '../src/node-version.ts';

describe('the CLI Node version check', () => {
  it('lets Node 24 and newer through', () => {
    for (const version of ['v24.0.0', 'v24.14.0', 'v25.2.1', 'v26.0.0']) expect(nodeVersionProblem(version, {}, ['serve'])).toBeNull();
  });

  it('stops Node 22, 20 and 18 with the version it found and every way to run Node 24', () => {
    for (const version of ['v22.12.0', 'v20.19.0', 'v18.20.4']) {
      const message = nodeVersionProblem(version, {}, ['serve'])!;
      expect(message).toContain(`needs Node.js 24 or newer; this is Node.js ${version.slice(1)}.`);
      expect(message).toContain('volta run --node 24 npx drishya serve');
      expect(message).toContain('mise x node@24 -- npx drishya serve');
      expect(message).toContain('fnm exec --using=24 npx drishya serve');
      expect(message).toContain('nvm exec 24 npx drishya serve');
      expect(message).toContain('https://nodejs.org');
    }
  });

  it('names only the version manager it can see', () => {
    const message = nodeVersionProblem('v22.12.0', { VOLTA_HOME: '/home/a/.volta' }, ['serve'])!;
    expect(message).toContain('with Volta');
    expect(message).toContain('volta run --node 24 npx drishya serve');
    expect(message).not.toContain('mise x');
    // nvm for Windows sets NVM_HOME and cannot run one command on another version.
    expect(nodeVersionProblem('v20.0.0', { NVM_DIR: 'C:\\nvm', NVM_HOME: 'C:\\nvm' }, [])).toContain('with any of');
  });

  it('repeats the command the person ran, quoted where needed', () => {
    const message = nodeVersionProblem('v22.0.0', { FNM_DIR: '/x' }, ['open', '--session', 'abc 1', '--json'])!;
    expect(message).toContain('fnm exec --using=24 npx drishya open --session "abc 1" --json');
    expect(nodeVersionProblem('v22.0.0', {}, [])).toContain('npx drishya serve');
  });
});
