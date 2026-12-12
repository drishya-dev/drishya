import { describe, expect, it } from 'vitest';
import { antigravityRequest } from '../src/antigravity-request.ts';

const meta = '<ADDITIONAL_METADATA>\nThe current local time is 2026-11-13.\nOpen documents: none\n</ADDITIONAL_METADATA>';

describe('Antigravity request envelope', () => {
  it('takes the request out of the shape real sessions record, with the formatting line breaks removed', () => {
    expect(antigravityRequest(`<USER_REQUEST>\nFix the <source> tag\n</USER_REQUEST>\n${meta}`)).toBe('Fix the <source> tag');
    expect(antigravityRequest(`<USER_REQUEST>\nA\n</USER_REQUEST>\n${meta}\n<USER_SETTINGS_CHANGE>\nmode changed\n</USER_SETTINGS_CHANGE>`)).toBe('A');
    expect(antigravityRequest(`<USER_REQUEST>\nA\n</USER_REQUEST>\r\n${meta}\r\n<SKILL>\nname\n</SKILL>\r\n`)).toBe('A');
  });
  it('keeps the person\'s own line breaks and indentation', () => {
    expect(antigravityRequest(`<USER_REQUEST>\nline one\n\n  line three\n</USER_REQUEST>\n${meta}`)).toBe('line one\n\n  line three');
  });
  it('still accepts a request that is the whole record', () => {
    expect(antigravityRequest('<USER_REQUEST>Just this</USER_REQUEST>')).toBe('Just this');
    expect(antigravityRequest('<USER_REQUEST><USER_REQUEST>Inner literal</USER_REQUEST></USER_REQUEST>')).toBe('<USER_REQUEST>Inner literal</USER_REQUEST>');
  });
  it.each([
    ['an unknown tag after the request', '<USER_REQUEST>A</USER_REQUEST>\n<ordinary>Keep</ordinary>'],
    ['prose after the request', '<USER_REQUEST>A</USER_REQUEST> and a literal suffix'],
    ['a companion block that never closes', '<USER_REQUEST>A</USER_REQUEST>\n<ADDITIONAL_METADATA>\nclipped'],
    ['a second request', '<USER_REQUEST>A</USER_REQUEST>\n<USER_REQUEST>B</USER_REQUEST>'],
    ['a companion block before the request', `${meta}\n<USER_REQUEST>A</USER_REQUEST>`],
    ['an unclosed request', `<USER_REQUEST>\nA\n${meta}`],
    ['a tag with an attribute', '<USER_REQUEST>A</USER_REQUEST>\n<ADDITIONAL_METADATA id="x">m</ADDITIONAL_METADATA>'],
  ])('leaves %s literal', (_name, text) => {
    expect(antigravityRequest(text)).toBeUndefined();
  });
  it('stays linear on a large companion block', () => {
    const started = Date.now();
    expect(antigravityRequest(`<USER_REQUEST>\nA\n</USER_REQUEST>\n<ADDITIONAL_METADATA>${'x</SKILL> '.repeat(200000)}</ADDITIONAL_METADATA>`)).toBe('A');
    expect(antigravityRequest(`<USER_REQUEST>\nA\n</USER_REQUEST>\n<ADDITIONAL_METADATA>${'x</ADDITIONAL_METADATA> '.repeat(200000)}`)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
