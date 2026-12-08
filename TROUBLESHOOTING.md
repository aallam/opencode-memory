# Troubleshooting

**Search is degraded or `coverage.degraded` is `fts5-unavailable`.** The bundled SQLite does not
have FTS5. The plugin falls back to bounded substring search. Results still work, but ranking is
slower.

**The store cannot open.** `memory_sources` and store-backed calls return the open failure. Check
that the cache directory is writable, or set `storePath`.

**Schema mismatch.** OpenCode, Claude or Codex changed its storage format. The adapter reports the
mismatch in `memory_sources` instead of guessing.

**The index is stale.** Check `memory_sources` for `index.indexing`, `lastScanAt`, and per-source
`error` values. The writer retries on the next poll.

**A source is locked.** SQLite sources are opened read-only with a short busy timeout. Close the
other process or wait for the next poll.

**Search returns `coverage.capped`.** The candidate window or the regex time budget was reached. Use
a more specific query, project scope, or literal matching.

## Reset the index

Stop every OpenCode process, delete the derived index, and start OpenCode again:

```sh
rm ~/.cache/opencode-memory/index.db
```

The next run rebuilds the index from the source stores. Source data is never touched.
