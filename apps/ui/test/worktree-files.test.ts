import {describe,it,expect} from 'vitest';
import {currentWorkspacePath} from '../src/lib/worktree-files.ts';

const roots=[{root:'C:\\repo',prefix:'worktree-main'},{root:'C:\\agents\\worker',prefix:'worktree-child'}];

describe('current reading of a captured path',()=>{
  it('keeps exact main-root current reading inside its existing approval boundary',()=>{
    expect(currentWorkspacePath('worktree-main/src/a.ts',roots,'c:/repo')).toBe('src/a.ts');
    expect(currentWorkspacePath('worktree-child/src/a.ts',roots,'C:/repo')).toBeUndefined();
    expect(currentWorkspacePath('worktree-main/src/a.ts',roots,undefined)).toBeUndefined();
    expect(currentWorkspacePath('src/a.ts',roots,'C:/repo')).toBe('src/a.ts');
  });
  it('maps a local file URL alias of the main root to the same current file',()=>{
    const alias={root:'C:/repo',recordedRoot:'file:///C:/repo',prefix:'worktree-url'};
    expect(currentWorkspacePath('worktree-url/a.ts',[alias],'C:/repo')).toBe('a.ts');
  });
});
