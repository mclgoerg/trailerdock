const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · TrailerDock</title>
<meta name="color-scheme" content="dark light">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;padding:1rem;box-sizing:border-box;display:grid;place-items:center;min-height:100vh;background:#0f1420;color:#e8ecf4}
main{width:100%;max-width:30rem;box-sizing:border-box;padding:2rem;background:#1a2133;border-radius:12px;box-shadow:0 8px 30px #0006}
@media (max-width:420px){main{padding:1.25rem}}
h1{margin:0 0 .5rem;font-size:1.3rem}p{color:#b8c2d8}a,button{color:#fff;background:#3b6cf6;border:0;border-radius:8px;padding:.5rem 1rem;text-decoration:none;cursor:pointer;font:inherit}
code{background:#0f1420;padding:.1rem .35rem;border-radius:4px;overflow-wrap:anywhere}
@media (prefers-color-scheme:light){body{background:#f4f6fa;color:#1b2333}main{background:#fff;box-shadow:0 8px 30px #1b23331f}p{color:#4a5670}code{background:#e9edf5}[role=alert]{color:#b3261e!important}input{background:#fff!important;border-color:#a9b3c7!important}}</style></head><body><main>${body}</main></body></html>`;
}

export const notConfiguredPage = () =>
  page(
    'Sign-in not configured',
    `<h1>Sign-in not configured</h1><p>The web UI is locked until you choose how people sign in. Set one of these and restart:</p>
<ul><li><strong>Password:</strong> <code>ADMIN_PASSWORD_HASH</code> (create it with <code>node dist/cli.js hash-password</code>) or <code>ADMIN_PASSWORD</code> (12+ characters)</li>
<li><strong>OIDC</strong> (Pocket ID, Authelia, Keycloak, ...): <code>OIDC_ISSUER</code> and <code>OIDC_CLIENT_ID</code></li>
<li><strong>Reverse proxy:</strong> <code>AUTH_MODE=proxy</code> with <code>AUTH_PROXY_TRUSTED</code></li>
<li><strong>No UI at all:</strong> <code>UI_ENABLED=false</code> and manage everything with <code>PROFILE_*</code> variables or <code>CONFIG_FILE</code></li></ul>
<p>The addon endpoints (manifest, meta, hls, play) keep working.</p>`,
  );

export const loginPage = (options: { csrf: string; returnTo: string; error?: string }) =>
  page(
    'Sign in',
    `<h1>Sign in</h1>${options.error ? `<p role="alert" style="color:#ff9b9b">${esc(options.error)}</p>` : ''}<form method="post" action="/auth/login">
<input type="hidden" name="csrf" value="${esc(options.csrf)}"><input type="hidden" name="return_to" value="${esc(options.returnTo)}">
<p><label>Password<br><input type="password" name="password" autocomplete="current-password" autofocus required maxlength="1024" style="width:100%;box-sizing:border-box;margin-top:.25rem;padding:.5rem;border-radius:8px;border:1px solid #3b4660;background:#0f1420;color:inherit;font:inherit"></label></p>
<p><button type="submit">Sign in</button></p></form>`,
  );

export const proxyDeniedPage = (message: string) =>
  page('Sign-in required', `<h1>Sign-in required</h1><p>${esc(message)}</p>`);

export const forbiddenPage = (who: string | undefined) =>
  page(
    'Access denied',
    `<h1>Access denied</h1><p>${who ? `${esc(who)} is` : 'You are'} signed in, but not in a group that may use TrailerDock. Ask the owner to add you to the allowed group.</p><p><a href="/auth/login">Sign in as someone else</a></p>`,
  );

export const errorPage = (title: string, message: string) =>
  page(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p><p><a href="/auth/login">Try again</a></p>`);

export const misconfiguredPage = () =>
  page(
    'Sign-in misconfigured',
    `<h1>Sign-in misconfigured</h1><p>The identity provider rejected this client. The most likely cause: the OIDC client is <strong>confidential</strong> but <code>OIDC_CLIENT_SECRET</code> is empty. Set the secret, or switch the client to public, then try again.</p><p class="muted">Details are in the server log.</p>`,
  );
