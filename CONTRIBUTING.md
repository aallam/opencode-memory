# Development and releasing

## Development

Requirements:

- Node.js 22.5 or newer.
- npm with the committed `package-lock.json`.

Install dependencies:

```sh
npm ci
```

Useful commands:

```sh
npm run format
npm run format:check
npm run lint
npm run typecheck
npm test
npm run build
```

Run the full local check before opening a pull request or publishing:

```sh
npm run check
```

The performance smoke test is opt-in:

```sh
PERF=1 npx vitest run test/perf.test.ts
```

The standalone OpenCode end-to-end harness is documented in
[`test/e2e/README.md`](test/e2e/README.md).

## Releasing

Releases use staged publishing through GitHub Actions and npm trusted publishing. A `v*` tag stages
the package; a maintainer reviews and approves it with 2FA before it becomes public.

### Prerequisites

- npm CLI 11.15.0 or newer for local `npm stage` commands.
- Node.js 22.14.0 or newer for staged publishing.
- 2FA enabled on the npm account.
- The npm trusted publisher configured for repository `aallam/opencode-memory`, workflow
  `publish.yml`, and environment `npm`.
- **Allow npm publish** disabled. `npm stage publish` is always allowed; direct publishing is not.
- The GitHub repository must be public for provenance.

### Release flow

1. Run the full check:

   ```sh
   npm run check
   ```

2. Bump the version:

   ```sh
   npm version patch
   ```

   Use `minor` or `major` when appropriate.

3. Push the commit and tag:

   ```sh
   git push --follow-tags
   ```

4. The `publish` workflow runs `npm ci`, `npm run check`, verifies that the tag matches
   `package.json`, and runs `npm stage publish --access public --provenance`.

5. Review and approve the staged version:

   ```sh
   npm stage list @aallam/opencode-memory
   npm stage view <stage-id>
   npm stage download <stage-id>
   npm stage approve <stage-id>
   ```

   Approval requires 2FA. You can also approve from the **Staged Packages** tab on npmjs.com.

6. Confirm the release:

   ```sh
   npm view @aallam/opencode-memory version
   ```

### Troubleshooting

**`npm error You cannot publish over the previously published versions: X.Y.Z`**

The version already exists on npm. Bump to a new version and tag it.

**`409 Conflict` when approving**

npm's automated review has not finished. Wait a few minutes and retry the same `npm stage approve`
command. Do not stage the same version again.

**`npm stage publish` is not recognized**

Upgrade the npm CLI to 11.15.0 or newer.

**The trusted publisher is still pending validation**

A successful staged release through the trusted publisher validates the configuration. Check the
package settings on npmjs.com for the current status.
