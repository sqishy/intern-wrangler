// The session host's wire protocol: newline-delimited JSON over a local named pipe (Windows) / Unix socket.
// Kept small and stable: the host almost never changes, the UI can change freely.
import * as os from 'node:os';
import * as path from 'node:path';

export const PROTOCOL = 1;

export function pipePath(): string {
  if (process.env.AGENT_IDE_HOST_PIPE) return process.env.AGENT_IDE_HOST_PIPE; // tests
  const user = (os.userInfo().username || 'user').replace(/[^A-Za-z0-9_-]/g, '_');
  return process.platform === 'win32' ? `\\\\.\\pipe\\agent-ide-host-${user}` : path.join(os.tmpdir(), `agent-ide-host-${user}.sock`);
}

/** Where installed host versions live (outside the repo, so pulling or rebuilding never touches a running host's files). */
export function hostHome(): string {
  if (process.env.AGENT_IDE_HOST_HOME) return process.env.AGENT_IDE_HOST_HOME; // tests
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'agent-ide', 'host');
}

export interface TabInfo {
  id: string;
  sessionId: string;
  cwd: string;
  pid: number;
  alive: boolean;
  exitCode: number | null;
  started: number;
  cols: number;
  rows: number;
  resumed: boolean;
}

export type ClientMsg =
  | { t: 'hello'; protocol: number }
  | { t: 'spawn'; req: number; file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; sessionId: string; resumed: boolean }
  | { t: 'write'; id: string; data: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'kill'; id: string }
  | { t: 'forget'; id: string }
  | { t: 'replay'; req: number; id: string }
  | { t: 'shutdown' };

export type HostMsg =
  | { t: 'hello'; protocol: number; version: string; pid: number; started: number; tabs: TabInfo[] }
  | { t: 'spawned'; req: number; tab: TabInfo | null; error?: string }
  | { t: 'replay'; req: number; id: string; data: string }
  | { t: 'data'; id: string; data: string }
  | { t: 'exit'; id: string; code: number }
  | { t: 'tabs'; tabs: TabInfo[] };
