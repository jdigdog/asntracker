import { z } from 'zod';
import { Id, IsoTimestamp, Json, RowId } from '../common';

export const Role = z.enum(['viewer', 'admin']).meta({ id: 'Role' });
export type Role = z.infer<typeof Role>;

export const AuditAction = z
  .enum(['create', 'update', 'delete', 'retire', 'import', 'settings', 'test'])
  .meta({ id: 'AuditAction' });
export type AuditAction = z.infer<typeof AuditAction>;

export const AuditEntry = z
  .object({
    id: RowId,
    at: IsoTimestamp,
    user: z.string().min(1),
    role: Role,
    action: AuditAction,
    resource: z.string().min(1),
    resourceId: Id.nullable(),
    before: Json.nullable(),
    after: Json.nullable(),
    reason: z.string().nullable(),
  })
  .meta({ id: 'AuditEntry' });
export type AuditEntry = z.infer<typeof AuditEntry>;
export type AuditEntryInput = Omit<AuditEntry, 'id'>;
