// The /clear links (clears.ts) on disk: <fleet>/successors.json, { "<old id>": "<new id>" }. Written by the app, read by the
// fleet MCP server, which was started with the first id of its process and must act as the session that runs there now.
import * as fs from 'node:fs';
import * as path from 'node:path';

export const successorsFile = (fleetDir: string): string => path.join(fleetDir, 'successors.json');

export function readSuccessors(fleetDir: string): Record<string, string> {
  try {
    const o = JSON.parse(fs.readFileSync(successorsFile(fleetDir), 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch { return {}; }
}

export function writeSuccessors(fleetDir: string, next: ReadonlyMap<string, string>): void {
  const merged = { ...readSuccessors(fleetDir), ...Object.fromEntries(next) };
  const file = successorsFile(fleetDir);
  const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(merged, null, 1)); fs.renameSync(tmp, file); } catch { /* next change writes it again */ }
}
