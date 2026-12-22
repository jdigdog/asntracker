# Genesys ASN migration route monitor

Starter kit for building the monitor with Claude Code agents.

| Path | What it is |
| --- | --- |
| `CLAUDE.md` | Project instructions and the rules every agent follows |
| `.claude/agents/` | Eight agent definitions: lead, collector, bgp, detector, api-admin, ui, ai, reviewer |
| `docs/architecture.md` | Design reference for the agents |
| `docs/KICKOFF.md` | One-time setup and the prompts to paste for each build phase |
| `seed/campaign-1.json` | 22 regions, ASNs, windows, netdiag targets, published ranges, default settings |
| `.github/workflows/` | CI, and deploy-on-merge to the staging Worker |

Start with `docs/KICKOFF.md`.

## Workspace

| Package | Path | Owner |
| --- | --- | --- |
| `@routemon/contracts` | `packages/contracts` | Lead: types, interfaces, messages, migrations, route spec, fixtures |
| `@routemon/storage` | `packages/storage` | Lead: D1 repository implementations and the seed loader |
| `@routemon/providers` | `packages/providers` | `index.ts` Lead; each subfolder its agent |
| `@routemon/worker` | `apps/worker` | `src/index.ts`, `src/runtime.ts`, `wrangler.toml` Lead; `src/modules/<name>` its agent |
| `@routemon/ui` | `apps/ui` | UI agent |

```sh
npm ci                 # install (Node 22.13 or later)
npm run typecheck      # tsc over every workspace
npm test               # vitest: contracts, storage, providers, worker, guardrails
npm run build          # contracts dist + UI dist
npm run seed:sql -- --out seed.sql   # fill-only seed SQL for wrangler d1 execute
npm run openapi:build      # regenerate packages/contracts/openapi/openapi.json
npm run fixtures:scenario  # regenerate the window scenario fixtures
```

`tests/guardrails.test.ts` enforces the modularity checks in `CLAUDE.md`.

## Deploys

`.github/workflows/deploy.yml` deploys only from `main`: on every push to staging, and to
production by a manual run. Before it migrates, it runs typecheck and tests. It then applies
D1 migrations and the fill-only seed, and deploys.

- **Required GitHub setting:** in repo Settings, Environments, create `staging` and
  `production`, and add a required-reviewer rule to `production`. The deploy job runs in the
  environment it targets, so production deploys then wait for that approval.
- **Placeholders block every environment.** The guard skips the deploy while
  `apps/worker/wrangler.toml` contains any quoted `"REPLACE_WITH_…"` value, in either environment.
  Staging will not deploy until the production placeholders are replaced too.
- **Seeding happens once per campaign.** The seed inserts regions, sources and targets only
  on a campaign's first run (it writes a `seed_runs` marker), so targets deleted in the
  admin portal stay deleted. Missing settings keys are filled on every deploy.

### First admin and the DoH resolver

The deploy seeds `access.admin_emails` as `[]` and `admin.resolver.doh_url` as `null`, and the
seed never overwrites a stored value, so set them with an upsert. Values are JSON. For staging:

```sh
npx wrangler d1 execute routemon-staging --env staging --remote --command \
  "INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('access.admin_emails', '[\"you@example.com\"]', strftime('%Y-%m-%dT%H:%M:%SZ','now'), 'bootstrap') ON CONFLICT (key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by"
npx wrangler d1 execute routemon-staging --env staging --remote --command \
  "INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('admin.resolver.doh_url', '\"https://<doh-endpoint>/dns-query\"', strftime('%Y-%m-%dT%H:%M:%SZ','now'), 'bootstrap') ON CONFLICT (key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, updated_by=excluded.updated_by"
```

An invalid value in a key that has a default (these two included) is logged and replaced by
the default, so a typo here locks admins out but does not stop collection. After the first
admin exists, change settings in the admin portal.

Note on npm: npm 10.9 fails to resolve vitest 4.1's optional peer dependencies when it
changes the dependency tree (`Cannot read properties of null (reading 'edgesOut')`).
`npm ci` from the committed lockfile works with npm 10. To add or upgrade a dependency, use
npm 11: `npx npm@11 install <pkg>`.
