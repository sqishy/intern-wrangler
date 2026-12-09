// The terminal's look, matched to his IntelliJ IDEA 2025.3 terminal (one place, so a Tauri port reuses it as is).
//
// Source: his IDE uses the stock "Dark" editor scheme (options/colors.scheme.xml) and default terminal font settings.
// - Background, foreground, caret: themes/expUI/expUI_darkScheme.xml in lib/app.jar (CONSOLE_BACKGROUND_KEY, CONSOLE_NORMAL_OUTPUT,
//   CARET_COLOR). ANSI colours and selection are not overridden there, so they come from its parent "Darcula" in
//   DefaultColorSchemesManager.xml (CONSOLE_<COLOUR>_OUTPUT foregrounds, SELECTION_BACKGROUND).
// - IntelliJ maps SGR 30-37 to BLACK RED GREEN YELLOW BLUE MAGENTA CYAN GRAY and 90-97 to DARKGRAY *_BRIGHT ... WHITE.
// - Font: JetBrains Mono (FontPreferences.DEFAULT_FONT_NAME), 13 (DEFAULT_FONT_SIZE), line spacing 1.2
//   (TerminalFontSettingsService DEFAULT_TERMINAL_LINE_SPACING). The font files ship in assets/fonts (copied from IntelliJ's JBR,
//   SIL OFL 1.1), since JetBrains Mono is not installed on this machine.
// Truecolor accents (Claude Code's theme) bypass this palette; it only colours the 16 ANSI colours and the defaults.
import type { ITerminalOptions, ITheme } from '@xterm/xterm';

export const TERMINAL_THEME: ITheme = {
  background: '#1e1f22',
  foreground: '#bcbec4',
  cursor: '#ced0d6',
  cursorAccent: '#1e1f22',
  selectionBackground: '#214283',
  black: '#000000',
  red: '#f0524f',
  green: '#5c962c',
  yellow: '#a68a0d',
  blue: '#3993d4',
  magenta: '#a771bf',
  cyan: '#00a3a3',
  white: '#808080',
  brightBlack: '#595959',
  brightRed: '#ff4050',
  brightGreen: '#4fc414',
  brightYellow: '#e5bf00',
  brightBlue: '#1fb0ff',
  brightMagenta: '#ed7eed',
  brightCyan: '#00e5e5',
  brightWhite: '#ffffff',
};

export const TERMINAL_FONT_FAMILY = "'JetBrains Mono', 'Cascadia Mono', Consolas, Menlo, monospace";

export const TERMINAL_OPTIONS: ITerminalOptions = {
  fontFamily: TERMINAL_FONT_FAMILY,
  fontSize: 13,
  lineHeight: 1.2,
  fontWeight: 'normal',
  fontWeightBold: 'bold',
  theme: TERMINAL_THEME,
};

// xterm measures the cell size when a terminal opens; with a web font that has not loaded yet it measures the fallback.
// Wait for the faces before the first terminal is made (and remeasure any made earlier, see renderer.ts).
export async function loadTerminalFont(): Promise<void> {
  const size = `${TERMINAL_OPTIONS.fontSize}px`;
  try {
    await Promise.all(['', 'bold ', 'italic ', 'italic bold '].map((s) => document.fonts.load(`${s}${size} 'JetBrains Mono'`)));
  } catch { /* fall back to the next family */ }
}
