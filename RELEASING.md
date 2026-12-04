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

Releases publish from CI with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers),
so no npm token is kept. npm only lets a trusted publisher be added to a package that already
exists, so the first release bootstraps with a short-lived token:

1. On npmjs.com, create a **granular access token**: packages and scopes **Read and write**, all
   packages (the name does not exist yet), **Bypass two-factor authentication** on, and an
   expiry of a day.
2. Add it as the repository secret `NPM_TOKEN`:
   `gh secret set NPM_TOKEN --repo BarakChamo/payload-payments`.
3. Tag and push the first version (step 5 above). The Release workflow publishes with the token.
4. Configure the trusted publisher. The command needs two-factor authentication on your account:

   ```bash
   npm trust github payload-payments --file release.yml --repo BarakChamo/payload-payments
   ```

   Or on npmjs.com: `payload-payments` → Settings → Trusted publishing → GitHub Actions, with
   repository `BarakChamo/payload-payments` and workflow `release.yml`.
5. Delete the secret (`gh secret delete NPM_TOKEN --repo BarakChamo/payload-payments`) and revoke
   the token on npmjs.com. Later releases publish through trusted publishing alone; the workflow
   uses it whenever `NPM_TOKEN` is unset.

The optional live Stripe job needs one repository secret, `STRIPE_SECRET_KEY`, set to a `sk_test_`
key. Without it the job runs and the live suite skips itself.
