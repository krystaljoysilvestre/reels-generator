import { eq, and, sql } from 'drizzle-orm'
import { UnrecoverableError } from 'bullmq'
import { getDb, getGlobalSpendTodayCents, getReelOwnerUsage } from '@reels/db'
import { pipelineSteps, reels, channels } from '@reels/db'
import { spendFromError } from '@reels/providers'
import {
  assertBudget,
  assertGlobalDailyBudget,
  assertUserBudget,
  GLOBAL_DAILY_SPEND_CAP_CENTS,
  budgetCapForSeconds,
  DEFAULT_USER_LIMITS,
  canTransition,
  type PipelineStepName,
  type ReelStatus,
} from '@reels/core'
import { hasFailedAttemptForStep } from './failure-record.js'

// Worker harness — every pipeline step calls runStep() instead of doing raw DB work.
// Guarantees:
//   1. Idempotency: same inputHash = skip, return cached output (never re-run paid steps)
//   2. One live run per step: a duplicate delivery waits for the live run instead of paying again, and a
//      run abandoned by a dead worker is taken over at most once before the reel stops (#27)
//   3. Cost accumulation: atomically adds costCents to reels.costCents; spend reported through the cost
//      sink is written as it happens, so a run that dies after paying keeps it on record
//   4. Budget enforcement: throws BudgetExceededError before calling the provider
//   5. Status tracking: pipeline_steps row written before + after the step fn

export interface StepContext {
  reelId: string
  stepName: PipelineStepName
  inputHash: string
  budgetCap?: number  // cents; defaults to short reel cap
  // False only for deterministic/local work that cannot create provider spend (timings, mix, render,
  // render QA). Those steps must be allowed to finish a reel that has legitimately reached its cap.
  spendsProviderMoney?: boolean
}

export interface StepResult<T> {
  output: T
  costCents: number
  skipped: boolean   // true = idempotency hit, output from cache
}

// A step reports each paid provider call through this sink (cost.add(cents)) the moment it's incurred.
// runStep persists the accrued total on BOTH success and failure, so cost spent before a mid-step throw
// isn't lost — otherwise the budget under-counts real money and its caps under-enforce. `total` is the
// authoritative sum a step returns as its costCents. Steps that don't use the sink behave exactly as
// before (accrued stays 0; nothing extra persisted on failure).
export interface CostSink {
  add: (cents: number) => void
  readonly total: number
}

// ── One live run per step (#27) ──────────────────────────────────────────────────────────────────────
// BullMQ can deliver a job twice: a stalled-job redelivery, or a retry while the first run still works. And
// a worker that dies mid-step leaves its row `running` forever. Before this, both cases re-ran the step and
// paid the provider again, and the dead run's charge was never recorded (reproduced 2026-11-30).
//
// The live run stamps `heartbeat_at` every HEARTBEAT_MS. A `running` row with a fresh heartbeat is in
// flight: another delivery waits for it and then reuses its result. One silent for LEASE_MS was abandoned:
// another delivery may take it over, which is counted, because the provider may already have charged for
// the abandoned work. After MAX_ABANDONED_TAKEOVERS in a row the reel stops, and the creator's Retry is the
// decision to pay again (founder decision 2026-11-30: take over once, then stop).
export const MAX_ABANDONED_TAKEOVERS = 1
function stepTiming() {
  return {
    heartbeatMs: Number(process.env['STEP_HEARTBEAT_MS'] ?? 30_000),
    leaseMs: Number(process.env['STEP_LEASE_MS'] ?? 120_000),
    pollMs: Number(process.env['STEP_CLAIM_POLL_MS'] ?? 2_000),
  }
}
export const ABANDONED_TWICE_MESSAGE = 'Production stopped unexpectedly twice during this step. Retry to run it again.'
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Budget and account checks, run before a step claims its row and spends anything. Throws when the reel,
// its owner or the app may not spend more (or the owner's account isn't active).
async function assertMaySpend(ctx: StepContext): Promise<void> {
  const db = getDb()
  const reel = await db.query.reels.findFirst({ where: eq(reels.id, ctx.reelId) })
  if (!reel) throw new Error(`Reel not found: ${ctx.reelId}`)
  // Per-reel cap: an explicit ctx.budgetCap wins; otherwise scale by the channel's reel length so a
  // long-form or all-animated reel gets proportionate headroom (a flat $8 stranded an 85s animated reel
  // one scene short — 2026-07-24). Still a bounded runaway-spend backstop (budgetCapForSeconds caps it).
  if (ctx.spendsProviderMoney !== false) {
    // Queue jobs can outlive the session that created them. Read the owner's current account status
    // before any paid callback, even for admins; role bypasses quota, never suspension. Null owner
    // remains the documented historical-channel exemption, not a missing referenced account.
    const owner = await getReelOwnerUsage(ctx.reelId)
    if (owner && owner.status !== 'active') {
      throw new UnrecoverableError('Production is paused because the channel owner’s account is not active.')
    }
    let cap = ctx.budgetCap
    if (cap == null) {
      const channel = await db.query.channels.findFirst({ where: eq(channels.id, reel.channelId), columns: { targetSeconds: true } })
      cap = budgetCapForSeconds(channel?.targetSeconds)
    }
    assertBudget(ctx.reelId, reel.costCents, cap)

    // Per-user monthly budget (mid-pipeline). The create-time gate is lagging — a burst of creates all
    // pass at $0, then accrue in parallel past the cap. Re-check the owner's month-to-date spend before
    // each paid step; terminal once reached, so the owner's remaining in-flight reels stop too. Admins are
    // exempt; owner-less legacy reels (null owner) return null and skip the check.
    if (owner && owner.role !== 'admin') {
      assertUserBudget(owner.spendCentsThisMonth, owner.monthlyBudgetCents ?? DEFAULT_USER_LIMITS.monthlyBudgetCents)
    }

    // App-wide daily kill-switch (backstop across all tenants). Only queries when a cap is configured, so
    // it's free in the default (off) case. Terminal when tripped — halts rather than retry-spinning.
    if (GLOBAL_DAILY_SPEND_CAP_CENTS !== null) {
      assertGlobalDailyBudget(await getGlobalSpendTodayCents())
    }
  }
}

export async function runStep<T>(
  ctx: StepContext,
  fn: (cost: CostSink) => Promise<{ output: T; costCents: number }>,
): Promise<StepResult<T>> {
  const db = getDb()
  const timing = stepTiming()
  const thisStep = and(eq(pipelineSteps.reelId, ctx.reelId), eq(pipelineSteps.stepName, ctx.stepName))

  // ── 1. Reuse a finished result, or claim the one live run of this step ─────
  for (;;) {
    const existing = await db.query.pipelineSteps.findFirst({ where: thisStep })

    if (existing?.status === 'done' && existing.inputHash === ctx.inputHash) {
      return {
        output: existing.output as T,
        costCents: 0,  // already paid
        skipped: true,
      }
    }

    // Another delivery is running this step right now: wait for it rather than pay for the same work twice.
    // When it finishes, the loop reuses its result; if it goes silent, the loop takes it over.
    const lastSign = existing?.heartbeatAt ?? existing?.startedAt
    if (existing?.status === 'running' && lastSign && Date.now() - lastSign.getTime() < timing.leaseMs) {
      await sleep(timing.pollMs)
      continue
    }

    // ── 2. Budget pre-check (fail before spending) ──────────────────────────
    await assertMaySpend(ctx)

    // ── 3. Claim the step ────────────────────────────────────────────────────
    // Conditional on the row not being live, so two deliveries racing here can't both win. Taking over a
    // `running` row means its run was abandoned: count it. Any other start begins a fresh count.
    const now = new Date()
    const staleBefore = new Date(now.getTime() - timing.leaseMs).toISOString()
    const [claim] = await db
      .insert(pipelineSteps)
      .values({
        reelId: ctx.reelId,
        stepName: ctx.stepName,
        status: 'running',
        attempt: 1,
        inputHash: ctx.inputHash,
        startedAt: now,
        heartbeatAt: now,
      })
      .onConflictDoUpdate({
        target: [pipelineSteps.reelId, pipelineSteps.stepName],
        set: {
          status: 'running',
          attempt: sql`${pipelineSteps.attempt} + 1`,
          inputHash: ctx.inputHash,
          startedAt: now,
          heartbeatAt: now,
          error: null,
          abandonedInARow: sql`case when ${pipelineSteps.status} = 'running' then ${pipelineSteps.abandonedInARow} + 1 else 0 end`,
          abandonedRuns: sql`${pipelineSteps.abandonedRuns} + case when ${pipelineSteps.status} = 'running' then 1 else 0 end`,
        },
        setWhere: sql`${pipelineSteps.status} <> 'running'
          or coalesce(${pipelineSteps.heartbeatAt}, ${pipelineSteps.startedAt}) is null
          or coalesce(${pipelineSteps.heartbeatAt}, ${pipelineSteps.startedAt}) < ${staleBefore}::timestamp`,
      })
      .returning({ abandonedInARow: pipelineSteps.abandonedInARow })
    if (!claim) continue  // another delivery claimed it between the read and the write

    if (claim.abandonedInARow > MAX_ABANDONED_TAKEOVERS) {
      console.error(`[harness] ${ctx.reelId.slice(0, 8)} ${ctx.stepName}: abandoned ${claim.abandonedInARow} times in a row — stopping for the creator to retry`)
      await db.update(pipelineSteps).set({ status: 'failed', error: ABANDONED_TWICE_MESSAGE, finishedAt: new Date() }).where(thisStep)
      throw new UnrecoverableError(ABANDONED_TWICE_MESSAGE)
    }
    if (claim.abandonedInARow > 0) {
      console.warn(`[harness] ${ctx.reelId.slice(0, 8)} ${ctx.stepName}: taking over an abandoned run (the provider may already have charged for it)`)
    }
    break
  }

  // While the step works, keep its claim fresh so no other delivery takes it over.
  const heartbeat = setInterval(() => {
    db.update(pipelineSteps).set({ heartbeatAt: new Date() }).where(and(thisStep, eq(pipelineSteps.status, 'running')))
      .catch((err: unknown) => console.warn(`[harness] heartbeat failed for ${ctx.reelId.slice(0, 8)} ${ctx.stepName}: ${err instanceof Error ? err.message : String(err)}`))
  }, timing.heartbeatMs)
  heartbeat.unref?.()

  // Spend reported through the sink is written as it happens, so a run that dies after paying keeps it on
  // record. Writes are chained so `persisted` is exact when the step ends; a failed write leaves its cents
  // unpersisted and they are recorded with the step's outcome instead.
  let accrued = 0
  let persisted = 0
  let writes: Promise<void> = Promise.resolve()
  const cost: CostSink = {
    add: (c) => {
      if (c <= 0) return
      accrued += c
      writes = writes.then(async () => {
        try {
          await db.transaction(async (tx) => {
            await tx.update(reels).set({ costCents: sql`${reels.costCents} + ${c}`, updatedAt: new Date() }).where(eq(reels.id, ctx.reelId))
            await tx.update(pipelineSteps).set({ costCents: sql`${pipelineSteps.costCents} + ${c}` }).where(thisStep)
          })
          persisted += c
        } catch (err) {
          console.error(`[harness] could not record ${c}¢ as it was spent for ${ctx.reelId.slice(0, 8)} ${ctx.stepName}; recording it when the step ends:`, err)
        }
      })
    },
    get total() { return accrued },
  }

  // ── 4. Execute ────────────────────────────────────────────────────────────
  try {
    const { output, costCents } = await fn(cost)
    await writes
    // The step's return is its authoritative total; whatever the sink already wrote is part of it.
    const remaining = Math.max(0, costCents - persisted)

    // ── 5. Write output + accumulate cost atomically ──────────────────────
    await db.transaction(async (tx) => {
      await tx
        .update(pipelineSteps)
        .set({
          status: 'done',
          output: output as Record<string, unknown>,
          // ACCUMULATE, don't overwrite: reels.costCents counts every attempt's real spend, so a retry
          // that follows a partially-paid failure must leave the two figures agreeing. Same atomic-SQL
          // reason as the reel increment below — fan-out steps run concurrently.
          costCents: sql`${pipelineSteps.costCents} + ${remaining}`,
          finishedAt: new Date(),
          abandonedInARow: 0,
        })
        .where(
          and(
            eq(pipelineSteps.reelId, ctx.reelId),
            eq(pipelineSteps.stepName, ctx.stepName),
          ),
        )

      if (remaining > 0) {
        // Atomic SQL increment (not reel.costCents + costCents): generate_images / animate_scenes fan out
        // many concurrent runSteps, so a read-modify-write against the value read at step start would drop
        // paid spend under last-write-wins — and understate the total the budget gate enforces against.
        await tx
          .update(reels)
          .set({ costCents: sql`${reels.costCents} + ${remaining}`, updatedAt: new Date() })
          .where(eq(reels.id, ctx.reelId))
      }
    })

    return { output, costCents, skipped: false }
  } catch (err) {
    // Persist any spend that landed BEFORE the throw. Two sources: the cost sink (what the step itself
    // reported) and the error, for providers that paid for one or more calls and THEN failed — llmCall's
    // schema-repair path bills two completions, the TTS chunk loop bills the chunks that succeeded — and
    // carry those cents out on the error because a throw has no return value (see attachSpend). Together
    // they make reels.costCents reflect money actually spent, incl. across retries, so the budget gates
    // enforce against reality. Best-effort: a bookkeeping failure here must not mask the real step error.
    await writes
    const unreturned = accrued - persisted + spendFromError(err)
    if (unreturned > 0) {
      try {
        await db
          .update(reels)
          .set({ costCents: sql`${reels.costCents} + ${unreturned}`, updatedAt: new Date() })
          .where(eq(reels.id, ctx.reelId))
      } catch (costErr) {
        console.error(`[harness] failed to record partial cost for ${ctx.reelId}/${ctx.stepName}:`, costErr)
      }
    }

    // Mark step failed; worker BullMQ retry logic handles re-queueing.
    // The partial spend lands on the STEP row too, not just the reel — a step that paid and then threw is
    // exactly the case per-step attribution exists to expose. Omitting it here would make an expensive
    // failure look free and leave the two figures disagreeing by the amount that most deserves attention.
    await db
      .update(pipelineSteps)
      .set({
        status: 'failed',
        error: String(err),
        ...(unreturned > 0 ? { costCents: sql`${pipelineSteps.costCents} + ${unreturned}` } : {}),
        finishedAt: new Date(),
      })
      .where(
        and(
          eq(pipelineSteps.reelId, ctx.reelId),
          eq(pipelineSteps.stepName, ctx.stepName),
        ),
      )
    throw err
  } finally {
    clearInterval(heartbeat)
  }
}

// Transition reel status and update updatedAt
export async function setReelStatus(
  reelId: string,
  status: string,
): Promise<void> {
  const db = getDb()
  await db.update(reels).set({ status: status as never, updatedAt: new Date() }).where(eq(reels.id, reelId))
}

// Mark a reel permanently failed (called when BullMQ retries are exhausted) so it surfaces in the UI
// instead of silently stalling. Also ensures a 'failed' pipeline_steps row exists for the step — the
// harness already writes one for failures INSIDE runStep (with a richer error); this covers failures
// that throw BEFORE runStep (e.g. validation), so the storyboard banner + retry always have data.
export async function markReelFailed(reelId: string, stepName: string, error: string): Promise<void> {
  const db = getDb()
  const reel = await db.query.reels.findFirst({ where: eq(reels.id, reelId), columns: { status: true } })
  if (!reel) return
  // Never illegally regress a reel that already moved past the pipeline (approved/scheduled→published) or
  // was rejected: a late/duplicate/exhausted job must not flip a terminal-ish reel back to 'failed'. The
  // state machine is the authority on which current statuses may transition to 'failed'.
  if (!canTransition(reel.status as ReelStatus, 'failed')) {
    console.warn(`[harness] skip markReelFailed ${reelId.slice(0, 8)}: ${reel.status} → failed not allowed (${stepName})`)
    return
  }
  await db.update(reels).set({ status: 'failed' as never, updatedAt: new Date() }).where(eq(reels.id, reelId))
  // Only write a fallback row for a step that threw BEFORE runStep wrote anything. If a row for this step
  // already exists — including a fan-out step's per-scene rows ('generate_images:scene3') — keep it: adding
  // a bare 'generate_images' row here would linger 'failed' after a successful retry and falsely surface a
  // retry banner (the per-scene rows are the source of truth). markReelFailed is rare (permanent failure),
  // so scanning the reel's step rows is cheap.
  const rows = await db.query.pipelineSteps.findMany({
    where: eq(pipelineSteps.reelId, reelId),
    columns: { stepName: true, status: true },
  })
  if (hasFailedAttemptForStep(rows, stepName)) return
  await db
    .insert(pipelineSteps)
    .values({ reelId, stepName: stepName as never, status: 'failed', attempt: 1, error, finishedAt: new Date() })
    .onConflictDoUpdate({
      target: [pipelineSteps.reelId, pipelineSteps.stepName],
      set: {
        status: 'failed',
        error,
        finishedAt: new Date(),
      },
    })
}
