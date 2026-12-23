# Security policy

## Supported versions

Security fixes go into the latest release only.

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Report it privately through GitHub
instead: on the repository's
[Security tab](https://github.com/BarakChamo/payload-payments/security/advisories/new), choose
**Report a vulnerability**.

Include what's affected, how to reproduce it and what an attacker could do with it. You'll get a
reply within a few days. Once a fix is released, the advisory is published, with credit to you if
you'd like it.

## Particularly relevant areas

These parts of the plugin protect money and balances:

- **Notice verification.** Gateways verify provider signatures before anything is read; payments
  are decided by looking them up at the provider, never from a notice's own claims.
- **Payment confirmation.** A payment grants its credits once, only for the quoted amount and
  currency, and only if it was made no later than an hour after its quote expired.
- **Ledger integrity.** Ledger rows are append-only and sequenced per account, and every write is
  idempotent per key, so retries and races cannot double-spend or double-grant.
- **Endpoint access.** Service debits, manual payments, refunds and reconcile are guarded by the
  host's access rules or a secret; purchases require an account manager on an allowed origin.
- **Plan-change quotes.** Quotes are signed with a key derived from the Payload secret and expire.
- **Credential handling.** Provider keys, webhook secrets and the reconcile secret must never reach
  the browser, logs or error messages.

**Never include real provider credentials in an issue, a pull request or a test.**
