# `@deepseek-ai/dsh-superagent`

DSH plugin that runs a proactive agent across repository and chat sources (GitHub / Gitea / GitLab, Feishu, Discord, WeCom), routing triggers through an admission gate, evaluation loop, ticket lifecycle, and management panel.

## Managed credentials

Managed credentials require Linux with `/usr/bin/bwrap` and user namespaces enabled. Once a deployment has a credentials directory, isolation applies to all its repositories, including those using a separate CLI. If unrestricted shells have already run, stop their jobs and restart the service before saving the first credential.

Ticket preparation and session shells run with a private process tree, network and temporary home. Keep the work directory separate from host configuration and secrets. Use Bash for workspace files. Install build tools under `/usr` and provide dependencies locally. External clones and host home directories are outside the sandbox.

The repository broker supports Git over the configured HTTPS remote and repository-scoped `gh api`, `gitea api` or `gitlab api` calls. It accepts `--method`, `-f`, `-F`, `--input`, `--paginate` and `--slurp`. Host-side sources continue to use their own accounts. The host service and other processes outside the sandbox running under its account must be trusted.

## Development

```bash
pnpm check
```

- `src/` — core domain engine, SQLite store, source adapters, executor, and web panel.
- `tests/` — unit, integration, architecture, style, locale, and model-surface contract tests.
- `prompts/` & `skills/` — packaged runtime agent prompts and source skills loaded by the plugin.
