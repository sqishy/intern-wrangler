// Electron entry point (package.json "main"). Rebuilds out/ when any source is newer than the build (esbuild, about 150 ms),
// then starts the app. So the Start-menu shortcut always runs the current code: pull or edit, then launch. No packaging.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = __dirname;
process.chdir(root); // build.mjs uses paths relative to the repo

function newest(p) {
  let st;
  try { st = fs.statSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.mtimeMs;
  let m = 0;
  for (const n of fs.readdirSync(p)) m = Math.max(m, newest(path.join(p, n)));
  return m;
}

function oldestOutput() {
  const outs = ['out/main.js', 'out/preload.js', 'out/renderer/renderer.js', 'out/renderer/index.html', 'out/renderer/style.css',
    'out/fleet/mcp.js', 'out/fleet/cli.js', 'out/host/host.js'];
  let m = Infinity;
  for (const o of outs) {
    try { m = Math.min(m, fs.statSync(path.join(root, o)).mtimeMs); } catch { return 0; }
  }
  return m;
}

async function main() {
  const sources = Math.max(newest(path.join(root, 'src')), newest(path.join(root, 'build.mjs')), newest(path.join(root, 'package.json')));
  if (sources > oldestOutput()) {
    try {
      await import(pathToFileURL(path.join(root, 'build.mjs')).href);
    } catch (e) {
      // Show the build error, then run the last good build if there is one.
      const { app, dialog } = require('electron');
      await app.whenReady();
      dialog.showErrorBox('Intern Wrangler: build failed', String(e && e.stack ? e.stack : e));
      if (!fs.existsSync(path.join(root, 'out', 'main.js'))) { app.quit(); return; }
    }
  }
  require('./out/main.js');
}

main();
