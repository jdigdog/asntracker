import { z } from 'zod';
import { CONTRACTS_VERSION } from '../version';
import { ROUTES, type RouteSpec } from './routes';
// Importing the barrel registers every schema with ids in the global registry.
import '../index';

type JsonSchema = Record<string, unknown>;

const COMPONENT = '#/components/schemas/';
const OPTS = { io: 'input', unrepresentable: 'any' } as const;

function rewriteRefs(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(rewriteRefs);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === '$schema' || k === '$id' || k === '$defs') continue;
      out[k] = k === '$ref' && typeof v === 'string' ? v.replace('#/$defs/', COMPONENT) : rewriteRefs(v);
    }
    return out;
  }
  return node;
}

/** JSON Schema for one zod schema: a $ref when the schema is a named component, inline otherwise. */
export function schemaRef(schema: z.ZodType): JsonSchema {
  const id = z.globalRegistry.get(schema)?.id;
  if (id) return { $ref: COMPONENT + id };
  return rewriteRefs(z.toJSONSchema(schema, OPTS)) as JsonSchema;
}

export function componentSchemas(): Record<string, JsonSchema> {
  const all = z.toJSONSchema(z.globalRegistry, { ...OPTS, uri: (id) => COMPONENT + id });
  const out: Record<string, JsonSchema> = {};
  for (const id of Object.keys(all.schemas).sort()) out[id] = rewriteRefs(all.schemas[id]) as JsonSchema;
  return out;
}

function operation(route: RouteSpec) {
  const responses: Record<string, unknown> = {};
  for (const [status, r] of Object.entries(route.responses)) {
    responses[status] = {
      description: r.description,
      content: { 'application/json': { schema: schemaRef(r.schema), example: r.example } },
    };
  }
  return {
    operationId: route.operationId,
    summary: route.summary,
    tags: [route.admin ? 'admin' : 'read'],
    security: [{ cloudflareAccess: [] }],
    ...(route.admin ? { 'x-required-role': 'admin' } : {}),
    parameters: route.params.map((p) => ({
      name: p.name,
      in: p.in,
      required: p.required,
      description: p.description,
      schema: schemaRef(p.schema),
    })),
    ...(route.requestBody
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: schemaRef(route.requestBody.schema), example: route.requestBody.example } },
          },
        }
      : {}),
    responses,
  };
}

/** The OpenAPI 3.1 document for every route in ROUTES. */
export function buildOpenApi(): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of ROUTES) {
    paths[r.path] ??= {};
    paths[r.path]![r.method] = operation(r);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Route monitor API',
      version: CONTRACTS_VERSION,
      description:
        'Read routes and /api/admin/* for the route monitor. Every request needs a valid Cloudflare Access token; ' +
        'admin routes need the admin role. Generated from packages/contracts/src/api/routes.ts; do not edit by hand.',
    },
    tags: [
      { name: 'read', description: 'Read-only views for viewers and admins.' },
      { name: 'admin', description: 'Admin back end. Every write appends one audit_log row.' },
    ],
    components: {
      securitySchemes: {
        cloudflareAccess: { type: 'apiKey', in: 'header', name: 'Cf-Access-Jwt-Assertion', description: 'Cloudflare Access JWT.' },
      },
      schemas: componentSchemas(),
    },
    paths,
  };
}
