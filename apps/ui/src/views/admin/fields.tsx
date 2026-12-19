import type { FieldSchema, Json, ResourceDefinition } from '@routemon/contracts';
import { useEffect, useState } from 'preact/hooks';
import { adminResource } from '../../api/client';
import { useApp } from '../../app/context';
import { fmtTime } from '../../lib/time';

/** Form value of one field: text for inputs, boolean for checkboxes. */
export type FieldValue = string | boolean;

export function toFieldValue(f: FieldSchema, v: unknown): FieldValue {
  if (f.type === 'boolean') return v === true;
  if (v === null || v === undefined) return '';
  if (f.type === 'json') return JSON.stringify(v, null, 2);
  return String(v);
}

/**
 * Does the server fill this field on create when it is left out? True when the definition
 * declares a default, or when the field's help says it defaults (e.g. targets' probeType:
 * "Defaults to the campaign's default probe."). The real create schemas treat such fields as
 * optional. Field metadata has no flag for this yet; a contract request asks for one.
 */
export function serverFills(f: FieldSchema): boolean {
  return f.default !== undefined || /^\s*defaults?\b/i.test(f.help ?? '');
}

/** Must the user give a value? On create, not for fields the server fills. */
export function mustGive(f: FieldSchema, creating: boolean): boolean {
  return f.required && !(creating && serverFills(f));
}

/**
 * Converts a form value back to JSON for the API. Throws with a readable message. An empty
 * value is null; it is refused only when `required` (see mustGive).
 */
export function fromFieldValue(f: FieldSchema, v: FieldValue, required: boolean = f.required): Json {
  if (f.type === 'boolean') return v === true;
  const s = String(v).trim();
  if (s === '') {
    if (required) throw new Error(`${f.label} is required.`);
    return null;
  }
  switch (f.type) {
    case 'integer': {
      const n = Number(s);
      if (!Number.isInteger(n)) throw new Error(`${f.label} must be a whole number.`);
      return n;
    }
    case 'number': {
      const n = Number(s);
      if (Number.isNaN(n)) throw new Error(`${f.label} must be a number.`);
      return n;
    }
    case 'json':
      try {
        return JSON.parse(s) as Json;
      } catch {
        throw new Error(`${f.label} must be valid JSON.`);
      }
    case 'timestamp':
      if (Number.isNaN(Date.parse(s)) || !s.endsWith('Z')) throw new Error(`${f.label} must be a UTC timestamp like 2027-01-09T17:00:00Z.`);
      return s;
    case 'enum':
      if (f.options && !f.options.includes(s)) throw new Error(`${f.label} must be one of ${f.options.join(', ')}.`);
      return s;
    default:
      return s;
  }
}

/** Display text for a value in list cells. */
export function displayValue(f: FieldSchema, v: unknown, refs: Map<string, string> | undefined): string {
  if (v === null || v === undefined || v === '') return '\u2014';
  if (f.type === 'boolean') return v ? 'Yes' : 'No';
  if (f.type === 'timestamp' && typeof v === 'string') return fmtTime(v);
  if (f.type === 'reference' && typeof v === 'string') return refs?.get(v) ?? v;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * Options for reference fields: read-side collections the shell already has (regions,
 * campaigns), or the rows of another registered admin resource.
 */
export function useReferenceOptions(def: ResourceDefinition, defs: ResourceDefinition[]): Map<string, Map<string, string>> {
  const { regions, campaigns } = useApp();
  const [remote, setRemote] = useState<Map<string, Map<string, string>>>(new Map());
  const refs = [...new Set(def.fields.filter((f) => f.type === 'reference' && f.references).map((f) => f.references!))];
  useEffect(() => {
    let live = true;
    for (const name of refs) {
      const other = defs.find((d) => d.name === name);
      if (!other || other.name === def.name) continue;
      const labelField = other.fields.find((f) => f.listed && (f.type === 'string' || f.type === 'text'));
      void adminResource.list(other.name, { limit: 500 }).then(
        (page) => {
          if (!live) return;
          const m = new Map(page.items.map((r) => [String(r[other.primaryKey]), String((labelField && r[labelField.name]) ?? r[other.primaryKey])]));
          setRemote((x) => new Map(x).set(name, m));
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
    };
  }, [def.name, refs.join(',')]);
  const out = new Map(remote);
  out.set('regions', new Map(regions.map((r) => [r.id, r.name])));
  out.set('campaigns', new Map(campaigns.map((c) => [c.id, c.name])));
  return out;
}

interface InputProps {
  field: FieldSchema;
  value: FieldValue;
  onChange: (v: FieldValue) => void;
  options: Map<string, string> | undefined;
  readOnly: boolean;
  id: string;
  /** Creating a row: fields the server fills may be left empty. */
  creating?: boolean;
}

/** One form control, chosen by field type. */
export function FieldInput({ field: f, value, onChange, options, readOnly, id, creating = false }: InputProps) {
  const required = mustGive(f, creating) && !readOnly;
  // Left empty on create, the server fills it: say so in the empty choice.
  const emptyLabel = required ? 'Choose…' : creating && serverFills(f) ? '(server default)' : '(none)';
  const common = { id, name: f.name, disabled: readOnly, required, 'aria-describedby': f.help ? `${id}-help` : undefined };
  const text = (e: Event) => onChange((e.target as HTMLInputElement).value);
  let control;
  switch (f.type) {
    case 'boolean':
      control = <input type="checkbox" {...common} checked={value === true} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />;
      break;
    case 'text':
    case 'json':
      control = <textarea {...common} rows={f.type === 'json' ? 6 : 3} value={String(value)} onInput={text} />;
      break;
    case 'integer':
    case 'number':
      control = <input type="number" {...common} step={f.type === 'integer' ? 1 : 'any'} value={String(value)} onInput={text} />;
      break;
    case 'enum':
      control = (
        <select {...common} value={String(value)} onChange={text}>
          {(!required || value === '') && <option value="">{emptyLabel}</option>}
          {(f.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      );
      break;
    case 'reference':
      control =
        options && options.size > 0 ? (
          <select {...common} value={String(value)} onChange={text}>
            {(!required || value === '') && <option value="">{emptyLabel}</option>}
            {[...options].map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        ) : (
          <input type="text" {...common} value={String(value)} onInput={text} />
        );
      break;
    case 'timestamp':
      control = <input type="text" {...common} placeholder="2027-01-09T17:00:00Z" value={String(value)} onInput={text} />;
      break;
    default:
      control = <input type="text" {...common} value={String(value)} onInput={text} />;
  }
  return (
    <div class={`form-field${f.type === 'boolean' ? ' form-field-check' : ''}`}>
      <label for={id}>
        {f.label}
        {required && (
          <span class="required" aria-hidden="true">
            {' '}
            *
          </span>
        )}
        {readOnly && <span class="muted"> (read-only)</span>}
      </label>
      {control}
      {f.help && (
        <p id={`${id}-help`} class="help">
          {f.help}
        </p>
      )}
    </div>
  );
}
