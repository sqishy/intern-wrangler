// The [img1] [img2] tags the question box puts in the text where an image was pasted (the user's ask, 2026-12-05), so the text says
// which image is meant. The tag number is the image's place in the thumbnail row.

export const imgTag = (n: number): string => `[img${n}]`;

/** Put tags for images `first`..`first+count-1` into `text` at `start`..`end` (the selection); returns the text and the new caret. */
export function insertImgTags(text: string, start: number, end: number, first: number, count: number): { text: string; caret: number } {
  const tags = Array.from({ length: count }, (_, i) => imgTag(first + i)).join(' ');
  const before = text.slice(0, start);
  const after = text.slice(end);
  const ins = (before && !/\s$/.test(before) ? ' ' : '') + tags + (/^\s/.test(after) ? '' : ' ');
  return { text: before + ins + after, caret: before.length + ins.length };
}

/** Image `n` was removed: drop its tag (and one space beside it) and move the later tags down by one. */
export function removeImgTag(text: string, n: number): string {
  return text
    .replace(new RegExp(` ?\\[img${n}\\]`, 'g'), '')
    .replace(/\[img(\d+)\]/g, (m, d: string) => (Number(d) > n ? imgTag(Number(d) - 1) : m));
}
