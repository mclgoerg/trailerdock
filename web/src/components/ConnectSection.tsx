import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { pct } from '../lib/format';
import { connectNeedsAttention, jellyfinHint, lastRequestLabel } from '../lib/providers';
import type { ConnectInfo, Profile } from '../lib/types';
import { Fold, revealId } from './Fold';
import { Icon } from './Icon';
import { TitleTester } from './TitleTester';

/**
 * Connect: three checks that tell whether clients get their trailers. Open while AIOMetadata has not asked yet (or stopped
 * asking); folded to one summary line once requests arrive.
 */
export function ConnectSection({
  profile,
  onCopy,
}: {
  profile: Profile;
  /** The page's copy handler (it toasts). */
  onCopy: () => void;
}) {
  const [info, setInfo] = useState<ConnectInfo>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api
      .connect()
      .then((i) => {
        setInfo(i);
        // The section may grow once the numbers are in: keep a #hash arrival on its target.
        requestAnimationFrame(() => {
          const hash = window.location.hash.slice(1);
          if (hash && hash !== 'setup') revealId(hash);
        });
      })
      .catch(() => setFailed(true));
  }, []);

  const hint = jellyfinHint(profile.settings.maxTrailersSeries);
  const asking = !!info && info.lastRequestAt !== null;
  const steps = (
    <div className="steps">
      <div className="step">
        <b className="no">1</b>
        <div>
          <h3>Add TrailerDock to AIOMetadata</h3>
          <p>Configure → Providers → Trailer provider → “Addon”, then paste the manifest URL.</p>
          <div className="flex">
            <input
              type="text"
              readOnly
              value={profile.manifestUrl}
              aria-label="Manifest URL"
              onFocus={(e) => e.currentTarget.select()}
            />
            <button type="button" className="btn" onClick={onCopy}>
              <Icon name="copy" /> Copy
            </button>
          </div>
          <small>
            Same Docker network? Use the internal URL instead (the host name of the TrailerDock container and
            its port, same path) and add <code>OUTBOUND_ALLOWED_PRIVATE_HOSTS=&lt;that host name&gt;</code> to
            AIOMetadata. Otherwise use the public URL above.
          </small>
        </div>
      </div>
      <div className="step">
        <b className="no">2</b>
        <div>
          <h3>AIOMetadata is asking</h3>
          {failed ? (
            <p className="notice error">Could not read the request data. Reload the page to try again.</p>
          ) : !info ? (
            <p className="muted">Checking…</p>
          ) : (
            <ul className="checks">
              <li className={asking ? 'ok' : 'wait'}>
                <Icon name={asking ? 'check' : 'clock'} />
                {asking
                  ? `${lastRequestLabel(info.lastRequestAt)} · ${info.answers24h.toLocaleString('en-US')} answers in 24 h${info.warmShare === null ? '' : ` · ${pct(info.warmShare)} warm runs`}`
                  : 'No request from AIOMetadata yet. Paste the URL above and open a title in your client.'}
              </li>
              {hint && (
                <li className="warn">
                  <Icon name="alert" />
                  {hint}
                </li>
              )}
            </ul>
          )}
        </div>
      </div>
      <div className="step">
        <b className="no">3</b>
        <div>
          <h3>Test a title</h3>
          <p>
            Shows what your client lists for a title the index knows (saved settings, no upstream request).
          </p>
          <TitleTester profileId={profile.id} settings={profile.settings} button="Test" />
        </div>
      </div>
    </div>
  );

  return (
    <section id="setup">
      <h2>Connect</h2>
      {/* Folded until the numbers are in (so the page does not jump), open when the steps still matter or the check failed. */}
      <Fold
        id="setupSteps"
        title="Setup check"
        open={failed || (!!info && connectNeedsAttention(info.lastRequestAt))}
        summary={
          info
            ? `${lastRequestLabel(info.lastRequestAt)} · ${info.answers24h.toLocaleString('en-US')} answers in 24 h`
            : failed
              ? 'Check failed'
              : 'Checking…'
        }
      >
        {steps}
      </Fold>
    </section>
  );
}
