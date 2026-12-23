# Releasing

1. Make sure CI passed on the last pull request merged to `main`. Auto-merged pull requests don't
   start a CI run on `main` itself.
2. Update `version` in `package.json`, and give the matching `## x.y.z (date)` section at the top of
   `CHANGELOG.md` its release date.
3. Run the local checks: `npm run release:check`. It runs the static checks (format, markdown,
   unused code, lint, knowledge graph, types), unit tests and the build, then `npm pack --dry-run`.
   Check that the file list contains only `dist`, `README.md`, `CHANGELOG.md`, `LICENSE` and
   `package.json`, and no test files.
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
   - runs the static checks, unit tests and build;
   - publishes to npm, with provenance;
   - creates the GitHub release from the `CHANGELOG.md` section.

   Re-running it is safe: a version already on npm, or an existing release, is skipped.

## One-time setup

Done for `payload-payments`; kept for reference. Releases use [npm trusted
publishing](https://docs.npmjs.com/trusted-publishers), so no npm token is kept. npm only lets a
trusted publisher be added to a package that already exists, and refuses tokens that bypass
two-factor authentication, so 0.1.0 was published by hand (`npm publish --access public
--provenance=false` from the tag; `publishConfig` asks for provenance, which only CI can sign).
Then:

```bash
npm trust github payload-payments --file release.yml --repo BarakChamo/payload-payments --allow-publish --allow-stage-publish
npm trust list payload-payments   # permissions include publish
```

The optional live Stripe job needs one repository secret, `STRIPE_SECRET_KEY`, set to a `sk_test_`
key. Without it the job runs and the live suite skips itself.
