import { z } from 'zod';

export const FieldType = z
  .enum(['string', 'text', 'integer', 'number', 'boolean', 'enum', 'timestamp', 'json', 'reference'])
  .meta({ id: 'FieldType' });
export type FieldType = z.infer<typeof FieldType>;

const identifier = z.string().regex(/^[a-z][a-z0-9_]*$/);

export const FieldSchema = z
  .object({
    /** API field name (camelCase). */
    name: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
    /** Database column (snake_case). */
    column: identifier,
    type: FieldType,
    label: z.string(),
    required: z.boolean(),
    readOnly: z.boolean(),
    /** Shown in list views. */
    listed: z.boolean(),
    filterable: z.boolean(),
    default: z.unknown().optional(),
    /** For enum fields. */
    options: z.array(z.string()).optional(),
    /** For reference fields: the referenced resource name. */
    references: z.string().optional(),
    help: z.string().optional(),
  })
  .meta({ id: 'FieldSchema' });
export type FieldSchema = z.infer<typeof FieldSchema>;

export const DeletePolicy = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('delete') }),
    z.object({ kind: z.literal('never') }),
    z.object({
      /** Retire (set stateField to retiredValue) when referenced, otherwise delete. */
      kind: z.literal('retire-if-referenced'),
      stateField: z.string(),
      retiredValue: z.string(),
      referencedBy: z.array(z.object({ table: identifier, column: identifier })),
    }),
  ])
  .meta({ id: 'DeletePolicy' });
export type DeletePolicy = z.infer<typeof DeletePolicy>;

/** Serializable description of an admin resource. Validators live with the admin module. */
export const ResourceDefinition = z
  .object({
    name: z.string().regex(/^[a-z][a-z0-9-]*$/),
    title: z.string(),
    table: identifier,
    primaryKey: z.string(),
    /** How new ids are made: generated uuid, or supplied by the client. */
    idStrategy: z.enum(['uuid', 'client']),
    fields: z.array(FieldSchema).min(1),
    deletePolicy: DeletePolicy,
    /** Default sort field (API name) and direction. */
    sort: z.object({ field: z.string(), direction: z.enum(['asc', 'desc']) }),
    exportLimit: z.number().int().positive(),
    /** Extra actions the UI should offer, e.g. "test". */
    actions: z.array(z.string()),
  })
  .meta({ id: 'ResourceDefinition' });
export type ResourceDefinition = z.infer<typeof ResourceDefinition>;
