import { buildApp } from './app.js';
import { loadEnv } from './config/env.js';
import { profileDefaults } from './settings/managed.js';

let env: ReturnType<typeof loadEnv>;
try {
  env = loadEnv();
} catch (error) {
  // A wrong setting stops the start with its name, not a stack trace.
  const issues = (error as { issues?: { path: (string | number)[]; message: string }[] }).issues;
  console.error(
    `Invalid configuration: ${issues ? issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : (error as Error).message}`,
  );
  process.exit(1);
}
// A stray rejection is logged, never fatal: the server must stay up during a warm run.
process.on('unhandledRejection', (reason) => {
  console.error(
    `unhandledRejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`,
  );
});
let built: ReturnType<typeof buildApp>;
try {
  built = buildApp(env, { warmCaches: true });
} catch (error) {
  // The managed profiles (PROFILE_*, CONFIG_FILE) and the sign-in settings are checked while the app is built.
  console.error(`Invalid configuration: ${(error as Error).message}`);
  process.exit(1);
}
const { app, services } = built;

// The manifest URL of every profile is the only way to get it without the UI: grep the log for `manifest.json`.
const base = env.PUBLIC_URL.replace(/\/+$/, '');
const profile = services.profiles.ensureDefault(profileDefaults(env));
services.profiles.list().forEach((p, i) => {
  const managed = services.managed.ids.get(p.id);
  app.log.info(
    `${i === 0 ? 'default profile' : 'profile'} "${p.name}"${managed ? ` (managed by ${managed})` : ''}: ${base}/p/${p.id}/manifest.json`,
  );
});

const warmed = services.indexAnswers!.warmup(profile);
if (warmed) app.log.info(`index: request path warmed with ${warmed} titles`);
try {
  await app.listen({ port: env.PORT, host: env.HOST });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

services.metrics.start();
const waiting = services.scheduler.size();
if (waiting) app.log.info(`index: ${waiting} titles waiting in the work list`);
const shutdown = () => {
  services.metrics.stop();
  // In-flight requests finish (a redeploy must not cost AIOMetadata its whole timeout); never wait forever.
  setTimeout(() => process.exit(0), 8000).unref();
  void app.close().then(() => process.exit(0));
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
