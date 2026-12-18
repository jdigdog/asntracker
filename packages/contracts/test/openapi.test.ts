import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Validator } from '@seriousme/openapi-schema-validator';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildOpenApi } from '../src/api/openapi';
import { ROUTES } from '../src/index';

const committed = JSON.parse(readFileSync(join(import.meta.dirname, '../openapi/openapi.json'), 'utf8'));

describe('route spec', () => {
  it('committed openapi.json matches the route table (run npm run openapi:build)', () => {
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildOpenApi())));
  });

  it('is a valid OpenAPI 3.1 document', async () => {
    const validator = new Validator();
    const res = await validator.validate(structuredClone(committed));
    expect(res.errors ?? [], JSON.stringify(res.errors, null, 2)).toEqual([]);
    expect(res.valid).toBe(true);
  });

  it('has unique operation ids and admin routes only under /api/admin', () => {
    const ids = ROUTES.map((r) => r.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const r of ROUTES) {
      expect(r.path.startsWith('/api/admin')).toBe(r.admin);
      if (r.admin) expect(r.responses[403], r.operationId).toBeDefined();
      expect(r.path.startsWith('/api/health') || r.responses[401] !== undefined, r.operationId).toBe(true);
    }
  });

  it('covers every read route the API agent must build', () => {
    const paths = new Set(ROUTES.map((r) => `${r.method} ${r.path}`));
    for (const p of [
      'get /api/mesh',
      'get /api/regions/{regionId}/timeline',
      'get /api/samples/{sampleId}/path',
      'get /api/events/{eventId}/paths',
      'get /api/incidents',
      'get /api/regions/{regionId}/report',
      'get /api/admin/_modules',
      'post /api/admin/targets',
      'post /api/admin/targets/{targetId}/test',
      'get /api/admin/audit-log',
      'put /api/admin/settings/{key}',
      'get /api/admin/config/export',
      'post /api/admin/config/import',
    ]) {
      expect(paths.has(p), p).toBe(true);
    }
  });

  const cases = ROUTES.flatMap((r) => [
    ...Object.entries(r.responses).map(([status, res]) => ({ name: `${r.operationId} ${status}`, schema: res.schema, example: res.example })),
    ...(r.requestBody ? [{ name: `${r.operationId} body`, schema: r.requestBody.schema, example: r.requestBody.example }] : []),
  ]);
  it.each(cases)('$name example parses with its schema', ({ schema, example }) => {
    const parsed = schema.safeParse(example);
    expect(parsed.success, parsed.success ? '' : z.prettifyError(parsed.error)).toBe(true);
  });
});
