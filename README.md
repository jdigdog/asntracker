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

Note on npm: npm 10.9 fails to resolve vitest 4.1's optional peer dependencies when it
changes the dependency tree (`Cannot read properties of null (reading 'edgesOut')`).
`npm ci` from the committed lockfile works with npm 10. To add or upgrade a dependency, use
npm 11: `npx npm@11 install <pkg>`.
