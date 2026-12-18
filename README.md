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

No application code exists yet; the Lead agent creates the workspace in Phase 0.
