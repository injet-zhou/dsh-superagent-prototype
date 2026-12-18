# `dsh-superagent`

DSH plugin that runs a proactive agent across repository and chat sources (GitHub / Gitea / GitLab, Feishu, Discord, WeCom), routing triggers through an admission gate, evaluation loop, ticket lifecycle, and management panel.

## Host requirements

Use Node.js `^24.22.3 || >=26.13.1` and the DSH Web profile. The bundle declares DSH `^0.3.0-rc.3`. Development and host tests pin `0.3.0-rc.3`. See the [migration and verification notes](docs/dsh-v0.3.0-rc.3.md) and [profile example](examples/profile.cordis.patch.yml).

For the checkout's service script, only `scripts/dsh-superagent url` prints a private login link. `start` and `status` print the public base URL. If `check` cannot authenticate to a responding host, it exits with code 2 and leaves the process running.

## Managed credentials

Managed credentials require Linux with `/usr/bin/bwrap` and user namespaces enabled. Once a deployment has a credentials directory, isolation applies to all its repositories, including those using a separate CLI. If unrestricted shells have already run, stop their jobs and restart the service before saving the first credential.

Ticket preparation and session shells run with a private process tree, network and temporary home. Keep the work directory separate from host configuration and secrets. Use Bash for workspace files. Install build tools under `/usr` and provide dependencies locally. External clones and host home directories are outside the sandbox.

The repository broker supports Git over the configured HTTPS remote and repository-scoped `gh api`, `gitea api` or `gitlab api` calls. It accepts `--method`, `-f`, `-F`, `--input`, `--paginate` and `--slurp`. Host-side sources continue to use their own accounts. The host service and other processes outside the sandbox running under its account must be trusted.

## Development

```bash
pnpm install --frozen-lockfile
pnpm check
```

On Linux, run `sh scripts/rc3-smoke/run.sh` to install the built tarball and the official CLI in a temporary profile. Repeat with `CHECK_MANAGED=1` to test the sandbox. Both runs use synthetic accounts and skip external model calls.

- `src/` — core domain engine, SQLite store, source adapters, executor, and web panel.
- `tests/` — unit, integration, architecture, style, locale, and model-surface contract tests.
- `prompts/` & `skills/` — packaged runtime agent prompts and source skills loaded by the plugin.
