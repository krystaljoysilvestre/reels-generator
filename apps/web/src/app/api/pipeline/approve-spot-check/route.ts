import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { approveReel, getDb, reels, stories } from '@reels/db'
import { eq } from 'drizzle-orm'
import { requireReelOwner } from '@/lib/api-access'

const InputSchema = z.object({
  reelId: z.string().uuid(),
  // The render revision the creator's screen showed (specs/approval-readiness.md). Required: approval is
  // for the version the creator actually watched, so a request that can't say which one is refused.
  reviewedRevision: z.number().int().min(0),
  opMinutes: z.number().min(0).max(100_000).optional(),
})

// Creator signs off on the rendered reel at the spot-check gate → 'approved'. approveReel() applies the
// shared readiness rule in one conditional write: spot_check, a render that passed its checks, no edits
// since that render, and the same version the creator reviewed. A refusal returns 409 with the reason.
export async function POST(req: NextRequest) {
  const parsed = InputSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: 'Reload the page, then try approving again.' }, { status: 400 })
  const { reelId, reviewedRevision, opMinutes } = parsed.data

  const gate = await requireReelOwner(reelId)
  if (gate instanceof NextResponse) return gate

  const result = await approveReel(reelId, { reviewedRevision, ...(opMinutes !== undefined ? { operatorMinutes: Math.round(opMinutes) } : {}) })
  if (!result.approved) {
    if (!result.readiness || result.readiness.ready) return NextResponse.json({ error: 'Not found' }, { status: 404 })
    return NextResponse.json({ error: result.readiness.message, blocker: result.readiness.blocker }, { status: 409 })
  }

  // Compound the channel's voice DNA: an approved reel's story joins the few-shot reference set, so
  // every future reel is written against the channel's own best work. [Step 2]
  const reel = await getDb().query.reels.findFirst({ where: eq(reels.id, reelId), columns: { storyId: true } })
  if (reel?.storyId) {
    await getDb().update(stories).set({ isReference: true }).where(eq(stories.id, reel.storyId))
  }

  return NextResponse.json({ ok: true })
}
