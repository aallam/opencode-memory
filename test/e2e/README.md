# End-to-end smoke test

This directory contains a temporary OpenCode v2 configuration that loads the local package from
`../..`. It is not published: the package `files` allow-list contains only `dist`.

Build the package, then run from this directory:

```sh
npm --prefix ../.. run build
opencode --standalone run --title "memory e2e" \
  "Call memory_sources and report the index path and source counts. Then call memory_project and list the memory titles."
```

Expected behavior:

- The seven `memory_*` tools are registered.
- `memory_sources` returns the derived index path and source counts.
- `memory_project` returns at least the current project's instruction documents.
- No memory body is injected before the agent calls a tool.

Remove or ignore this temporary configuration after the run. Do not modify the user's global
`~/.config/opencode/opencode.json`.
