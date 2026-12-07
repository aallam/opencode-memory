# opencode-memory

Cross-harness memory and transcript recall for OpenCode v2.

The plugin indexes curated memory and raw transcripts from OpenCode, Claude Code and Codex into a
local read-only SQLite index, then exposes the index through `memory_*` tools.

This repository is in early scaffolding. The recall tools are not implemented yet.

## Development

```sh
npm install
npm run typecheck
npm test
npm run build
```

Run every check with:

```sh
npm run check
```
