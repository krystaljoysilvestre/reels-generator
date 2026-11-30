# One live run per step

**Status:** Live since 2026-11-30 (PR #55, `4133445`)
**Date:** 2026-11-30
**Issue:** #27 (preserve paid generation costs after failures)

## The failure

`runStep` (`apps/worker/src/pipeline/harness.ts`) reused a step's result only when its row was `done` with
the same input hash. A row still `running` was treated as not done, so:

1. **Two deliveries of the same job both paid.** BullMQ redelivers a job it thinks has stalled, and a retry can
   start while the first run still works. Both runs called the provider.
2. **A run abandoned by a dead worker was paid again, and its first charge vanished.** A deploy or crash
   mid-step leaves the row `running` forever. The next delivery re-ran the step, and the spend the dead run
   made was never recorded (the August 2026 incident re-billed about $1.01 this way).
3. **Repeated abandonment had no limit.** Each redelivery paid again.

Reproduced against PostgreSQL on 2026-11-30:

| Case | Provider charges | Real spend | Recorded |
|---|---|---|---|
| Two concurrent deliveries | 2 | 60¢ | 60¢ |
| Takeover of an abandoned run | 1 more | 60¢ | 30¢ |
| Six abandonments | 6 | — | nothing refused |

## The rule

- **Claim.** A step starts only by claiming its row, in one conditional write: the row must not be `running`
  with a fresh heartbeat. Two deliveries racing for the same step can't both win.
- **Heartbeat.** The live run stamps `heartbeat_at` every 30s. A `running` row silent for 2 minutes was
  abandoned. A long render keeps its claim for as long as it works.
- **A duplicate waits.** A delivery that finds a live run waits for it, then reuses its result. If the live run
  goes silent, the waiting delivery takes it over. The waiting delivery never quits: a fan-out step (one row per
  scene) can be split between two copies of a job, and quitting would leave neither copy to advance the chain.
- **Takeover once, then stop.** Taking over an abandoned run is counted in `abandoned_in_a_row`. The second
  takeover in a row stops the reel as failed (`UnrecoverableError`) without calling the provider. The creator's
  Retry is the decision to pay again. This was a founder decision on 2026-11-30. The count resets when the step
  starts fresh or finishes.
- **Spend saved as it happens.** Charges a step reports through its cost sink are written to the reel and the
  step row immediately, not when the step ends. A run that dies after paying keeps them. On success, the step's
  returned total is authoritative, and only the part not already written is added. This was a founder decision
  on 2026-11-30.
- **Unknown spend stays visible, not zero.** An abandoned run may have been charged without reporting it. That
  is counted in `abandoned_runs` (lifetime, never reset), kept apart from `cost_cents`, which holds only spend
  that was reported. The boot reaper (`liveness.ts`) now judges "stuck" by the heartbeat, and counts what it
  reaps there too.

12 of the 18 step files report spend through the sink as they pay:
- images
- animation
- voice
- music
- sound effects
- foley
- story
- analysis
- breakdown
- timings
- mix
- audio script

Render, render checks, post text, cover ranking, compilations and ending repair report only at the end. For
those six, an abandoned run's spend is known only as an abandoned count.

`/admin/costs` shows the count in its own section, "Abandoned runs · spend not recorded" (added 2026-11-30). The
section gives the total, then the steps with the most abandoned runs, kept beside recorded spend and never added
to it as $0. The query is `abandonedRunSummary()` in `@reels/db`.

## Deploy note

Migration `0070_step_claim` adds `heartbeat_at`, `abandoned_in_a_row` and `abandoned_runs` to
`pipeline_steps`. It only adds columns. Rows written before it have no heartbeat, and `runStep` falls back to
`started_at`, so any row a pre-deploy worker left `running` is treated as abandoned two minutes after it
started. The old worker is killed by the deploy, so none of those runs is live.

Deploy web (migrations run in its pre-deploy step) before the worker.

## Evidence

`apps/worker/src/pipeline/step-claim.integration.test.ts` (real PostgreSQL) covers:
- two concurrent deliveries pay once;
- a live run outlasting the lease is waited for, not taken over;
- an abandoned run is taken over once and recorded, with a stale heartbeat and with a pre-heartbeat row;
- a second abandonment in a row stops without paying, and the creator's Retry then runs;
- spend is on the reel before the step ends;
- a failure keeps both sink-reported and error-carried spend;
- the reaper counts what it reaps and leaves a live long run alone.

Every case that spends checks that the per-step ledger and the reel's visible total agree.
