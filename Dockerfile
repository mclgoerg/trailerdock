FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY web ./web
COPY LICENSE ./
COPY licenses ./licenses
COPY scripts/collect-licenses.mjs ./scripts/collect-licenses.mjs
RUN npm run build && node scripts/collect-licenses.mjs web/dist/licenses.txt

FROM node:26-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# A known-good id map snapshot for a fresh install (the daily download replaces it). A local build never fails on it: without
# the files the instance downloads the map at its first start. The release workflow sets IDMAP_REQUIRED=true, so a published
# image always carries a verified snapshot.
FROM node:26-alpine AS idmap
ARG IDMAP_BASE=https://github.com/mclgoerg/trailerdock-data/releases/latest/download
# Change this value (e.g. the date) to fetch a newer snapshot instead of reusing the cached layer.
ARG IDMAP_SNAPSHOT=2026-12-22
ARG IDMAP_REQUIRED=false
WORKDIR /idmap
RUN node -e "\
const { createHash } = require('node:crypto'); const fs = require('node:fs');\
(async () => {\
  const get = async (f) => { const r = await fetch(process.env.IDMAP_BASE + '/' + f); if (!r.ok) throw new Error(f + ': ' + r.status); return Buffer.from(await r.arrayBuffer()); };\
  const [gz, manifest] = [await get('idmap.tsv.gz'), await get('manifest.json')];\
  if (createHash('sha256').update(gz).digest('hex') !== JSON.parse(manifest).sha256) throw new Error('sha256 mismatch');\
  fs.writeFileSync('idmap.tsv.gz', gz); fs.writeFileSync('manifest.json', manifest);\
})().catch((e) => { console.error('id map snapshot skipped: ' + e.message); if (process.env.IDMAP_REQUIRED === 'true') process.exit(1); });\
" || [ "$IDMAP_REQUIRED" != true ]

FROM node:26-alpine
# Take Alpine's security fixes, and drop npm: the runtime only needs `node`, and npm's bundled packages carry CVEs.
# Change APK_SNAPSHOT (e.g. the date) to upgrade again instead of reusing the cached layer.
ARG APK_SNAPSHOT=2026-12-29
RUN apk upgrade --no-cache && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
WORKDIR /app
ENV NODE_ENV=production PORT=7000 DATA_DIR=/data IDMAP_BUNDLE_DIR=/app/idmap-bundle
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist
COPY --from=idmap /idmap /app/idmap-bundle
COPY package.json LICENSE THIRD_PARTY_NOTICES.md ./
COPY scripts/build-idmap.mjs ./scripts/build-idmap.mjs
RUN chmod -R a+rX /app && mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 7000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
