/** A pin, hide or mark set in the player: the page underneath reads its title again. */
const EVENT = 'td:title-changed';

export const titleChanged = (imdbId: string): void => {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: imdbId }));
};

export function onTitleChanged(imdbId: string | undefined, run: () => void): () => void {
  const listener = (e: Event) => {
    if ((e as CustomEvent<string>).detail === imdbId) run();
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
