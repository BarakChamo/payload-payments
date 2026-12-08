# Ledger

Every change to an account's credits is an append-only ledger row, written once under a unique key;
the balance is a deterministic fold of those rows.

Row kinds are listed in [[src/plugin/slugs.ts#ENTRY_KINDS]]: `usage`, `purchase`, `adjustment`,
`spend`, `expiry`, `reversal`, `dispute` and `review`. Rows are never edited or deleted, through the
admin or the API ([[plugin#Collections]]).

## Sequence and concurrency

Each balance-affecting row claims the account's next sequence number through a unique revision, so
two writers can never spend the same credits.

[[src/plugin/entries.ts#appendOnce]] reads the last sequence, tries
[[src/plugin/entries.ts#insertAt]] at the next one, and on conflict rereads the balance and tries
again, up to [[src/plugin/entries.ts#APPEND_ATTEMPTS]] times before answering
[[src/plugin/entries.ts#busy|BILLING_BUSY]]. Callers retry `BILLING_BUSY` with the same key.

MongoDB reports a lost race as a transient write conflict rather than a duplicate key;
[[src/plugin/write-conflicts.ts#isTransientConflict]] and
[[src/plugin/write-conflicts.ts#retryTransient]] treat it like a taken sequence.

## Idempotency keys

Every write takes a caller key: a repeat with the same request replays the first result, and a
repeat with a different request is refused.

Debits, grants, spends and offer purchases answer `KEY_CONFLICT` (or `GRANT_KEY_CONFLICT`) on
mismatch. Prefixes the runtime writes itself are reserved and refused in caller keys by
[[src/plugin/endpoint-support.ts#RESERVED_KEYS]], so a caller cannot forge or collide with a hold,
outcome, payment, reversal, dispute, review or expiry row.

## Balance fold and snapshots

The balance is [[src/ledger.ts#project]] over rows in sequence order, applied one at a time by
[[src/ledger.ts#applyEntry]]; any snapshot plus later rows reaches the same state.

[[src/plugin/balance-state.ts#stateOf]] reads the cached snapshot in `billing-balances`, folds the
rows after it, and rebuilds it when missing, unparseable or stale. Staleness includes catalog drift:
[[src/ledger-schema.ts#foldFingerprint]] hashes the rules a fold depends on (credit-type priorities
and integer rounding), so changing them invalidates every snapshot. Deleting a snapshot is the
supported way to force a rebuild.

[[src/ledger.ts#applyEntry]] refuses an out-of-sequence row, and repays outstanding debt from new
credits first ([[commerce#Reversals]]).

## Lots and spending order

Credits are issued in lots of one credit type, each with an optional expiry; a debit is paid in a
fixed order so outcomes are predictable and testable.

[[src/allocate.ts#allocate]] (and [[src/allocate.ts#allocateCredits]] for product-priced costs) pays
a debit from:

1. the meter's own allowance for the period;
2. the plan's period credits;
3. lots via [[src/lots.ts#spendableLots]], by ascending credit-type priority, then soonest expiry,
   then oldest;
4. billed overage, only when the meter has `overage`, the account has a live subscription, and its
   provider reports usage.

Otherwise the debit fails with `INSUFFICIENT_CREDITS`, carrying `required` and `available`.
Allocation is pure; [[src/plugin/ledger.ts#debit]] reads the state and writes the row.

Lots in a disputed or held payment are not spendable until released, which is why `purchased` reads
zero for a frozen pack ([[commerce#Reversals]]).

## Expiry by reading

Expired lots are written off with an `expiry` row the next time the account's balance is read, so
reading balances on a schedule is the whole expiry sweep.

[[src/lots.ts#dueExpiries]] finds them during [[src/plugin/balance.ts#balanceOf]]. Nothing else has
to run; [[docs/scheduling.md]] covers schedulers.

## Periods

Plan grants renew each allowance period: monthly, anchored to the subscription start for paid
accounts and to the calendar month otherwise.

[[src/period.ts#currentPeriod]] computes it; annual subscriptions still get monthly credit windows
([[src/grants.ts#windowGrant]]). Daily meter limits reset at midnight UTC
([[src/ledger-types.ts#dayOf]]).

## Reservations

A debit may reserve its credits while work runs; the hold is then captured, released, failed or
extended, and expiry counts as failure.

Default and maximum lifetimes are [[src/reservations.ts#RESERVATION_MINUTES]] and
[[src/reservations.ts#MAX_RESERVATION_MINUTES]], overridable per meter. The failure policy
(`onFailure`) is `'release'`, `'capture'` or `{ capture: n }`, applied by
[[src/reservations.ts#keptOnFailure]].

[[src/plugin/reservations.ts#endReservation]] writes exactly one outcome row per hold, so the first
ending wins and a different later ending is refused. [[src/plugin/reservations.ts#expireHold]] fails
a lapsed hold under its policy when it is next read — the safety net when a worker dies.

Inside a Payload request, [[src/plugin/reservations.ts#captureReservation]] runs in the host write's
transaction, so the saved result and the capture commit together; if a concurrent write takes the
next sequence, the capture throws and the whole request rolls back. See
[[plugin#Charged collections]] and [[plugin#Billed jobs]].
