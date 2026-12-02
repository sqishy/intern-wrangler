import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LineTailer } from '../src/core/tail';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ide-tail-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('LineTailer', () => {
  it('reads all of a small file, then only appended lines, holding back a partial line', () => {
    const f = path.join(dir, 'a.jsonl');
    fs.writeFileSync(f, 'one\ntwo\nthr');
    const t = new LineTailer(f);
    expect(t.read()).toEqual(['one', 'two']);
    expect(t.read()).toEqual([]);
    fs.appendFileSync(f, 'ee\nfour\n');
    expect(t.read()).toEqual(['three', 'four']);
    fs.appendFileSync(f, 'five');
    expect(t.read()).toEqual([]);
    fs.appendFileSync(f, '\n');
    expect(t.read()).toEqual(['five']);
  });

  it('first read takes only the tail of a big file and drops the cut first line', () => {
    const f = path.join(dir, 'b.jsonl');
    const lines = Array.from({ length: 1000 }, (_, i) => `line-${String(i).padStart(4, '0')}-${'x'.repeat(40)}`);
    fs.writeFileSync(f, lines.join('\n') + '\n');
    const t = new LineTailer(f, { initialBytes: 1000, maxInitialBytes: 1000 });
    const got = t.read();
    expect(got.length).toBeGreaterThan(10);
    expect(got.length).toBeLessThan(25);
    expect(got[got.length - 1]).toBe(lines[999]);
    for (const g of got) expect(lines).toContain(g);
    fs.appendFileSync(f, 'new\n');
    expect(t.read()).toEqual(['new']);
  });

  it('widens the first window until the lines are enough', () => {
    const f = path.join(dir, 'c.jsonl');
    fs.writeFileSync(f, 'MARK\n' + Array.from({ length: 500 }, () => 'y'.repeat(50)).join('\n') + '\n');
    const t = new LineTailer(f, { initialBytes: 256, maxInitialBytes: 1 << 20 });
    const got = t.read((ls) => ls.includes('MARK'));
    expect(got[0]).toBe('MARK');
  });

  it('keeps multi-byte characters intact across reads', () => {
    const f = path.join(dir, 'd.jsonl');
    fs.writeFileSync(f, 'é—1\n');
    const t = new LineTailer(f);
    expect(t.read()).toEqual(['é—1']);
    const buf = Buffer.from('ü€2\n');
    fs.appendFileSync(f, buf.subarray(0, 3)); // cut in the middle of the euro sign
    expect(t.read()).toEqual([]);
    fs.appendFileSync(f, buf.subarray(3));
    expect(t.read()).toEqual(['ü€2']);
  });

  it('starts over when the file shrinks', () => {
    const f = path.join(dir, 'e.jsonl');
    fs.writeFileSync(f, 'aaaa\nbbbb\n');
    const t = new LineTailer(f);
    t.read();
    fs.writeFileSync(f, 'c\n');
    expect(t.read()).toEqual(['c']);
  });

  it('a missing file reads as nothing', () => {
    expect(new LineTailer(path.join(dir, 'none.jsonl')).read()).toEqual([]);
  });
});
