#!/usr/bin/env node
// Generates the synthetic video library described in src/testing/corpus.ts.
// Usage: npm run build:scanner && node scripts/generateVideoCorpus.mjs <dir>
import { resolve } from 'node:path';
import { generateCorpus, EXPECTATIONS } from '../dist/testing/corpus.js';

const dir = resolve(process.argv[2] ?? 'video-corpus');
console.log(`Generating synthetic video corpus in ${dir}…`);
const t0 = Date.now();
const files = await generateCorpus(dir, (m) => console.log(m));
console.log(`${files.length} files in ${Math.round((Date.now() - t0) / 1000)} s.`);
console.log(`Expected findings:`);
for (const e of EXPECTATIONS) console.log(`  ${JSON.stringify(e)}`);
console.log(`\nScan it with: find-dupes scan ${dir} --strategies all  (add ",semantic" for CLIP)`);
