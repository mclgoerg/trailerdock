import { useEffect, useState } from 'react';
import { api } from './lib/api';
import { initials } from './lib/avatar';
import { applyTheme, readTheme, saveTheme, type ThemeMode } from './lib/theme';
import type { SessionInfo } from './lib/types';
import { Icon, Logo } from './components/Icon';
import { PlayerProvider, ToastProvider } from './components/Player';
import { DetailPage } from './pages/DetailPage';
import { HistoryPage } from './pages/HistoryPage';
import { HomePage } from './pages/HomePage';
import { InsightsPage } from './pages/InsightsPage';
import { LibraryPage } from './pages/LibraryPage';
import { SettingsPage } from './pages/SettingsPage';
import { TitlePage } from './pages/TitlePage';
import { Link, useRouter } from './router';

async function logout(session: SessionInfo) {
  // Behind a proxy the proxy owns the session: sign-out is its logout page, there is nothing to end here.
  if (session.authMode === 'proxy') {
    window.location.href = session.logoutUrl || '/';
    return;
  }
  await fetch('/auth/logout', { method: 'POST', headers: { 'X-TrailerDock': '1' }, redirect: 'manual' });
  window.location.href = '/';
}

export function App() {
  const { path } = useRouter();
  const [theme, setTheme] = useState<ThemeMode>(() => readTheme());
  const [session, setSession] = useState<SessionInfo>();
  const [error, setError] = useState<string>();

  useEffect(() => {
    applyTheme(theme);
    saveTheme(theme);
  }, [theme]);
  useEffect(() => {
    api.session().then(setSession, (e: Error) => setError(e.message));
  }, []);

  const detail = /^\/history\/([0-9a-f]{8})$/.exec(path);
  const title = /^\/title\/(movie|series)\/(tt\d+)$/.exec(path);
  const tab = path.startsWith('/settings')
    ? 'settings'
    : path.startsWith('/history')
      ? 'history'
      : path.startsWith('/insights')
        ? 'insights'
        : path.startsWith('/library') || path.startsWith('/title')
          ? 'library'
          : 'home';
  const user = session?.user?.name ?? session?.user?.email;

  return (
    <ToastProvider>
      <PlayerProvider>
        <header className="top">
          <div className="shell">
            <Link to="/" className="brand">
              <Logo />
              TrailerDock
            </Link>
            <nav className="main" aria-label="Main">
              <Link to="/" aria-current={tab === 'home' ? 'page' : undefined}>
                <Icon name="home" /> Home
              </Link>
              <Link to="/library" aria-current={tab === 'library' ? 'page' : undefined}>
                <Icon name="library" /> Library
              </Link>
              <Link to="/history" aria-current={tab === 'history' ? 'page' : undefined}>
                <Icon name="history" /> History
              </Link>
              <Link to="/insights" aria-current={tab === 'insights' ? 'page' : undefined}>
                <Icon name="sparkle" /> Insights
              </Link>
              <Link to="/settings" aria-current={tab === 'settings' ? 'page' : undefined}>
                <Icon name="settings" /> Settings
              </Link>
            </nav>
            <div className="flex">
              <label className="appearance" title="Appearance">
                <Icon name="theme" />
                <select
                  id="theme"
                  aria-label="Appearance"
                  value={theme}
                  onChange={(e) => setTheme(e.target.value as ThemeMode)}
                >
                  <option value="dark">Dark</option>
                  <option value="light">Light</option>
                  <option value="system">System</option>
                </select>
              </label>
              <Link to="/settings" className="avatar" aria-label={`${user ?? 'Account'}, settings`}>
                {initials(user ?? '?')}
              </Link>
              {session && !session.authDisabled && (session.authMode !== 'proxy' || session.logoutUrl) && (
                <button id="exit" onClick={() => void logout(session)} aria-label="Sign out">
                  <Icon name="logout" />
                  <span className="username">{user ? 'Sign out' : ''}</span>
                </button>
              )}
            </div>
          </div>
        </header>
        {session?.authDisabled && (
          <div className="banner">
            Authentication is disabled (development mode). Never run like this in production.
          </div>
        )}
        <main>
          <div className="shell-wrap">
            {error && (
              <div className="shell">
                <div className="notice error">{error}</div>
              </div>
            )}
            {detail ? (
              <DetailPage id={detail[1]!} />
            ) : title ? (
              <TitlePage key={path} type={title[1] as 'movie' | 'series'} imdbId={title[2]!} />
            ) : tab === 'settings' ? (
              <SettingsPage />
            ) : tab === 'history' ? (
              <HistoryPage />
            ) : tab === 'insights' ? (
              <InsightsPage />
            ) : tab === 'library' ? (
              <LibraryPage />
            ) : (
              <HomePage />
            )}
          </div>
        </main>
      </PlayerProvider>
    </ToastProvider>
  );
}
