// Bundles the app with esbuild: main (Node/Electron), preload, renderer (browser). Types are checked by `npm run typecheck`.
import * as esbuild from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

const watch = process.argv.includes('--watch');
const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'es2022' };
const builds = [
  { ...common, entryPoints: ['src/main/main.ts'], outfile: 'out/main.js', platform: 'node', format: 'cjs', external: ['electron', 'node-pty'] },
  { ...common, entryPoints: ['src/main/preload.ts'], outfile: 'out/preload.js', platform: 'node', format: 'cjs', external: ['electron'] },
  { ...common, entryPoints: ['src/renderer/renderer.ts'], outfile: 'out/renderer/renderer.js', platform: 'browser', format: 'iife', loader: { '.css': 'css' } },
  // The fleet MCP server and the `fleet` command: plain Node scripts, started by Claude Code / agents, not by Electron.
  { ...common, entryPoints: ['src/fleet/mcp.ts'], outfile: 'out/fleet/mcp.js', platform: 'node', format: 'cjs' },
  { ...common, entryPoints: ['src/fleet/cli.ts'], outfile: 'out/fleet/cli.js', platform: 'node', format: 'cjs' },
  // The session host: plain Node, run from its own installed copy (see src/main/hostClient.ts installHost).
  { ...common, entryPoints: ['src/host/host.ts'], outfile: 'out/host/host.js', platform: 'node', format: 'cjs', external: ['node-pty'], sourcemap: false },
  { ...common, entryPoints: ['tools/fleet-probe.ts'], outfile: 'out/tools/fleet-probe.js', platform: 'node', format: 'cjs' },
  // One sprint push (src/main/sprintMirror.ts): system Node, node-pty from the repo's node_modules.
  { ...common, entryPoints: ['tools/sprint-push.ts'], outfile: 'out/tools/sprint-push.js', platform: 'node', format: 'cjs', external: ['node-pty'] },
];
mkdirSync('out/renderer', { recursive: true });
cpSync('src/renderer/index.html', 'out/renderer/index.html');
cpSync('node_modules/@xterm/xterm/css/xterm.css', 'out/renderer/xterm.css');
cpSync('src/renderer/style.css', 'out/renderer/style.css');
cpSync('assets/fonts', 'out/renderer/fonts', { recursive: true });
if (watch) {
  for (const b of builds) (await esbuild.context(b)).watch();
} else {
  await Promise.all(builds.map((b) => esbuild.build(b)));
}
