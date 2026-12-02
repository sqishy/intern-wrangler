import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// His rule: no Windows toasts. Also, Electron writes a Start-menu "Electron.lnk" (bare electron.exe, our AppUserModelID) the first
// time a toast is shown, which broke Start search and taskbar pins (docs/NOTES.md, "Launch").
describe('no toasts', () => {
  it('no source file creates an Electron Notification', () => {
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, n.name);
        if (n.isDirectory()) walk(p);
        else if (/\.(ts|js|mjs)$/.test(n.name) && /new\s+Notification\s*\(|Notification\.show|\.showNotification\(/.test(fs.readFileSync(p, 'utf8'))) hits.push(p);
      }
    };
    walk(path.resolve(__dirname, '..', 'src'));
    expect(hits).toEqual([]);
  });
});
