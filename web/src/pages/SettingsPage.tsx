import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, type ApiError } from '../lib/api';
import { avatarHue, initials } from '../lib/avatar';
import {
  addonSummary,
  fallbackSummary,
  hostOf,
  isYoutubeOnly,
  moveItem,
  qualityLabel,
  relativeTime,
  sameJson,
  shortReason,
  YOUTUBE_ONLY_HINT,
} from '../lib/format';
import { isValidTag, languageName } from '../lib/lang';
import { providerName } from '../lib/media';
import type { AddonStat, Override, Profile, ProviderStatus, Settings, ValidationIssue } from '../lib/types';
import { Fold, revealId } from '../components/Fold';
import { Icon } from '../components/Icon';
import { LanguageHint, LanguageSelect } from '../components/LanguageSelect';
import { loadCoverage, useCoverage } from '../lib/coverage';
import { useToast } from '../components/Player';
import { Link } from '../router';
import { ConnectSection } from '../components/ConnectSection';
import { TitleTester } from '../components/TitleTester';
import { foundLabel, speedLabel, typesNote, type ProviderStat, type ProviderStats } from '../lib/providers';
import {
  bounds,
  changeCount,
  checkedAt,
  saveSummary,
  sourceCell,
  type SourceEffect,
  type SourceImpact,
} from '../lib/impact';
import { useSettingsImpact, useSourceImpact } from '../lib/use-impact';
import { ImpactPanel } from '../components/ImpactPanel';

const QUALITIES: Settings['preferredQuality'][] = [2160, 1080, 720, 'best-compatible'];
const SECTIONS = [
  ['setup', 'Connect', 'plug'],
  ['profile', 'Profile', 'sparkle'],
  ['preferences', 'Preferences', 'sliders'],
  ['sources', 'Providers', 'globe'],
  ['advanced', 'Advanced', 'settings'],
] as const;
const ADDON = 'stremio-addon';
/** From this many titles on, a source's number stands out. */
const BIG_LOSS = 100;

/** Greys out and disables everything inside while the environment manages the profile. */
function Lock({ locked, children }: { locked: boolean; children: ReactNode }) {
  return (
    <fieldset className="lock" disabled={locked}>
      {children}
    </fieldset>
  );
}

/** One provider: name with its tier chip, languages, the last 7 days and the switch; a line when it failed or cannot run. */
function ProviderRow({
  p,
  on,
  onToggle,
  core,
  onCore,
  stat,
  off,
  total,
}: {
  p: ProviderStatus;
  on: boolean;
  onToggle: (on: boolean) => void;
  /** Whether an answer waits for this provider; absent for providers that cannot be core (not enabled). */
  core?: boolean;
  onCore?: (core: boolean) => void;
  stat?: ProviderStat;
  /** What turning this source off would do; `off` when it is off now, absent while not counted. */
  off?: SourceEffect | 'off';
  /** Titles the "If turned off" numbers were counted over. */
  total?: number;
}) {
  const failing = p.available && (p.last?.status === 'failed' || p.last?.status === 'timeout');
  const note = stat ? typesNote(stat.types) : '';
  const languages = Array.isArray(p.languages) ? p.languages.join(' ') : 'All languages';
  return (
    <label className="srow" data-provider={p.id}>
      <span className="left">
        <span className="pname">
          {providerName(p.id)}
          {on && p.available && core !== undefined && onCore && (
            <button
              type="button"
              className={`coreChip${core ? ' on' : ''}`}
              aria-pressed={core}
              title={
                core
                  ? 'Core: an answer is provisional until this source has answered. Click to make it optional.'
                  : 'Optional: a failure or a timeout never makes an answer provisional. Click to make it core.'
              }
              onClick={(e) => {
                e.preventDefault();
                onCore(!core);
              }}
            >
              {core ? 'Core' : 'Optional'}
            </button>
          )}
        </span>
        {!p.available ? (
          <small>Unavailable · {shortReason(p.reason)}</small>
        ) : (
          <small>{note ? `${languages} · ${note}` : languages}</small>
        )}
        {failing && p.last && (
          <span className="pstatus failing" title={p.last.error}>
            {p.last.status === 'timeout' ? 'Timing out' : 'Failing'} · {relativeTime(p.last.at)}
          </span>
        )}
      </span>
      {stat && p.available && (
        <span className="pstats">
          <OffCell off={off} total={total} />
          <span className="found">
            {foundLabel(stat)}
            {stat.failed > 0 && <em> · {stat.failed.toLocaleString('en-US')} failed</em>}
          </span>
          <span className="speed">{speedLabel(stat.avgMs)}</span>
        </span>
      )}
      <input
        type="checkbox"
        role="switch"
        checked={on && p.available}
        disabled={!p.available}
        onChange={(e) => onToggle(e.target.checked)}
        aria-label={`Use ${providerName(p.id)}`}
      />
    </label>
  );
}

function OffCell({ off, total = 0 }: { off?: SourceEffect | 'off'; total?: number }) {
  const title = 'If turned off: titles left without a trailer, and titles that drop to a fallback language';
  if (!off || off === 'off')
    return (
      <span className="win" title={title}>
        {off ? 'off' : '–'}
      </span>
    );
  const [without, fallback, unchecked] = sourceCell(off, total);
  return (
    <span className="win" title={title}>
      <span className={off.without >= BIG_LOSS ? 'big' : ''}>{without}</span>
      {fallback && <span>{fallback}</span>}
      {unchecked && <span>{unchecked}</span>}
    </span>
  );
}

/** How current the "If turned off" column is. */
const sourceAge = (s: SourceImpact | undefined): string => {
  if (!s) return '';
  if (s.status === 'running')
    return ` · counting “If turned off”… ${s.total ? Math.round((s.done / s.total) * 100) : 0}%`;
  return s.status === 'done' && s.at ? ` · “If turned off” ${checkedAt(s.at)}` : '';
};

const errorsByPath = (issues: ValidationIssue[]) =>
  Object.fromEntries(issues.map((i) => [i.path, i.message]));

function ProfileTile({
  profile,
  active,
  language,
  onSelect,
}: {
  profile: Profile;
  active: boolean;
  language: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={profile.name}
      className="pf"
      style={{ ['--h' as string]: avatarHue(profile.id) }}
      onClick={onSelect}
      data-profile={profile.id}
    >
      <span className="av" aria-hidden="true">
        {initials(profile.name)}
      </span>
      <b>{profile.name}</b>
      <small>{language}</small>
    </button>
  );
}

function Overrides({ overrides, reload }: { overrides: Override[]; reload: () => void }) {
  // Detail links here with the title filled in (`?override=tt…&kind=show#overrides`).
  const prefill = new URLSearchParams(window.location.search);
  const [imdbId, setImdbId] = useState(() => prefill.get('override') ?? '');
  const [appleId, setAppleId] = useState('');
  const [kind, setKind] = useState<'movie' | 'show'>(() =>
    prefill.get('kind') === 'show' ? 'show' : 'movie',
  );
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.setOverride({ imdbId: imdbId.trim(), appleId: appleId.trim(), kind });
      setImdbId('');
      setAppleId('');
      reload();
    } catch (err) {
      setError((err as ApiError).issues[0]?.message ?? (err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="overrides" className="sub-section">
      <h3>Apple ID overrides</h3>
      <small>
        Last resort for titles the id map does not map to Apple TV (new releases). The id is in the page URL
        on tv.apple.com, e.g.{' '}
        <span className="mono">…/movie/die-odyssee/umc.cmc.6eajl34lcx7px4ru72dciw40r</span>. It applies to the
        next request.
      </small>
      {overrides.length > 0 && (
        <table aria-label="Apple ID overrides">
          <thead>
            <tr>
              <th>IMDb ID</th>
              <th>Apple TV ID</th>
              <th aria-label="Remove" />
            </tr>
          </thead>
          <tbody>
            {overrides.map((o) => (
              <tr key={o.imdbId}>
                <td className="mono">{o.imdbId}</td>
                <td className="mono" title={`${o.appleId} (${o.kind})`}>
                  {o.appleId}
                </td>
                <td>
                  <button
                    className="btn danger"
                    style={{ minHeight: 36, padding: '0 10px' }}
                    onClick={() => api.deleteOverride(o.imdbId).then(reload)}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form className="overrideForm" onSubmit={add}>
        <input
          placeholder="IMDb ID (tt33764258)"
          value={imdbId}
          onChange={(e) => setImdbId(e.target.value)}
          aria-label="IMDb ID"
          required
        />
        <input
          placeholder="Apple TV ID (umc.cmc.…)"
          value={appleId}
          onChange={(e) => setAppleId(e.target.value)}
          aria-label="Apple TV ID"
          required
        />
        <select value={kind} onChange={(e) => setKind(e.target.value as 'movie' | 'show')} aria-label="Kind">
          <option value="movie">movie</option>
          <option value="show">show</option>
        </select>
        <button className="btn" disabled={busy}>
          <Icon name="plus" /> Add
        </button>
      </form>
      {error && <div className="notice error">{error}</div>}
    </div>
  );
}

export function SettingsPage() {
  const toast = useToast();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selected, setSelected] = useState<string>();
  const [draft, setDraft] = useState<Settings>();
  const [name, setName] = useState('');
  const [providers, setProviders] = useState<ProviderStatus[]>([]);
  const [overrides, setOverrides] = useState<Override[]>([]);
  const [addonStats, setAddonStats] = useState<AddonStat[]>([]);
  const [stats, setStats] = useState<ProviderStats>();
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ tone: 'ok' | 'error'; text: string }>();
  const [saving, setSaving] = useState(false);
  const [newAddon, setNewAddon] = useState('');
  const [newFallback, setNewFallback] = useState('');
  const [editOrder, setEditOrder] = useState(false);
  const [current, setCurrent] = useState<string>('profile');
  const [newName, setNewName] = useState('');
  const [newLanguage, setNewLanguage] = useState('');
  const [defaultLanguage, setDefaultLanguage] = useState('en-US');
  const [newError, setNewError] = useState<string>();
  const newDialog = useRef<HTMLDialogElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);

  const profile = profiles.find((p) => p.id === selected);
  const impact = useSettingsImpact(profile?.id, profile?.settings, draft);
  const turnedOff = useSourceImpact(profile?.id, profile?.settings);
  const coverageOf = useCoverage(draft ? [draft.preferredLanguage] : []);

  const loadAll = useCallback(async () => {
    // Addon statistics read most of the history: they fill in when ready instead of holding the first render back.
    api
      .addonStats()
      .then(setAddonStats)
      .catch(() => undefined);
    const [p, prov, ov] = await Promise.all([api.profiles(), api.providers(), api.overrides()]);
    api
      .session()
      .then((s) => setDefaultLanguage(s.defaultLanguage))
      .catch(() => undefined);
    setProfiles(p);
    setProviders(prov);
    setOverrides(ov);
    setSelected((s) => (s && p.some((x) => x.id === s) ? s : p[0]?.id));
  }, []);

  useEffect(() => {
    loadAll().catch((e: ApiError) => setMessage({ tone: 'error', text: e.message }));
  }, [loadAll]);

  useEffect(() => {
    if (profile) {
      setDraft(structuredClone(profile.settings));
      setName(profile.name);
      setErrors({});
      setMessage(undefined);
    }
  }, [profile?.id, profile?.settings, profile?.name]);

  // The 7-day numbers per source depend on what the language supports.
  useEffect(() => {
    if (!draft) return;
    api
      .providerStats(draft.preferredLanguage)
      .then(setStats)
      .catch(() => undefined);
  }, [draft?.preferredLanguage]);

  // Section index: highlight the section in view; honour #hash on arrival.
  useEffect(() => {
    if (!draft) return;
    revealId(window.location.hash.slice(1));
    const targets = SECTIONS.map(([id]) => document.getElementById(id)).filter((e): e is HTMLElement => !!e);
    const io = new IntersectionObserver(
      (entries) => {
        const visible = entries
          .filter((e) => e.isIntersecting)
          .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
        if (visible) setCurrent(visible.target.id);
      },
      { rootMargin: '-10% 0px -70% 0px' },
    );
    targets.forEach((t) => io.observe(t));
    return () => io.disconnect();
  }, [!!draft]);

  const dirty = useMemo(
    () => !!profile && !!draft && (!sameJson(draft, profile.settings) || name !== profile.name),
    [draft, profile, name],
  );

  if (!profile || !draft) {
    return (
      <div className="shell page">
        {message ? (
          <div className="notice error">{message.text}</div>
        ) : (
          <span className="muted">Loading…</span>
        )}
      </div>
    );
  }
  const set = (change: Partial<Settings>) => setDraft({ ...draft, ...change });

  async function save() {
    setSaving(true);
    setMessage(undefined);
    setErrors({});
    try {
      const saved = await api.saveProfile(profile!.id, { name, settings: draft });
      setProfiles((list) => list.map((p) => (p.id === saved.id ? saved : p)));
      setMessage({
        tone: 'ok',
        text: 'Saved. Earlier answers can stay until the index rebuilds them and the client cache expires.',
      });
      toast('Settings saved');
    } catch (e) {
      const err = e as ApiError;
      setErrors(errorsByPath(err.issues));
      setMessage({ tone: 'error', text: err.issues.length ? 'Some settings are invalid.' : err.message });
    } finally {
      setSaving(false);
    }
  }

  function choose(id: string) {
    if (id === selected) return;
    if (dirty && !window.confirm('Discard unsaved changes to this profile?')) return;
    setSelected(id);
  }

  /**
   * A new language brings that language's default sources, unless the list was changed by hand (it then no longer equals
   * the old language's defaults). The server applies the same rule when the settings are saved.
   */
  async function changeLanguage(tag: string) {
    const previous = draft!.preferredLanguage;
    set({ preferredLanguage: tag });
    if (!isValidTag(tag) || tag === previous) return;
    await loadCoverage([previous, tag]);
    const [before, after] = [coverageOf(previous), coverageOf(tag)];
    // Opt-in providers do not count as an edit (same rule as the server's).
    const on = new Set(draft!.enabledProviders.filter((id) => !before?.optIn.includes(id)));
    if (
      before &&
      after &&
      before.defaultProviders.length === on.size &&
      before.defaultProviders.every((id) => on.has(id))
    ) {
      setDraft((d) =>
        d && d.preferredLanguage === tag ? { ...d, enabledProviders: after.defaultProviders } : d,
      );
    }
  }

  function openNewDialog() {
    if (dirty && !window.confirm('Discard unsaved changes to this profile?')) return;
    setNewLanguage(defaultLanguage);
    setNewError(undefined);
    newDialog.current?.showModal();
  }

  async function createProfile(e: FormEvent) {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return setNewError('Give the profile a name.');
    try {
      const created = await api.createProfile(trimmed, newLanguage || undefined);
      await loadAll();
      setSelected(created.id);
      newDialog.current?.close();
      setNewName('');
      setNewError(undefined);
      toast(`Profile “${created.name}” created`);
    } catch (err) {
      setNewError((err as ApiError).issues[0]?.message ?? (err as Error).message);
    }
  }

  async function removeProfile() {
    try {
      await api.deleteProfile(profile!.id);
      deleteDialog.current?.close();
      await loadAll();
      toast('Profile deleted');
    } catch (err) {
      deleteDialog.current?.close();
      setMessage({ tone: 'error', text: (err as ApiError).message });
    }
  }

  const providerOn = (id: string) => draft.enabledProviders.includes(id);
  const toggleProvider = (id: string, on: boolean) =>
    set({
      enabledProviders: on ? [...draft.enabledProviders, id] : draft.enabledProviders.filter((p) => p !== id),
    });
  // Core (default) per language: from the provider's table entry for the base language, else the fallback set.
  const tableLanguages = new Set(providers.flatMap((p) => p.coreLanguages));
  const coreByDefault = (p: ProviderStatus) =>
    tableLanguages.has(base) ? p.coreLanguages.includes(base) : p.coreFallback;
  const isCore = (p: ProviderStatus) => draft.coreOverrides?.[p.id] ?? coreByDefault(p);
  // Only deviations from the language's defaults are stored.
  const setCore = (p: ProviderStatus, core: boolean) => {
    const next = { ...draft.coreOverrides };
    if (core === coreByDefault(p)) delete next[p.id];
    else next[p.id] = core;
    set({ coreOverrides: next });
  };
  // Core sources ask per language; packs cover a few languages. Packs for other languages fold away.
  const base = draft.preferredLanguage.split('-')[0]!.toLowerCase();
  const listed = providers.filter((p) => p.kind !== 'discovery' && p.id !== ADDON);
  const core = listed.filter((p) => !Array.isArray(p.languages));
  const packs = listed.filter((p) => Array.isArray(p.languages) && p.languages.includes(base));
  const other = listed.filter((p) => Array.isArray(p.languages) && !p.languages.includes(base));
  const otherLanguages = [
    ...new Set(other.flatMap((p) => (Array.isArray(p.languages) ? p.languages : []))),
  ].filter((l) => l !== base);
  const otherOn = other.filter((p) => p.available && providerOn(p.id)).length;
  const enabledCount = listed.filter((p) => p.available && providerOn(p.id)).length;
  const addon = providers.find((p) => p.id === ADDON);
  const row = (p: ProviderStatus) => (
    <ProviderRow
      key={p.id}
      p={p}
      on={providerOn(p.id)}
      onToggle={(on) => toggleProvider(p.id, on)}
      core={isCore(p)}
      onCore={(core) => setCore(p, core)}
      stat={stats?.providers.find((x) => x.id === p.id)}
      off={
        profile.settings.enabledProviders.includes(p.id) ? turnedOff?.result?.sources[p.id] : ('off' as const)
      }
      total={turnedOff?.result?.total}
    />
  );
  const locked = profile.managed !== null;
  const changes = changeCount(profile.settings, draft, name !== profile.name);
  const effect = saveSummary(impact.state);
  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(profile.manifestUrl);
      toast('Manifest URL copied');
    } catch {
      toast('Copy failed: select the URL instead');
    }
  };

  return (
    <div className="shell page settings">
      <div className="s-title">
        <h1>Settings</h1>
      </div>
      <div className="layout">
        <aside className="index" aria-label="Settings sections">
          {SECTIONS.map(([id, label, icon]) => (
            <a
              key={id}
              href={`#${id}`}
              className={current === id ? 'current' : ''}
              aria-current={current === id ? 'true' : undefined}
              onClick={(e) => {
                e.preventDefault();
                window.history.replaceState(null, '', `#${id}`);
                revealId(id);
              }}
            >
              <Icon name={icon} /> {label}
            </a>
          ))}
        </aside>
        <div className="editor">
          <ConnectSection profile={profile} onCopy={() => void copyUrl()} />
          <section id="profile">
            <h2>Profile</h2>
            <div className="profiles">
              {/* A plain group of toggle buttons: "+ New" is an action, not a choice, so it stays outside. */}
              <div className="profile-group" role="group" aria-label="Profile">
                {profiles.map((p) => (
                  <ProfileTile
                    key={p.id}
                    profile={p}
                    active={p.id === profile.id}
                    language={p.id === profile.id ? draft.preferredLanguage : p.settings.preferredLanguage}
                    onSelect={() => choose(p.id)}
                  />
                ))}
              </div>
              <button type="button" className="pf add" aria-label="New profile" onClick={openNewDialog}>
                <span className="av" aria-hidden="true">
                  <Icon name="plus" />
                </span>
                <b>New</b>
              </button>
            </div>
            <div id="connect">
              <label htmlFor="url">Manifest URL</label>
              <div className="flex">
                <input
                  type="text"
                  id="url"
                  readOnly
                  value={profile.manifestUrl}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button type="button" id="copy" className="btn" onClick={copyUrl}>
                  <Icon name="copy" /> Copy
                </button>
              </div>
              <small>
                Paste it in AIOMetadata under Configure → Providers → Trailer provider → “Addon”. Changes can
                take a day to appear in your client.
              </small>
            </div>
            {profile.managed && (
              <div className="notice warn" id="managed">
                {profile.managed === 'env'
                  ? 'This profile is managed by environment variables (PROFILE_ID, PROFILE_LANGUAGE, PROFILE_PROVIDERS and the other PROFILE_* variables). It is read-only here: change the variables and restart TrailerDock.'
                  : 'This profile is managed by the CONFIG_FILE. It is read-only here: edit the file and restart TrailerDock.'}
              </div>
            )}
            <Fold title="Rename or delete profile" id="manage" open={!!errors['name']}>
              <Lock locked={locked}>
                <div className="profile-actions">
                  <label className="field">
                    Profile name
                    <input
                      value={name}
                      maxLength={60}
                      onChange={(e) => setName(e.target.value)}
                      aria-label="Profile name"
                    />
                    {errors['name'] && <small className="error">{errors['name']}</small>}
                  </label>
                  {profiles.length > 1 && (
                    <button
                      type="button"
                      className="btn danger"
                      onClick={() => deleteDialog.current?.showModal()}
                    >
                      <Icon name="trash" /> Delete “{profile.name}”
                    </button>
                  )}
                </div>
              </Lock>
            </Fold>
          </section>

          <Lock locked={locked}>
            <section id="preferences">
              <h2>Preferences</h2>
              <div className="fields">
                <label className="field">
                  Preferred language
                  <LanguageSelect
                    value={draft.preferredLanguage}
                    onChange={(tag) => void changeLanguage(tag)}
                  />
                  {errors['preferredLanguage'] && (
                    <small className="error">{errors['preferredLanguage']}</small>
                  )}
                </label>
                <label className="field">
                  Quality
                  <select
                    value={String(draft.preferredQuality)}
                    onChange={(e) =>
                      set({
                        preferredQuality: (e.target.value === 'best-compatible'
                          ? 'best-compatible'
                          : Number(e.target.value)) as Settings['preferredQuality'],
                      })
                    }
                  >
                    {QUALITIES.map((q) => (
                      <option key={q} value={String(q)}>
                        {qualityLabel(q)}
                      </option>
                    ))}
                  </select>
                  {errors['preferredQuality'] && (
                    <small className="error">{errors['preferredQuality']}</small>
                  )}
                </label>
                <label className="field">
                  Max trailers
                  <select
                    value={draft.maxTrailers}
                    onChange={(e) => set({ maxTrailers: Number(e.target.value) })}
                  >
                    {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                  {errors['maxTrailers'] && <small className="error">{errors['maxTrailers']}</small>}
                </label>
                <label className="field">
                  Max trailers per series
                  <select
                    value={draft.maxTrailersSeries}
                    onChange={(e) => set({ maxTrailersSeries: Number(e.target.value) })}
                  >
                    {Array.from({ length: 20 }, (_, i) => i + 1).map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                  {errors['maxTrailersSeries'] && (
                    <small className="error">{errors['maxTrailersSeries']}</small>
                  )}
                </label>
              </div>
              <LanguageHint tag={draft.preferredLanguage} />
              <div className="srow">
                <span className="left">
                  <label htmlFor="fallback">Allow fallback</label>
                  <small>
                    <span id="fallbackOrder">
                      {fallbackSummary(draft.fallbackEnabled, draft.fallbackLanguages)}
                    </span>
                    {' · '}
                    <button
                      type="button"
                      className="linkbtn"
                      id="editOrder"
                      aria-expanded={editOrder || !!errors['fallbackLanguages']}
                      aria-controls="fallbacks"
                      onClick={() => setEditOrder(!editOrder)}
                    >
                      {editOrder ? 'Done' : 'Edit order'}
                    </button>
                  </small>
                </span>
                <input
                  id="fallback"
                  type="checkbox"
                  role="switch"
                  checked={draft.fallbackEnabled}
                  onChange={(e) => set({ fallbackEnabled: e.target.checked })}
                />
              </div>
              {(editOrder || !!errors['fallbackLanguages']) && (
                <div id="fallbacks" className={draft.fallbackEnabled ? '' : 'dim'}>
                  <small>
                    Tried in this order when the preferred language is missing (for a series, after the
                    original language). Off: the answer is empty rather than a wrong language.
                  </small>
                  {draft.fallbackLanguages.length === 0 && <small>No fallback languages.</small>}
                  <ol>
                    {draft.fallbackLanguages.map((tag, i) => (
                      <li className="flex" key={tag}>
                        <span className="grow">
                          <b>{tag}</b> <span className="muted">{languageName(tag)}</span>
                        </span>
                        <button
                          type="button"
                          className="square"
                          aria-label={`Move ${tag} up`}
                          disabled={i === 0}
                          onClick={() =>
                            set({ fallbackLanguages: moveItem(draft.fallbackLanguages, i, i - 1) })
                          }
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="square"
                          aria-label={`Move ${tag} down`}
                          disabled={i === draft.fallbackLanguages.length - 1}
                          onClick={() =>
                            set({ fallbackLanguages: moveItem(draft.fallbackLanguages, i, i + 1) })
                          }
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="square danger"
                          aria-label={`Remove ${tag}`}
                          onClick={() =>
                            set({ fallbackLanguages: draft.fallbackLanguages.filter((t) => t !== tag) })
                          }
                        >
                          <Icon name="x" />
                        </button>
                      </li>
                    ))}
                  </ol>
                  <LanguageSelect
                    value={newFallback}
                    exclude={[...draft.fallbackLanguages, draft.preferredLanguage]}
                    placeholder="Add language…"
                    onChange={(tag) => {
                      if (isValidTag(tag)) {
                        set({ fallbackLanguages: [...draft.fallbackLanguages, tag] });
                        setNewFallback('');
                      }
                    }}
                  />
                  {errors['fallbackLanguages'] && (
                    <small className="error">{errors['fallbackLanguages']}</small>
                  )}
                </div>
              )}
              <label className="srow">
                <span className="left">
                  Series: fill missing seasons with other languages
                  <small>
                    A season without a trailer in the preferred language gets one in the original language,
                    then in the fallback languages above (the stream name shows the language). Seasons that
                    have a preferred-language trailer keep it. This is separate from the fallback switch: that
                    one still decides a series that has no trailer in the preferred language at all.
                  </small>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  id="fillMissingSeasons"
                  checked={!!draft.fillMissingSeasons}
                  onChange={(e) => set({ fillMissingSeasons: e.target.checked })}
                />
              </label>
              <label className="srow">
                <span className="left">
                  Series: latest season first
                  <small>
                    Default is spoiler-safe: series and season 1 trailers first, then in season order. One
                    trailer per season comes first.
                  </small>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  id="latestSeasonFirst"
                  checked={!!draft.latestSeasonFirst}
                  onChange={(e) => set({ latestSeasonFirst: e.target.checked })}
                />
              </label>
              <label className="srow">
                <span className="left">
                  Last resort: language unknown
                  <small>
                    When a title would have no trailer at all, offer one whose audio language no source states
                    (named "??"). Never used when a trailer in the preferred or a fallback language exists.
                    Titles in Insights › Gaps can allow it one by one.
                  </small>
                </span>
                <input
                  type="checkbox"
                  role="switch"
                  id="unknownLanguageLastResort"
                  checked={!!draft.unknownLanguageLastResort}
                  onChange={(e) => set({ unknownLanguageLastResort: e.target.checked })}
                />
              </label>
              <ImpactPanel
                state={impact.state}
                error={impact.error}
                language={languageName(base)}
                notes={bounds(profile.settings, draft)}
                onRetry={impact.retry}
              />
            </section>

            <section id="sources">
              <div className="sectionTitle">
                <h2>Providers</h2>
                <small>
                  {enabledCount} enabled
                  {sourceAge(turnedOff)}
                </small>
              </div>
              <div className="srowHead" aria-hidden="true">
                <span>Source</span>
                <span>If turned off</span>
                <span>Last 7 days</span>
                <span>Speed</span>
              </div>
              {[...core, ...packs].map(row)}
              {other.length > 0 && (
                <Fold
                  id="otherPacks"
                  title={`${other.length} pack${other.length === 1 ? '' : 's'} for other languages`}
                  summary={`${otherLanguages.map((l) => languageName(l)).join(', ')} · ${otherOn ? `${otherOn} on` : 'all off'}`}
                >
                  {other.map(row)}
                </Fold>
              )}
              {errors['enabledProviders'] && <small className="error">{errors['enabledProviders']}</small>}
              <small className="note">
                Core sources decide when an answer is final. “If turned off”: titles that would have no
                trailer, and titles that would drop from the preferred to a fallback language, with the saved
                settings and what the sources answered so far (at most this: fallback sources may fill gaps
                later). “Films only” sources are skipped for series.
              </small>
              <small className="note">
                Status, latency and unique wins per source:{' '}
                <Link to="/insights#sources">Insights → Sources</Link>.
              </small>
            </section>
          </Lock>

          {/* Outside the lock: a dry run saves nothing, so it also works for a profile the environment manages. */}
          <section id="dryrun" className="dryrun">
            <h3>
              Try these settings on a title <span className="pill new">New</span>
            </h3>
            <small>
              Shows what this profile would answer with the settings above, before you save. Uses the index
              only, no upstream requests.
            </small>
            <TitleTester profileId={profile.id} settings={draft} button="Preview answer" />
          </section>

          <Fold
            id="advanced"
            title="Advanced"
            summary={`generic addons ${draft.addonUrls.length} · output · Apple ID overrides ${overrides.length}`}
          >
            <Lock locked={locked}>
              <div id="addons" className="sub-section">
                <h3>Generic addons</h3>
                <small>
                  Manifest or base URLs of compatible Stremio trailer addons, e.g. https://addon.example/. A
                  personal token in the URL is not shown in the history.
                </small>
                {addon && row(addon)}
                <div>
                  {draft.addonUrls.map((url, i) => {
                    const stat = addonStats.find((a) => a.host === hostOf(url));
                    return (
                      <div className="addon-row" key={url}>
                        <div className="flex">
                          <input readOnly value={url} aria-label={`Addon URL ${i + 1}`} />
                          <button
                            type="button"
                            className="square danger"
                            aria-label={`Remove ${url}`}
                            onClick={() => set({ addonUrls: draft.addonUrls.filter((_, j) => j !== i) })}
                          >
                            <Icon name="x" />
                          </button>
                          {errors[`addonUrls.${i}`] && (
                            <small className="error">{errors[`addonUrls.${i}`]}</small>
                          )}
                        </div>
                        <small className="addon-stat">
                          {stat ? addonSummary(stat) : 'No runs in the last 7 days yet.'}
                        </small>
                        {stat && isYoutubeOnly(stat) && (
                          <small className="addon-hint" role="note">
                            <Icon name="alert" /> {YOUTUBE_ONLY_HINT}
                          </small>
                        )}
                      </div>
                    );
                  })}
                  <div className="flex">
                    <input
                      placeholder="https://addon.example/"
                      value={newAddon}
                      onChange={(e) => setNewAddon(e.target.value)}
                      aria-label="New addon URL"
                    />
                    <button
                      type="button"
                      className="btn"
                      disabled={!newAddon.trim()}
                      onClick={() => {
                        set({ addonUrls: [...draft.addonUrls, newAddon.trim()] });
                        setNewAddon('');
                      }}
                    >
                      <Icon name="plus" /> URL
                    </button>
                  </div>
                </div>
              </div>

              <div id="output" className="sub-section">
                <h3>
                  Output <span className="count">Experimental</span>
                </h3>
                <label className="srow">
                  <span>
                    Also return meta.links (Fusion format)
                    <small>
                      Not verified with any client. AIOMetadata and the clients behind it read trailerStreams
                      only.
                    </small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={draft.output.links}
                    onChange={(e) => set({ output: { ...draft.output, links: e.target.checked } })}
                  />
                </label>
                <label className="srow">
                  <span>
                    Add the stream resource to the manifest
                    <small>
                      AIOMetadata switches to the stream endpoint as soon as the manifest has one and caches
                      that choice for 24 hours. Leave off for AIOMetadata.
                    </small>
                  </span>
                  <input
                    type="checkbox"
                    role="switch"
                    checked={draft.output.streamResource}
                    onChange={(e) => set({ output: { ...draft.output, streamResource: e.target.checked } })}
                  />
                </label>
              </div>
            </Lock>

            <Overrides overrides={overrides} reload={() => void api.overrides().then(setOverrides)} />
          </Fold>
        </div>
      </div>

      <div className={`save${dirty || message ? '' : ' clean'}`}>
        <div className="shell">
          <span
            id="state"
            role="status"
            className={message?.tone === 'error' ? 'error' : dirty ? 'dirty' : ''}
          >
            {message ? (
              message.text
            ) : dirty ? (
              <>
                {changes} change{changes === 1 ? '' : 's'}
                {effect.map((e) => (
                  <span key={e.text}>
                    {' · '}
                    <b className={`effect ${e.tone}`}>{e.text}</b>
                  </span>
                ))}
              </>
            ) : (
              'All changes saved'
            )}
          </span>
          <button
            className="btn"
            disabled={!dirty || saving}
            onClick={() => {
              setDraft(structuredClone(profile.settings));
              setName(profile.name);
              setErrors({});
              setMessage(undefined);
            }}
          >
            Discard
          </button>
          <button className="btn primary" disabled={!dirty || saving} onClick={save}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      <dialog
        ref={newDialog}
        aria-labelledby="newTitle"
        onClick={(e) => e.target === newDialog.current && newDialog.current.close()}
      >
        <form onSubmit={createProfile}>
          <div className="head">
            <h2 id="newTitle">New profile</h2>
            <button
              type="button"
              className="square"
              aria-label="Close"
              onClick={() => newDialog.current?.close()}
            >
              <Icon name="x" />
            </button>
          </div>
          <p>A profile starts with the default settings and gets its own manifest URL.</p>
          <label className="field">
            Language
            <LanguageSelect value={newLanguage} onChange={setNewLanguage} />
            <LanguageHint tag={newLanguage} />
          </label>
          <input
            aria-label="Profile name"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={60}
            placeholder="Profile name, e.g. Kids"
            autoFocus
          />
          {newError && (
            <small className="error" role="alert">
              {newError}
            </small>
          )}
          <div className="flex buttons">
            <button type="button" className="btn" onClick={() => newDialog.current?.close()}>
              Cancel
            </button>
            <button className="btn primary">Create</button>
          </div>
        </form>
      </dialog>
      <dialog
        ref={deleteDialog}
        aria-labelledby="delTitle"
        onClick={(e) => e.target === deleteDialog.current && deleteDialog.current.close()}
      >
        <div className="head">
          <h2 id="delTitle">Delete “{profile.name}”?</h2>
          <button
            type="button"
            className="square"
            aria-label="Close"
            onClick={() => deleteDialog.current?.close()}
          >
            <Icon name="x" />
          </button>
        </div>
        <p>
          Its manifest URL stops working. AIOMetadata configs that use it get no trailers until they point to
          another profile.
        </p>
        <div className="flex buttons">
          <button type="button" className="btn" onClick={() => deleteDialog.current?.close()}>
            Cancel
          </button>
          <button
            type="button"
            className="btn primary danger"
            onClick={removeProfile}
            style={{ background: 'var(--red)', color: 'var(--bg)' }}
          >
            Delete
          </button>
        </div>
      </dialog>
    </div>
  );
}
