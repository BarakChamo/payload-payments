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
   - stages the version on npm, with provenance;
   - creates the GitHub release from the `CHANGELOG.md` section.

   Re-running it is safe: a version already on npm, or an existing release, is skipped.
6. Approve the staged version, with two-factor authentication. Until then npm serves the previous
   version:

   ```bash
   npm stage list payload-payments
   npm stage approve <stage-id>
   ```

   Inspect it first with `npm stage view <stage-id>` or `npm stage download <stage-id>` if wanted.

## One-time setup

Done for `payload-payments`; kept for reference. Releases use
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers) with staging, so no npm token
is kept and every version needs a maintainer's two-factor approval. npm only lets a trusted
publisher be added to a package that already exists, and refuses tokens that bypass two-factor
authentication, so 0.1.0 was published by hand (`npm publish --access public --provenance=false`
from the tag; `publishConfig` asks for provenance, which only CI can sign). Then:

```bash
npm trust github payload-payments --file release.yml --repo BarakChamo/payload-payments --allow-stage-publish
npm trust list payload-payments   # permissions: stage publish
```

The optional live Stripe job needs one repository secret, `STRIPE_SECRET_KEY`, set to a `sk_test_`
key. Without it the job runs and the live suite skips itself.
