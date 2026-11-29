import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { approvalReadiness, blockedApproval, type ApprovalFacts, type ApprovalReadiness } from '@reels/core'
import { getDb } from './client.js'
import { pipelineSteps, reels } from './schema.js'

// Approval readiness, database side (specs/approval-readiness.md). The rule itself is approvalReadiness()
// in @reels/core; approveReel() enforces the same rule in one conditional UPDATE so a change that lands
// between the check and the write can't be approved.

async function bumpRenderInputsRevision(reelId: string) {
  await getDb()
    .update(reels)
    .set({ renderInputsRevision: sql`${reels.renderInputsRevision} + 1`, updatedAt: new Date() })
    .where(eq(reels.id, reelId))
}

/**
 * Run a creator edit that changes what the reel's video would show or sound like. Every such route goes
 * through this (a test in apps/web enforces it), so any render made before the edit stops being
 * approvable. The revision is bumped BEFORE the edit, so approval is refused while it is being written,
 * and AFTER it, so a render that starts mid-edit is not credited with it. Both bumps can only make
 * approval stricter: the worst case is one extra re-render, never a stale approval.
 */
export async function withRenderInputsChange<T>(reelId: string, edit: () => Promise<T>): Promise<T> {
  await bumpRenderInputsRevision(reelId)
  try {
    return await edit()
  } finally {
    await bumpRenderInputsRevision(reelId)
  }
}

/** Fields to set wherever a reel (re)enters the full render chain: records which edits it will include. */
export function renderChainStartFields() {
  return { renderStartedRevision: sql`${reels.renderInputsRevision}` }
}

/** Fields a finished render writes: it now reflects the edits counted when its chain started. */
export function renderFinishedFields() {
  return { renderedRevision: sql`${reels.renderStartedRevision}` }
}

// The current render passed QA: render_qa finished 'done', and no render has finished (or is unfinished)
// since. Correlated on the outer reels row, for use inside a reels query. The outer id is written out with
// its table name: Drizzle can render reels.id as a bare "id", which inside these subqueries would
// silently bind to pipeline_steps.id instead.
const outerReelId = sql.raw('"reels"."id"')
const qaPassedForCurrentRender = sql<boolean>`exists (
  select 1 from ${pipelineSteps} q
  where q.reel_id = ${outerReelId} and q.step_name = 'render_qa' and q.status = 'done'
    and not exists (
      select 1 from ${pipelineSteps} r
      where r.reel_id = ${outerReelId} and r.step_name = 'render'
        and (r.status <> 'done' or r.finished_at > q.finished_at)
    )
)`

/** The facts approvalReadiness() needs, read from the database. Null if the reel doesn't exist. */
export async function loadApprovalFacts(reelId: string): Promise<Omit<ApprovalFacts, 'reviewedRevision'> | null> {
  const [row] = await getDb()
    .select({
      status: reels.status,
      renderUrl: reels.renderUrl,
      renderInputsRevision: reels.renderInputsRevision,
      renderedRevision: reels.renderedRevision,
      qaPassed: qaPassedForCurrentRender,
    })
    .from(reels)
    .where(eq(reels.id, reelId))
  if (!row) return null
  return {
    status: row.status,
    hasRender: Boolean(row.renderUrl),
    qaPassedForRender: Boolean(row.qaPassed),
    renderInputsRevision: row.renderInputsRevision,
    renderedRevision: row.renderedRevision,
  }
}

export type ApproveReelResult = { approved: true } | { approved: false; readiness: ApprovalReadiness | null }

/**
 * Approve a reel only if it is ready at the moment of the write. `reviewedRevision` is the revision the
 * creator's screen showed (required for creator requests; omitted only by auto mode, where nobody
 * reviews). The status condition is the state machine's spot_check → approved edge.
 */
export async function approveReel(
  reelId: string,
  opts: { reviewedRevision?: number; operatorMinutes?: number } = {},
): Promise<ApproveReelResult> {
  const updated = await getDb()
    .update(reels)
    .set({
      status: 'approved',
      ...(opts.operatorMinutes !== undefined ? { operatorMinutes: opts.operatorMinutes } : {}),
      updatedAt: new Date(),
    })
    .where(and(
      eq(reels.id, reelId),
      eq(reels.status, 'spot_check'),
      isNotNull(reels.renderUrl),
      sql`${reels.renderedRevision} = ${reels.renderInputsRevision}`,
      opts.reviewedRevision !== undefined ? eq(reels.renderInputsRevision, opts.reviewedRevision) : undefined,
      qaPassedForCurrentRender,
    ))
    .returning({ id: reels.id })
  if (updated.length > 0) return { approved: true }

  // Refused: explain why from the current state. If the state now looks ready, it changed under the
  // request, so the creator was looking at an earlier version.
  const facts = await loadApprovalFacts(reelId)
  if (!facts) return { approved: false, readiness: null }
  const readiness = approvalReadiness({ ...facts, reviewedRevision: opts.reviewedRevision })
  return { approved: false, readiness: readiness.ready ? blockedApproval('reviewed_older_version') : readiness }
}
