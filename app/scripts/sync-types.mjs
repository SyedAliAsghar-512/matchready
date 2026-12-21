// Copies the canonical data contract into the app so the UI compiles on its own.
// Run after any change to shared/contracts/types.ts:  npm run sync-types
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '../../shared/contracts/types.ts');
const dst = resolve(here, '../src/lib/types.ts');
const header =
  '// COPY of shared/contracts/types.ts — do not edit here.\n' +
  '// Edit the shared file, then run `npm run sync-types` in app/.\n\n';
writeFileSync(dst, header + readFileSync(src, 'utf8'));
console.log('types.ts synced from shared/contracts/types.ts');
