// The renderer's only door to the main process.
import { contextBridge, ipcRenderer } from 'electron';

const on = (channel: string) => (cb: (...args: any[]) => void) => {
  const h = (_e: unknown, ...args: any[]) => cb(...args);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('ide', {
  defaults: () => ipcRenderer.invoke('app:defaults'),
  pickFolder: (start?: string) => ipcRenderer.invoke('dialog:folder', start),
  fleet: () => ipcRenderer.invoke('fleet:get'),
  onSnapshot: on('fleet:snapshot'),
  onOpenTicket: on('ui:openTicket'),
  onLog: on('ui:log'),
  spawn: (opts: { cwd?: string; resume?: string; cols?: number; rows?: number; extraArgs?: string[] }) => ipcRenderer.invoke('pty:spawn', opts),
  write: (id: string, data: string) => ipcRenderer.send('pty:write', id, data),
  send: (id: string, text: string) => ipcRenderer.invoke('pty:send', id, text),
  resize: (id: string, cols: number, rows: number) => ipcRenderer.send('pty:resize', id, cols, rows),
  kill: (id: string) => ipcRenderer.send('pty:kill', id),
  onData: on('pty:data'),
  onExit: on('pty:exit'),
  log: (msg: string) => ipcRenderer.send('log', msg),
  previousTabs: () => ipcRenderer.invoke('tabs:previous'),
  closeTicket: (t: { sessionId: string; key: string; title: string; ticketId?: string }) => ipcRenderer.invoke('ticket:close', t),
  freeResource: (resource: string) => ipcRenderer.invoke('resource:free', resource),
  releaseAwake: (session: string | null) => ipcRenderer.invoke('awake:release', session),
  setBuilders: (o: { limit?: number; review_limit?: number | null; session_limit?: number | null }) => ipcRenderer.invoke('builders:set', o),
  cancelBuild: (job: string) => ipcRenderer.invoke('builders:cancel', job),
  bumpBuild: (job: string) => ipcRenderer.invoke('builders:bump', job),
  resolvePaths: (cwd: string | null, targets: string[]) => ipcRenderer.invoke('path:resolve', cwd, targets),
  openPath: (abs: string) => ipcRenderer.invoke('path:open', abs),
  openUrl: (url: string) => ipcRenderer.invoke('url:open', url),
  mdRead: (abs: string) => ipcRenderer.invoke('md:read', abs),
  mdWatch: (abs: string | null) => ipcRenderer.send('md:watch', abs),
  onMdChanged: on('md:changed'),
  showInFolder: (abs: string) => ipcRenderer.invoke('path:showInFolder', abs),
  startReport: (tag: string | null) => ipcRenderer.invoke('report:start', tag),
  compileReport: (roundId: string) => ipcRenderer.invoke('report:compile', roundId),
  postMessage: (to: string, text: string) => ipcRenderer.invoke('msg:post', to, text),
  suggestName: (sessionId: string) => ipcRenderer.invoke('session:suggestName', sessionId),
  savePasted: (sessionId: string, images: { type: string; data: Uint8Array }[]) => ipcRenderer.invoke('pasted:save', sessionId, images),
  markStutter: () => ipcRenderer.invoke('stutter:mark'),
  sprintMirror: () => ipcRenderer.invoke('sprint:mirror'),
  onSprintMirror: on('sprint:mirror'),
  onStutterMarked: on('stutter:marked'),
  ignoreMessage: (key: string, on: boolean) => ipcRenderer.invoke('msg:ignore', key, on),
  frequentFolders: () => ipcRenderer.invoke('folders:frequent'),
  setOrder: (order: string[]) => ipcRenderer.invoke('order:set', order),
  setTags: (sessionId: string, tags: string[]) => ipcRenderer.invoke('session:tags', sessionId, tags),
  rename: (sessionId: string, name: string) => ipcRenderer.invoke('session:rename', sessionId, name),
  nameSynced: (sessionId: string, name: string) => ipcRenderer.invoke('session:nameSynced', sessionId, name),
  hostTabs: () => ipcRenderer.invoke('pty:list'),
  replay: (id: string) => ipcRenderer.invoke('pty:replay', id),
  onHostTabs: on('host:tabs'),
  onHostRestarted: on('host:restarted'),
  onHostUpdate: on('host:update'),
});
