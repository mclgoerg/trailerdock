import { useCallback, useEffect, useState } from 'react';
import { api, type ApiError } from './api.js';
import { sameJson } from './format.js';
import type { ImpactAnswer, SourceImpact } from './impact.js';
import type { Settings } from './types.js';

const DEBOUNCE_MS = 500;
const POLL_MS = 700;
const SOURCES_POLL_MS = 1500;
/** A pass can take a minute or more: this many failed polls in a row before it is given up. */
const MAX_FAILURES = 5;

/**
 * Starts a server pass and follows it until it has ended. A pass the server no longer knows (a restart) is started again;
 * one that a newer edit replaced (another tab) is not, so two tabs do not take turns.
 */
function follow<A extends { status: string; key?: string }>(
  start: () => Promise<A>,
  read: (key: string) => Promise<A>,
  interval: number,
  onState: (state: A | undefined, error?: string) => void,
  cancel?: (key: string) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let failures = 0;
  /** The pass the server is working on for us. */
  let running: string | undefined;
  const poll = (key: string) => {
    timer = setTimeout(() => {
      read(key)
        .catch((e: ApiError) => {
          if (e.status === 404) return start();
          throw e;
        })
        .then(take, (e: Error) => {
          failures += 1;
          if (failures >= MAX_FAILURES) fail(e);
          else if (!stopped) poll(key);
        });
    }, interval);
  };
  const take = (state: A) => {
    running = state.status === 'running' ? state.key : undefined;
    if (stopped) {
      if (running) cancel?.(running);
      return;
    }
    failures = 0;
    onState(state);
    if (state.status === 'running' && state.key) poll(state.key);
  };
  const fail = (e: Error) => {
    if (!stopped) onState(undefined, e.message);
  };
  start().then(take, fail);
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (running) cancel?.(running);
    running = undefined;
  };
}

/** The effect of the unsaved settings of a profile; `state` is undefined while nothing differs or the first answer is out. */
export function useSettingsImpact(profileId?: string, saved?: Settings, draft?: Settings) {
  const changed = !!saved && !!draft && !sameJson(saved, draft);
  const wanted = changed ? JSON.stringify([profileId, saved, draft]) : '';
  const [found, setFound] = useState<{ for: string; state?: ImpactAnswer; error?: string }>({ for: '' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!wanted) return;
    let stop = () => {};
    const timer = setTimeout(() => {
      stop = follow<ImpactAnswer>(
        () => api.settingsImpact(profileId!, draft),
        api.impactState,
        POLL_MS,
        (state, error) => setFound({ for: wanted, state, error }),
        api.cancelImpact,
      );
    }, DEBOUNCE_MS);
    const end = () => {
      clearTimeout(timer);
      stop();
    };
    window.addEventListener('pagehide', end);
    return () => {
      window.removeEventListener('pagehide', end);
      end();
    };
  }, [wanted, attempt]);

  // What was computed for another edit is not shown.
  const current = found.for === wanted;
  return {
    changed,
    state: changed && current ? found.state : undefined,
    error: changed && current ? found.error : undefined,
    retry: useCallback(() => {
      setFound({ for: '' });
      setAttempt((a) => a + 1);
    }, []),
  };
}

/** "If turned off" for the saved settings; the server sends the numbers of its last pass while a new one runs. */
export function useSourceImpact(profileId?: string, saved?: Settings): SourceImpact | undefined {
  const [found, setFound] = useState<{ profileId: string; state: SourceImpact }>();
  const settings = saved ? JSON.stringify(saved) : '';
  useEffect(() => {
    if (!profileId || !settings) return;
    setFound(undefined);
    return follow<SourceImpact>(
      () => api.sourceImpact(profileId),
      api.impactState<SourceImpact>,
      SOURCES_POLL_MS,
      (state) => state && setFound({ profileId, state }),
    );
  }, [profileId, settings]);
  return found && found.profileId === profileId ? found.state : undefined;
}
