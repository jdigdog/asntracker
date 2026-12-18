/** Regenerates openapi/openapi.json from the route table. Run: npm run openapi:build */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildOpenApi } from '../src/api/openapi';

const dir = join(import.meta.dirname, '../openapi');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'openapi.json'), JSON.stringify(buildOpenApi(), null, 2) + '\n');
console.log('wrote openapi/openapi.json');
