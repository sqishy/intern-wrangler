import { describe, expect, it } from 'vitest';
import { insertImgTags, removeImgTag } from '../src/renderer/imgTags';

describe('image tags in the question box', () => {
  it('puts the tag at the caret, spaced from the words around it', () => {
    expect(insertImgTags('this one is wrong', 8, 8, 1, 1)).toEqual({ text: 'this one [img1] is wrong', caret: 15 });
    expect(insertImgTags('look at', 7, 7, 2, 1)).toEqual({ text: 'look at [img2] ', caret: 15 });
    expect(insertImgTags('', 0, 0, 1, 2)).toEqual({ text: '[img1] [img2] ', caret: 14 });
  });
  it('replaces the selection', () => {
    expect(insertImgTags('see THIS here', 4, 8, 1, 1).text).toBe('see [img1] here');
  });
  it('removes a tag and renumbers the later ones', () => {
    expect(removeImgTag('a [img1] b [img2] c [img3]', 2)).toBe('a [img1] b c [img2]');
    expect(removeImgTag('[img1] only', 1)).toBe(' only');
  });
});
