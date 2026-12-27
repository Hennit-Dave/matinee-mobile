import type { ThemeMode } from '../tokens/tokens';

/**
 * Picks light or dark system status-bar icons.
 * Follows the app's resolved theme mode, except over dark scrims/posters (such as Home's hero),
 * where light icons stay readable in both light and dark modes.
 */
export function resolveStatusBarStyle(mode: ThemeMode, onDarkBackdrop = false): 'light' | 'dark' {
  if (onDarkBackdrop) return 'light';
  return mode === 'dark' ? 'light' : 'dark';
}
