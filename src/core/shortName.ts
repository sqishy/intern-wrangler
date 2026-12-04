// A short messaging address for a session, from its title (pure; used by the renderer when it names new hosted sessions).

/** A short address from a title: "Fix terminal colours in Intern Wrangler" -> "fix-terminal-colours". Unique against `taken`. */
export function shortName(title: string, taken: Set<string>): string {
  const STOP = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'for', 'to', 'with', 'from', 'by', 'at', 'is']);
  const words = title.toLowerCase().normalize('NFKD').replace(/[^\x00-\x7f]/g, '').split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w));
  let base = '';
  for (const w of words) { const next = base ? `${base}-${w}` : w; if (next.length > 24 && base) break; base = next; if (base.split('-').length >= 3) break; }
  base ||= 'session';
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}-${i}`;
  return name;
}
