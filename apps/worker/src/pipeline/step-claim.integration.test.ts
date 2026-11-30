import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { UnrecoverableError } from 'bullmq'
import { channels, getDb, pipelineSteps, reels, users } from '@reels/db'
import { attachSpend } from '@reels/providers'
import type * as Harness from './harness.js'
import type * as Liveness from './liveness.js'

// #27, against a real PostgreSQL database: one live run per step. A duplicate delivery never pays for the
// same work twice, a run abandoned by a dead worker is taken over once and then the reel stops, and spend
// is recorded as it happens. Before this, two concurrent deliveries both paid, a takeover paid again with
// the first charge invisible, and repeated abandonment paid without limit (reproduced 2026-11-30).
const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']
const USER_ID = randomUUID()
const CHANNEL_ID = randomUUID()
const STEP = 'generate_tts' as const
let reelId: string
let harness: typeof Harness
let liveness: typeof Liveness

const ctx = () => ({ reelId, stepName: STEP, inputHash: 'same-inputs' })
const thisStep = () => and(eq(pipelineSteps.reelId, reelId), eq(pipelineSteps.stepName, STEP))
const row = async () => (await getDb().query.pipelineSteps.findFirst({ where: thisStep() }))!
const reelCost = async () => (await getDb().query.reels.findFirst({ where: eq(reels.id, reelId) }))!.costCents
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** The durable ledger (per-step spend) and the creator-visible total must agree. */
async function expectLedgerMatches(cents: number) {
  const [ledger] = await getDb().select({ total: sql<number>`coalesce(sum(${pipelineSteps.costCents}), 0)::int` })
    .from(pipelineSteps).where(eq(pipelineSteps.reelId, reelId))
  expect(await reelCost()).toBe(cents)
  expect(ledger?.total).toBe(cents)
}
/** A row a dead worker left behind: `running`, last sign of life an hour ago. */
async function abandonedRow(extra: Partial<typeof pipelineSteps.$inferInsert> = {}) {
  const anHourAgo = new Date(Date.now() - 3_600_000)
  await getDb().insert(pipelineSteps).values({
    reelId, stepName: STEP, status: 'running', attempt: 1, inputHash: 'same-inputs', startedAt: anHourAgo, heartbeatAt: anHourAgo, ...extra,
  })
}

describe.skipIf(!TEST_DATABASE_URL)('one live run per step (#27)', () => {
  beforeAll(async () => {
    process.env['DATABASE_URL'] = TEST_DATABASE_URL
    delete process.env['GLOBAL_DAILY_SPEND_CAP_CENTS']
    // Shortened so a live run outlasts several leases within the test.
    process.env['STEP_HEARTBEAT_MS'] = '50'
    process.env['STEP_LEASE_MS'] = '400'
    process.env['STEP_CLAIM_POLL_MS'] = '25'
    harness = await import('./harness.js')
    liveness = await import('./liveness.js')
    await getDb().insert(users).values({ id: USER_ID, email: `${USER_ID}@example.test`, status: 'active', monthlyBudgetCents: 100_000 })
    await getDb().insert(channels).values({ id: CHANNEL_ID, userId: USER_ID, name: 'Step claim', nicheDescription: 'Test' })
  })
  beforeEach(async () => {
    reelId = randomUUID()
    await getDb().insert(reels).values({ id: reelId, channelId: CHANNEL_ID, costCents: 0 })
  })
  afterAll(async () => {
    await getDb().delete(channels).where(eq(channels.id, CHANNEL_ID))
    await getDb().delete(users).where(eq(users.id, USER_ID))
    for (const key of ['STEP_HEARTBEAT_MS', 'STEP_LEASE_MS', 'STEP_CLAIM_POLL_MS']) delete process.env[key]
  })

  it('pays once when the same step is delivered twice at the same time', async () => {
    let paid = 0
    const step = async () => { paid++; await sleep(200); return { output: 'audio', costCents: 30 } }
    const [a, b] = await Promise.all([harness.runStep(ctx(), step), harness.runStep(ctx(), step)])
    expect(paid).toBe(1)
    expect([a.output, b.output]).toEqual(['audio', 'audio'])
    expect([a.skipped, b.skipped].sort()).toEqual([false, true])
    await expectLedgerMatches(30)
  })

  it('waits for a live run that outlasts the lease instead of taking it over', async () => {
    let paid = 0
    const long = harness.runStep(ctx(), async () => { paid++; await sleep(1_000); return { output: 'audio', costCents: 30 } })
    await sleep(100)
    const duplicate = await harness.runStep(ctx(), async () => { paid++; return { output: 'duplicate', costCents: 30 } })
    await long
    expect(paid).toBe(1)
    expect(duplicate).toMatchObject({ output: 'audio', skipped: true })
    expect((await row()).abandonedRuns).toBe(0)
  })

  it.each([
    ['with a stale heartbeat', {}],
    ['written before heartbeats existed', { heartbeatAt: null }],
  ])('takes over a run abandoned by a dead worker %s, and records that it was abandoned', async (_label, extra) => {
    await abandonedRow(extra)
    let paid = 0
    await harness.runStep(ctx(), async () => { paid++; return { output: 'audio', costCents: 30 } })
    expect(paid).toBe(1)
    expect(await row()).toMatchObject({ status: 'done', attempt: 2, abandonedInARow: 0, abandonedRuns: 1 })
    await expectLedgerMatches(30)
  })

  it('stops the reel instead of paying again when the step is abandoned a second time in a row', async () => {
    await abandonedRow({ abandonedInARow: 1, abandonedRuns: 1 })
    let paid = 0
    const second = harness.runStep(ctx(), async () => { paid++; return { output: 'audio', costCents: 30 } })
    await expect(second).rejects.toBeInstanceOf(UnrecoverableError)
    await expect(second).rejects.toThrow(harness.ABANDONED_TWICE_MESSAGE)
    expect(paid).toBe(0)
    expect(await row()).toMatchObject({ status: 'failed', error: harness.ABANDONED_TWICE_MESSAGE, abandonedInARow: 2, abandonedRuns: 2 })

    // The creator's Retry is the decision to pay again: it runs, and the lifetime record stays.
    await harness.runStep(ctx(), async () => { paid++; return { output: 'audio', costCents: 30 } })
    expect(paid).toBe(1)
    expect(await row()).toMatchObject({ status: 'done', abandonedInARow: 0, abandonedRuns: 2 })
  })

  it('records spend as it happens, so it is on the reel before the step ends', async () => {
    let midRun = -1
    await harness.runStep(ctx(), async (cost) => {
      cost.add(25)
      // The write is asynchronous; it must land while the step is still running.
      for (const deadline = Date.now() + 2_000; Date.now() < deadline && midRun !== 25; await sleep(20)) midRun = await reelCost()
      cost.add(15)
      return { output: 'audio', costCents: 40 }
    })
    expect(midRun).toBe(25)
    await expectLedgerMatches(40)
  })

  it('keeps spend reported as it happened plus spend carried on the error when a step fails', async () => {
    const failed = harness.runStep(ctx(), async (cost) => {
      cost.add(25)
      throw attachSpend(new Error('upload failed after paying'), 10)
    })
    await expect(failed).rejects.toThrow('upload failed after paying')
    expect((await row()).status).toBe('failed')
    await expectLedgerMatches(35)
  })

  it('reaps a run silent past the threshold, records it as abandoned, and leaves a live long run alone', async () => {
    const anHourAgo = new Date(Date.now() - 3_600_000)
    await abandonedRow()
    const liveReel = randomUUID()
    await getDb().insert(reels).values({ id: liveReel, channelId: CHANNEL_ID, costCents: 0, status: 'rendering' })
    await getDb().insert(pipelineSteps).values({ reelId: liveReel, stepName: 'render', status: 'running', attempt: 1, startedAt: anHourAgo, heartbeatAt: new Date() })

    await liveness.reapStuckReels(30 * 60_000)
    expect(await row()).toMatchObject({ status: 'failed', abandonedRuns: 1 })
    const live = await getDb().query.pipelineSteps.findFirst({ where: and(eq(pipelineSteps.reelId, liveReel), eq(pipelineSteps.stepName, 'render')) })
    expect(live?.status).toBe('running')
  })
})
