// Localhost-only control port for automated checks (started only with --dev-control=<port>).
//   GET /spawn?cwd=...&args=...   open a hosted tab (through the renderer, as the "+" button does); args: extra claude flags
//   GET /type?tab=t1&text=...     type into a tab's pty (\r for Enter, \x03 for Ctrl+C, as JSON-escaped text)
//   GET /shot?name=x              save a PNG of the window to scratch/shots/x.png
//   GET /phase?name=streaming     label the CPU log rows that follow
//   GET /tabs                     list hosted tabs
//   GET /recent?tab=t1            last raw output of a tab (ANSI included)
//   GET /eval?js=...              run JS in the renderer, return the result as JSON
//   GET /quit
import { app, type BrowserWindow } from 'electron';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { PtyHost } from './ptyHost';
import type { CpuLog } from './cpuLog';

export function startDevControl(port: number, ctx: { win: BrowserWindow; ptys: PtyHost; cpu: CpuLog | null; shotsDir: string }): void {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const q = (k: string) => u.searchParams.get(k) ?? '';
    const reply = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      switch (u.pathname) {
        case '/spawn': {
          const r = await ctx.win.webContents.executeJavaScript(`window.__dev.newTab(${JSON.stringify(q('cwd') || null)}, ${JSON.stringify(q('args') ? q('args').split(' ') : [])})`);
          return reply(r);
        }
        case '/type': ctx.ptys.write(q('tab'), JSON.parse(`"${q('text')}"`)); return reply({ ok: true });
        case '/shot': {
          const img = await ctx.win.webContents.capturePage();
          fs.mkdirSync(ctx.shotsDir, { recursive: true });
          const f = path.join(ctx.shotsDir, `${q('name') || Date.now()}.png`);
          fs.writeFileSync(f, img.toPNG());
          return reply({ file: f });
        }
        case '/phase': if (ctx.cpu) ctx.cpu.phase = q('name'); return reply({ ok: true });
        case '/tabs': return reply(ctx.ptys.list());
        case '/recent': return reply({ text: await ctx.ptys.replay(q('tab')) });
        case '/host': return reply(ctx.ptys.list());
        case '/eval': return reply(await ctx.win.webContents.executeJavaScript(q('js')));
        case '/quit': reply({ ok: true }); setTimeout(() => app.quit(), 100); return;
        default: res.writeHead(404); res.end();
      }
    } catch (e) {
      res.writeHead(500); res.end(String(e));
    }
  });
  server.listen(port, '127.0.0.1', () => console.log(`[dev] control on http://127.0.0.1:${port}`));
}
