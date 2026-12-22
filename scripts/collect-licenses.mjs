// Writes the notices of everything the built web UI bundles, plus the project licence, to one text file
// (`web/dist/licenses.txt` in the image), so recipients of the JS bundle get them with it.
// Usage: node scripts/collect-licenses.mjs <output file>
import { readFileSync, writeFileSync } from 'node:fs';

const [out] = process.argv.slice(2);
if (!out) {
  console.error('usage: collect-licenses.mjs <output file>');
  process.exit(2);
}

// What `web/src` imports at build time (react, react-dom, hls.js) and what they bundle (scheduler), plus the font.
const BUNDLED = ['react', 'react-dom', 'scheduler', 'hls.js', '@fontsource-variable/inter'];
const read = (path) => readFileSync(path, 'utf8').trim();

const parts = ['TrailerDock\n\n' + read('LICENSE')];
for (const name of BUNDLED) {
  const { version } = JSON.parse(read(`node_modules/${name}/package.json`));
  parts.push(`${name} ${version}\n\n${read(`node_modules/${name}/LICENSE`)}`);
}
parts.push(`Apache License 2.0 (applies to hls.js)\n\n${read('licenses/Apache-2.0.txt')}`);
writeFileSync(out, parts.join(`\n\n${'='.repeat(78)}\n\n`) + '\n');
