import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateClientSource } from './gen-api-lib';

const out = fileURLToPath(new URL('../src/api/generated.ts', import.meta.url));
writeFileSync(out, generateClientSource());
console.log(`ui: wrote ${out}`);
