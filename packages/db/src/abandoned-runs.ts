import { desc, eq, gt, sql } from 'drizzle-orm'
import { getDb } from './client.js'
import { channels, pipelineSteps, reels } from './schema.js'

// Runs a dead worker abandoned mid-step (specs/step-claim.md, #27). The provider may have charged for one
// without the cost ever being reported, so this is the record of spend that can't be known. It is shown
// beside recorded spend, never added to it as $0.

export interface AbandonedRunSummary {
  /** Abandoned runs, all-time. */
  runs: number
  /** Steps with at least one abandoned run. */
  steps: number
  /** Reels with at least one abandoned run. */
  reels: number
  /** The steps with the most abandoned runs, most recent first among equals. */
  worst: Array<{ reelId: string; channelName: string; stepName: string; abandonedRuns: number; status: string; startedAt: Date | null }>
}

export async function abandonedRunSummary(limit = 10): Promise<AbandonedRunSummary> {
  const db = getDb()
  const abandoned = gt(pipelineSteps.abandonedRuns, 0)
  const [[totals], worst] = await Promise.all([
    db.select({
      runs: sql<number>`coalesce(sum(${pipelineSteps.abandonedRuns}), 0)::int`,
      steps: sql<number>`count(*)::int`,
      reels: sql<number>`count(distinct ${pipelineSteps.reelId})::int`,
    }).from(pipelineSteps).where(abandoned),
    db.select({
      reelId: pipelineSteps.reelId,
      channelName: channels.name,
      stepName: pipelineSteps.stepName,
      abandonedRuns: pipelineSteps.abandonedRuns,
      status: pipelineSteps.status,
      startedAt: pipelineSteps.startedAt,
    })
      .from(pipelineSteps)
      .innerJoin(reels, eq(pipelineSteps.reelId, reels.id))
      .innerJoin(channels, eq(reels.channelId, channels.id))
      .where(abandoned)
      .orderBy(desc(pipelineSteps.abandonedRuns), desc(pipelineSteps.startedAt))
      .limit(limit),
  ])
  return { runs: totals?.runs ?? 0, steps: totals?.steps ?? 0, reels: totals?.reels ?? 0, worst }
}
