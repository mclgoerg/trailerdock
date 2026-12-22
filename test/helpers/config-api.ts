import { buildWorld, worldRoutes, type MetaAnswer, type World } from './world.js';

/** Shared setup for the API tests: one world per test, closed by `close()` in afterEach. */
export function createApiHarness() {
  let world: World | undefined;
  const current = (): World => world!;
  const H = { 'x-trailerdock': '1' };

  async function open(env: Record<string, string> = {}, routes = worldRoutes()) {
    world = await buildWorld(routes, { AUTH_DISABLED: 'true', ...env });
    return world;
  }
  async function close() {
    await world?.app.close();
    world = undefined;
  }
  /** A JSON API call; non-GET requests carry the CSRF header. */
  async function api(method: string, url: string, payload?: unknown) {
    const res = await current().app.inject({
      method: method as never,
      url,
      headers:
        method === 'GET' ? {} : payload === undefined ? H : { ...H, 'content-type': 'application/json' },
      payload: payload as never,
    });
    return {
      res,
      body: res.body && res.headers['content-type']?.toString().includes('json') ? res.json() : res.body,
    };
  }
  const meta = async (id: string, type = 'movie') =>
    (await current().app.inject(`${current().base}/meta/${type}/${id}.json`)).json() as MetaAnswer;

  return { world: current, open, close, api, meta, H };
}
