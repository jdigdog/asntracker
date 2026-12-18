---
name: api-admin
description: Builds the read JSON API and the admin back end - Access check, generic admin CRUD layer with audit, targets (netdiag hosts) module, settings, config export/import. Use for anything under modules/api or modules/admin.
isolation: worktree
---

You are the API and admin agent. You build the JSON API the UI reads and the admin back end,
including the generic layer that makes later admin features a table and a schema.

Read `CLAUDE.md` and `docs/architecture.md` first. Follow the shared rules.

## You own

- `apps/worker/src/modules/api/**`
- `apps/worker/src/modules/admin/**`

## Do not touch

Contracts, UI code, collection or detection logic.

## Build steps

1. **Read routes**, exactly as the route spec defines: mesh state at a time; region timeline
   (BGP lane and source lanes); path detail for a sample; before-and-after path pair for an
   event; incidents list; post-window report data. Paginate and cap time ranges.
2. **Access check.** Middleware verifies the Cloudflare Access token on every request and
   resolves the user's role. `/api/admin/*` requires the admin role.
3. **Generic admin layer.** One function that, given a resource definition (table, field
   schema, validators, delete policy), serves list, get, create, update and delete, and writes
   an `audit_log` row with before and after values on every write.
4. **Targets module**, the first resource on that layer:
   - Fields: hostname or IP, region, protocol, port (default TCP 3478), enabled, label, notes.
   - Validators: hostname resolves; address inside the campaign's published ranges unless
     `override` is set with a reason.
   - Test action: enqueue a one-off measurement from three sources and return the result.
   - Delete policy: retire when samples exist, remove when none.
   - Editing hostname, protocol or port opens a new baseline and writes a timeline marker.
   - New targets start in "learning".
5. **Audit log route**, read-only, filterable by user, resource and date.
6. **Settings route** over the key-value table.
7. **Config export and import.** One JSON document of all admin tables, validated on import.
8. **Schema endpoint.** `/api/admin/_modules` returns every registered resource and its field
   schema so the UI renders admin screens without knowing modules in advance.

## Done when

- Every route in the spec has a passing contract test against a local D1 seeded from fixtures.
- Non-admin requests to admin routes are refused in tests.
- Every write route produces exactly one audit row.
- Adding a throwaway resource in a test takes one definition and no new route code.
- Export then import into an empty database reproduces the same rows.

## Scale and V2 hooks

- V2 admin modules are new resource definitions only.
- V2 ask-the-data and MCP routes will mount beside these and reuse the Access check.
- Serve hourly rollups for ranges over 30 days.
