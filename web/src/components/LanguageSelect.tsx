import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { LEVELS, LEVEL_TEXT, PICKER_TAGS, useCoverage } from '../lib/coverage';
import { filterLanguages, isValidTag, languageName, languageOptions } from '../lib/lang';
import type { CoverageLevel } from '../lib/types';

/** What the registry says about a language, under a picker: the level and the sources that deliver it. */
export function LanguageHint({ tag }: { tag: string }) {
  const coverage = useCoverage(isValidTag(tag) ? [tag] : [])(tag);
  if (!coverage) return null;
  return (
    <small className={`lang-hint ${coverage.level}`}>
      <strong>{LEVEL_TEXT[coverage.level]}.</strong> {coverage.hint}
    </small>
  );
}

/** Searchable BCP-47 picker with display names from `Intl.DisplayNames`; a valid custom tag can be typed in. */
export function LanguageSelect({
  value,
  onChange,
  id,
  exclude = [],
  placeholder = 'Choose…',
}: {
  value: string;
  onChange: (tag: string) => void;
  id?: string;
  exclude?: string[];
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const all = useMemo(() => languageOptions(), []);
  const coverage = useCoverage(open ? PICKER_TAGS.slice() : []);
  const options = useMemo(
    () => filterLanguages(all, query).filter((o) => !exclude.includes(o.tag)),
    [all, query, exclude],
  );
  // Grouped by what the registry can deliver; while the answer is on its way (or fails) the list is flat.
  const level = (tag: string): CoverageLevel | undefined => coverage(tag)?.level;
  const grouped = options.some((o) => level(o.tag));
  const sections = grouped
    ? LEVELS.map(({ level: l, title }) => ({
        title,
        items: options.filter((o) => (level(o.tag) ?? 'limited') === l),
      }))
    : [{ title: '', items: options }];
  const custom = query.trim().replace(/_/g, '-');

  useEffect(() => {
    const close = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const pick = (tag: string) => {
    onChange(tag);
    setOpen(false);
    setQuery('');
  };

  return (
    <div className="combo" ref={box}>
      <button
        type="button"
        id={id}
        className="combo-button"
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <strong>{value || placeholder}</strong>
        {value && <span className="muted"> · {languageName(value)}</span>}
      </button>
      {open && (
        <div className="combo-pop">
          <input
            autoFocus
            placeholder="Search language or type a tag (e.g. pt-BR)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setOpen(false);
              if (e.key === 'Enter') {
                const first = sections.flatMap((s) => s.items)[0];
                if (first) pick(first.tag);
                else if (isValidTag(custom)) pick(custom);
              }
            }}
          />
          <ul role="listbox">
            {sections
              .filter((s) => s.items.length)
              .map((s) => (
                <Fragment key={s.title}>
                  {s.title && (
                    <li role="presentation" className="group">
                      {s.title}
                    </li>
                  )}
                  {s.items.slice(0, 60).map((o) => (
                    <li key={o.tag} role="option" aria-selected={o.tag === value}>
                      <button type="button" onClick={() => pick(o.tag)}>
                        <strong>{o.tag}</strong> <span className="muted">{o.name}</span>
                      </button>
                    </li>
                  ))}
                </Fragment>
              ))}
            {!options.length && isValidTag(custom) && (
              <li>
                <button type="button" onClick={() => pick(custom)}>
                  Use custom tag <strong>{custom}</strong>
                </button>
              </li>
            )}
            {!options.length && !isValidTag(custom) && (
              <li className="muted" style={{ padding: '8px 10px' }}>
                No match
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
