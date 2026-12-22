import { useMemo, useRef, useState } from 'react';
import { countDropped, parseLog, type LogLine, type LogSection } from '../lib/log';
import { Icon } from './Icon';

const MARK: Record<string, string | undefined> = { selected: 'check', failed: 'miss', warn: 'alert' };

function Lines({
  sections,
  showDropped,
  wrap,
}: {
  sections: LogSection[];
  showDropped: boolean;
  wrap: boolean;
}) {
  const visible = (l: LogLine) => showDropped || l.tone !== 'dropped';
  return (
    <div className={`logbody ${wrap ? 'wrap' : 'nowrap'}`} tabIndex={0}>
      {sections.map((s) => (
        <section key={s.id} aria-labelledby={`log-${s.id}`}>
          <h4 id={`log-${s.id}`}>{s.title}</h4>
          {s.lines.filter(visible).map((l, i) => (
            <div key={i} className={`ll tone-${l.tone}${l.text.startsWith('  ') ? ' sub' : ''}`}>
              {l.marker && (
                <span className="mk">
                  {MARK[l.tone] && <Icon name={MARK[l.tone]!} />} {l.marker}
                </span>
              )}
              <span className="lt">{l.text.trim()}</span>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/**
 * Readable decision log: sections, wrapped small monospace lines, a marker word plus colour for selected, dropped
 * and failed lines, toggles, a full-screen view, Copy and Download. The raw `log.txt` stays one tap away.
 */
export function LogViewer({
  log,
  rawUrl,
  onCopy,
}: {
  log: string;
  rawUrl: string;
  onCopy: (text: string, what: string) => void;
}) {
  const sections = useMemo(() => parseLog(log), [log]);
  const dropped = countDropped(sections);
  const [showDropped, setShowDropped] = useState(false);
  const [wrap, setWrap] = useState(true);
  const dialog = useRef<HTMLDialogElement>(null);

  const toolbar = (full: boolean) => (
    <div className="logtools" role="toolbar" aria-label="Log view options">
      <button aria-pressed={showDropped} onClick={() => setShowDropped(!showDropped)}>
        Show dropped{dropped ? ` (${dropped})` : ''}
      </button>
      <button aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
        Wrap
      </button>
      {!full && (
        <button onClick={() => dialog.current?.showModal()}>
          <Icon name="right" /> Full screen
        </button>
      )}
      <button onClick={() => onCopy(log, 'Log')} aria-label="Copy text log">
        <Icon name="copy" /> Copy
      </button>
      <a href={rawUrl} download className="btn-link">
        <Icon name="download" /> Download
      </a>
      <a href={rawUrl} target="_blank" rel="noreferrer" className="btn-link">
        Raw log.txt
      </a>
    </div>
  );

  return (
    <div id="log" className="logviewer">
      {toolbar(false)}
      <Lines sections={sections} showDropped={showDropped} wrap={wrap} />
      <dialog
        ref={dialog}
        className="logdlg"
        aria-label="Text log"
        onClick={(e) => e.target === dialog.current && dialog.current.close()}
      >
        <div className="head">
          <h3>Text log</h3>
          <button className="square" aria-label="Close" onClick={() => dialog.current?.close()}>
            <Icon name="x" />
          </button>
        </div>
        {toolbar(true)}
        <Lines sections={sections} showDropped={showDropped} wrap={wrap} />
      </dialog>
    </div>
  );
}
