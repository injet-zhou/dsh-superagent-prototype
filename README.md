# `@deepseek-ai/dsh-superagent`

DSH plugin that runs a proactive agent across repository and chat sources (GitHub / Gitea / GitLab, Feishu, Discord, WeCom), routing triggers through an admission gate, evaluation loop, ticket lifecycle, and management panel.

## Development

```bash
pnpm check
```

- `src/` — core domain engine, SQLite store, source adapters, executor, and web panel.
- `tests/` — unit, integration, architecture, style, locale, and model-surface contract tests.
- `prompts/` & `skills/` — packaged runtime agent prompts and source skills loaded by the plugin.
