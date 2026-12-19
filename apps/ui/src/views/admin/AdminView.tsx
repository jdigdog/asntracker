import type { ResourceDefinition } from '@routemon/contracts';
import { call } from '../../api/client';
import { useApp } from '../../app/context';
import { ViewState } from '../../components/ViewState';
import { useAsync } from '../../lib/useAsync';
import { AuditLog } from './AuditLog';
import { ResourceForm } from './ResourceForm';
import { ResourceList } from './ResourceList';

/**
 * Admin portal. Every resource comes from /api/admin/_modules: navigation, list columns and
 * form fields are rendered from its field schema, so a new admin module needs no UI change.
 */
export function AdminView() {
  const { route, link } = useApp();
  const modules = useAsync((signal) => call('listAdminModules', { signal }), []);
  const [, name, id] = route.segments;

  if (modules.status === 'error') return <ViewState kind="error" error={modules.error} onRetry={modules.reload} />;
  if (!modules.data) return <ViewState kind="loading" title="Loading admin modules…" />;
  const defs = modules.data.modules;
  const def = defs.find((d) => d.name === name);

  return (
    <div class="view view-admin admin-layout">
      <nav aria-label="Admin" class="admin-nav">
        <h2 class="visually-hidden">Admin sections</h2>
        <ul>
          {defs.map((d) => (
            <li key={d.name}>
              <a href={link(`/admin/${d.name}`)} aria-current={name === d.name ? 'page' : undefined}>
                {d.title}
              </a>
            </li>
          ))}
          <li>
            <a href={link('/admin/audit-log')} aria-current={name === 'audit-log' ? 'page' : undefined}>
              Audit log
            </a>
          </li>
        </ul>
      </nav>
      <div class="admin-main">
        {name === undefined && <AdminHome defs={defs} />}
        {name === 'audit-log' && <AuditLog defs={defs} />}
        {name !== undefined && name !== 'audit-log' && !def && (
          <ViewState kind="empty" title="No such admin resource">
            <p>
              <a href={link('/admin')}>Back to admin</a>
            </p>
          </ViewState>
        )}
        {def && id === undefined && <ResourceList def={def} defs={defs} />}
        {def && id !== undefined && <ResourceForm key={`${def.name}/${id}`} def={def} defs={defs} id={id === 'new' ? null : id} />}
      </div>
    </div>
  );
}

function AdminHome({ defs }: { defs: ResourceDefinition[] }) {
  const { link } = useApp();
  return (
    <>
      <h1>Admin</h1>
      <p class="muted">Every change is written to the audit log with the values before and after.</p>
      {defs.length === 0 ? (
        <ViewState kind="empty" title="No admin modules are registered" />
      ) : (
        <ul class="card-list">
          {defs.map((d) => (
            <li key={d.name} class="card">
              <h2>
                <a href={link(`/admin/${d.name}`)}>{d.title}</a>
              </h2>
              <p class="muted">
                {d.fields.length} fields{d.actions.length ? ` · actions: ${d.actions.join(', ')}` : ''}
              </p>
            </li>
          ))}
          <li class="card">
            <h2>
              <a href={link('/admin/audit-log')}>Audit log</a>
            </h2>
            <p class="muted">Read-only record of every admin write.</p>
          </li>
        </ul>
      )}
    </>
  );
}
