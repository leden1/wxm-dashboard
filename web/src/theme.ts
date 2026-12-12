export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'wxm-theme';

/** Browser chrome colour, kept in sync with `--bg` in styles.css. */
export const THEME_COLORS: Record<Theme, string> = {
  light: '#f7f8fa',
  dark: '#0f141c',
};

/**
 * Stored choice wins; otherwise follow the OS. Kept pure so it can be tested
 * without a DOM. `web/public/theme-init.js` mirrors this for the first paint.
 */
export function resolveTheme(stored: string | null, prefersDark: boolean): Theme {
  if (stored === 'light' || stored === 'dark') return stored;
  return prefersDark ? 'dark' : 'light';
}

export function toggleTheme(theme: Theme): Theme {
  return theme === 'dark' ? 'light' : 'dark';
}
