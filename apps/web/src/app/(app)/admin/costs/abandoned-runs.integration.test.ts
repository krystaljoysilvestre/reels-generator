import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { abandonedRunSummary, channels, getDb, pipelineSteps, reels, users } from '@reels/db'

// #27: runs a dead worker abandoned mid-step are spend that can't be known. The admin costs page counts
// them beside recorded spend instead of letting them read as $0 (specs/step-claim.md).
const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']
const userId = randomUUID()
const channelId = randomUUID()
const reelA = randomUUID()
const reelB = randomUUID()

describe.skipIf(!TEST_DATABASE_URL)('abandoned run summary', () => {
  beforeAll(async () => {
    process.env['DATABASE_URL'] = TEST_DATABASE_URL
    await getDb().insert(users).values({ id: userId, email: `${userId}@example.test`, status: 'active' })
    await getDb().insert(channels).values({ id: channelId, userId, name: 'Abandoned fixture', nicheDescription: 'Fixture' })
    await getDb().insert(reels).values([{ id: reelA, channelId }, { id: reelB, channelId }])
  })
  afterAll(async () => {
    await getDb().delete(channels).where(eq(channels.id, channelId))
    await getDb().delete(users).where(eq(users.id, userId))
  })

  it('counts abandoned runs by step and reel, lists the worst first, and ignores steps never abandoned', async () => {
    const before = await abandonedRunSummary(1_000)
    await getDb().insert(pipelineSteps).values([
      { reelId: reelA, stepName: 'generate_images:scene3', status: 'done', abandonedRuns: 2, startedAt: new Date() },
      { reelId: reelA, stepName: 'render', status: 'failed', abandonedRuns: 1, startedAt: new Date() },
      { reelId: reelB, stepName: 'generate_tts', status: 'done', abandonedRuns: 0, startedAt: new Date() },
    ])
    const after = await abandonedRunSummary(1_000)

    expect(after.runs - before.runs).toBe(3)
    expect(after.steps - before.steps).toBe(2)
    expect(after.reels - before.reels).toBe(1)
    const mine = after.worst.filter((r) => r.reelId === reelA || r.reelId === reelB)
    expect(mine.map((r) => [r.stepName, r.abandonedRuns, r.channelName])).toEqual([
      ['generate_images:scene3', 2, 'Abandoned fixture'],
      ['render', 1, 'Abandoned fixture'],
    ])
  })
})
