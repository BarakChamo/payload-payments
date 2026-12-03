# Releasing

1. Make sure `main` is green in CI.
2. Update `version` in `package.json`, and give the matching `## x.y.z (date)` section at the top of
   `CHANGELOG.md` its release date.
3. Run the local checks: `npm run release:check`. It runs typecheck, lint, unit tests and the build,
   then `npm pack --dry-run`. Check that the file list contains only `dist`, `README.md`,
   `CHANGELOG.md`, `LICENSE` and `package.json`, and no test files.
4. Optionally run the full suites:
   - `npm test`, plus `TEST_DB=postgres npm run test:int` and `TEST_DB=mongodb npm run test:int`;
   - `scripts/test-payload3.sh all`;
   - `npm run test:e2e`;
   - with a Stripe test-mode key in `.env`, `npm run test:live`.
5. Merge to `main`, then tag and push:

   ```bash
   git tag v0.1.0 && git push origin v0.1.0
   ```

   The **Release** workflow (`.github/workflows/release.yml`):
   - checks that the tag matches `package.json`;
   - runs the checks;
   - publishes to npm with provenance;
   - creates the GitHub release from the `CHANGELOG.md` section.

   Re-running it is safe: an already-published version or an existing release is skipped.

## One-time setup

Publishing uses [npm trusted publishing](https://docs.npmjs.com/trusted-publishers), so no npm
token is stored. On npmjs.com, under `payload-payments` → Settings → Trusted publishing, add a
GitHub Actions publisher: repository `BarakChamo/payload-payments`, workflow `release.yml`.

A trusted publisher can only be added once the package exists on npm, so the first version is
published by hand by a maintainer (`npm publish --provenance=false`), and the trusted publisher is
configured right after.

The optional live Stripe job needs one repository secret, `STRIPE_SECRET_KEY`, set to a `sk_test_`
key. Without it the job runs and the live suite skips itself.
