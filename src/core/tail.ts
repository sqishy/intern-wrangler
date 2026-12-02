// Read a growing JSONL file without re-reading it: the first read takes only the tail of the file,
// later reads take only the bytes appended since. Node fs only (no Electron).
import * as fs from 'node:fs';

export interface TailOptions {
  /** First read: start with this many bytes from the end. */
  initialBytes: number;
  /** First read: keep doubling the window up to this size until `enough` says the lines suffice. */
  maxInitialBytes: number;
}

export const DEFAULT_TAIL: TailOptions = { initialBytes: 512 * 1024, maxInitialBytes: 16 * 1024 * 1024 };

export class LineTailer {
  private offset = -1; // next byte to read; -1 = not read yet
  private rest = ''; // partial last line
  private decoder = new TextDecoder('utf-8');

  constructor(readonly path: string, private opts: TailOptions = DEFAULT_TAIL) {}

  /**
   * Return the complete new lines since the last call. On the first call returns the last lines of the file,
   * widening the window while `enough(lines)` is false. If the file shrank (rewritten), starts over.
   */
  read(enough: (lines: string[]) => boolean = () => true): string[] {
    let fd: number;
    try { fd = fs.openSync(this.path, 'r'); } catch { return []; }
    try {
      const size = fs.fstatSync(fd).size;
      if (this.offset < 0 || size < this.offset) return this.readInitial(fd, size, enough);
      if (size === this.offset) return [];
      const buf = Buffer.allocUnsafe(size - this.offset);
      const n = fs.readSync(fd, buf, 0, buf.length, this.offset);
      this.offset += n;
      return this.split(this.decoder.decode(buf.subarray(0, n), { stream: true }));
    } finally {
      fs.closeSync(fd);
    }
  }

  private readInitial(fd: number, size: number, enough: (lines: string[]) => boolean): string[] {
    this.rest = '';
    this.decoder = new TextDecoder('utf-8');
    let win = Math.min(this.opts.initialBytes, size);
    for (;;) {
      const start = size - win;
      const buf = Buffer.allocUnsafe(win);
      const n = fs.readSync(fd, buf, 0, win, start);
      const bytes = buf.subarray(0, n);
      // Work in bytes so offsets stay exact with multi-byte characters.
      let begin = 0;
      if (start > 0) {
        const nl = bytes.indexOf(0x0a); // drop the partial first line (we started mid-line)
        begin = nl < 0 ? n : nl + 1;
      }
      const lastNl = bytes.lastIndexOf(0x0a);
      const end = lastNl < begin ? begin : lastNl; // exclusive; a partial last line is re-read next time
      const text = new TextDecoder('utf-8').decode(bytes.subarray(begin, end));
      const lines = text ? text.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0) : [];
      if (start === 0 || win >= this.opts.maxInitialBytes || enough(lines)) {
        this.offset = start + (lastNl < begin ? begin : lastNl + 1);
        return lines;
      }
      win = Math.min(win * 2, size, this.opts.maxInitialBytes);
    }
  }

  private split(chunk: string): string[] {
    const text = this.rest + chunk;
    const parts = text.split('\n');
    this.rest = parts.pop() ?? '';
    return parts.map((l) => l.replace(/\r$/, '')).filter((l) => l.length > 0);
  }
}
