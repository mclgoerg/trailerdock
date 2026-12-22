export type ThemeMode = 'dark' | 'light' | 'system';

const KEY = 'td-theme';

export function readTheme(storage: Pick<Storage, 'getItem'> = localStorage): ThemeMode {
  const stored = storage.getItem(KEY);
  return stored === 'dark' || stored === 'light' || stored === 'system' ? stored : 'system';
}

/** `data-theme` wins over `prefers-color-scheme`; "system" removes it so the media query decides. */
export function applyTheme(mode: ThemeMode, root: HTMLElement = document.documentElement): void {
  if (mode === 'system') root.removeAttribute('data-theme');
  else root.dataset['theme'] = mode;
}

export function saveTheme(mode: ThemeMode, storage: Pick<Storage, 'setItem'> = localStorage): void {
  storage.setItem(KEY, mode);
}
