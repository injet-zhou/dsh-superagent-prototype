# Repository Guidelines

Run `pnpm check` (typecheck, Vitest contract/unit suite, and `tsdown` build) to verify changes. Treat `src/` and `tests/` as the source of truth.

## UI/UX Judgment

1. **Avoid unnecessary secondary labels and descriptions; let the layout explain itself.**
2. Put yourself in the shoes of a non-tech-savvy user: identify every point where the core flow feels unexplained or rough and fix it so the product is intuitive without documentation. Add short tooltips or hints only as a last resort.
3. Write natural, idiomatic English and Chinese copy rather than literal word-for-word translations.
4. Every displayed number must be immediately recognizable, easy to parse, and equal the exact set it represents.
5. Keep controls, spacing, corner radii, dividers, modals, and motion consistent and restrained so healthy states stay quiet and never distract.

## Engineering Restraint

1. **Think before coding**: surface assumptions, ambiguities, and simpler alternatives before editing.
2. **Simplicity first**: write the minimum clean code that solves the request—no speculative abstractions, unrequested options, or over-engineering.
3. **Surgical changes**: touch only what the request requires, match existing style, and clean up only orphans your own changes introduce.
