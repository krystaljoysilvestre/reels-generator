import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { getDb, reels, pipelineSteps, renderChainStartFields } from '@reels/db'
import { and, desc, eq } from 'drizzle-orm'
import { enqueueStep } from '@reels/queue'
import { baseStepName } from '@reels/core'
import { requireReelOwner } from '@/lib/api-access'
import { recoveryStep } from '@/lib/retry-failure'

// Recover a reel that hard-failed: re-enqueue the step that failed (its prior steps are cached, so
// they skip — no re-pay) and reset the reel to the in-progress status that step belongs to. The
// chain resumes from there. enqueueStep clears the stale failed job so the re-run actually fires.
const STEP_RESET_STATUS: Record<string, string> = {
  generate_story: 'drafting',
  analyze_story: 'storyboard',
  generate_post_meta: 'storyboard',
  breakdown_scenes: 'storyboard',
  generate_images: 'storyboard',
  generate_tts: 'rendering',
  annotate_audio_script: 'rendering',
  compute_timings: 'rendering',
  generate_sfx: 'rendering',
  animate_scenes: 'rendering',
  mix_audio: 'rendering',
  render: 'rendering',
  render_qa: 'rendering',
}

export async function POST(req: NextRequest) {
  const { reelId } = (await req.json().catch(() => ({}))) as { reelId: string }

  const gate = await requireReelOwner(reelId)
  if (gate instanceof NextResponse) return gate

  const db = getDb()

  const reel = await db.query.reels.findFirst({ where: eq(reels.id, reelId) })
  if (!reel) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // The step that stopped the chain (most recent failed step for this reel).
  const failed = await db.query.pipelineSteps.findFirst({
    where: and(eq(pipelineSteps.reelId, reelId), eq(pipelineSteps.status, 'failed')),
    orderBy: [desc(pipelineSteps.finishedAt)],
  })
  const latestDurable = failed ? null : await db.query.pipelineSteps.findFirst({
    where: eq(pipelineSteps.reelId, reelId),
    orderBy: [desc(pipelineSteps.finishedAt)],
  })
  const recoverable = recoveryStep(failed, latestDurable)
  if (!recoverable) return NextResponse.json({ error: 'No failed step to retry' }, { status: 400 })

  // Fan-out steps record per-sub-unit rows ('generate_images:scene3'); re-enqueue the CANONICAL step
  // ('generate_images') the dispatcher knows, and resolve its reset status from the base name.
  const retryStep = baseStepName(recoverable.stepName)
  const resetStatus = STEP_RESET_STATUS[retryStep] ?? 'rendering'
  // A retry from the top of the render chain re-reads every input, so the render it makes includes every
  // edit so far. A retry further in reuses earlier steps' output and keeps the revision its chain started
  // with, so edits made since then still need a re-render before approval (specs/approval-readiness.md).
  await db.update(reels).set({
    status: resetStatus as never,
    ...(retryStep === 'generate_tts' ? renderChainStartFields() : {}),
    updatedAt: new Date(),
  }).where(eq(reels.id, reelId))

  // Clear the selected failed row before re-enqueueing. runStep will replace its status for ordinary
  // canonical/fan-out rows; fallback canonical rows can otherwise remain failed forever after recovery.
  if (recoverable.status === 'failed') {
    await db.update(pipelineSteps).set({ status: 'pending', error: null, finishedAt: null }).where(eq(pipelineSteps.id, recoverable.id))
  }

  await enqueueStep({
    reelId,
    stepName: retryStep,
    // generate_story needs the channel + language to (re)derive the story.
    ...(retryStep === 'generate_story' ? { channelId: reel.channelId, language: reel.language } : {}),
  })

  return NextResponse.json({ ok: true, retriedStep: retryStep })
}
