import { z } from 'zod'
import { PostMetaSchema, thumbnailOverlay } from './post-meta.js'

// The reel's COVER selection — which frame the cover is built from, who chose it, and the ranked
// shortlist behind the recommendation. Persisted on `reels.cover` (migration 0058).
//
// The frame used to be picked at compose time by `first scene with isHero && an image, else the first
// scene with an image`, with nothing recorded — so nothing could override it and nothing could explain it.
// This makes the decision durable, attributable, and disagreeable-with.

export const CoverFrameCandidateSchema = z.object({
  assetId: z.string(),
  sceneIdx: z.number().int().nonnegative(),
  score: z.number().min(0).max(10),
  reason: z.string(), // shown beside the frame, so the recommendation can be argued with
  // Where type could sit without covering the subject. Recorded by the ranking pass because it is nearly
  // free to ask while the model is already looking at the frame. NOTHING CONSUMES IT YET — the treatment
  // still places type at a fixed edge. It is the input a per-frame placement would need, and capturing it
  // now means that change needs no second vision pass.
  textSpace: z.enum(['top', 'bottom', 'left', 'right', 'none']),
})
export type CoverFrameCandidate = z.infer<typeof CoverFrameCandidateSchema>

export const ReelCoverSchema = z.object({
  // The frame the cover is composed from.
  frameAssetId: z.string(),
  // PROVENANCE, and the load-bearing field. 'creator' means a human picked this frame, and a later
  // ranking pass must leave it alone: human choice outranks generated choice until explicitly reset. Same
  // rule the platform title follows. Never widen this to include a value that a re-rank may overwrite
  // without checking.
  source: z.enum(['ranked', 'creator']),
  // Ranked best-first. Empty when a creator picked a frame on a reel that was never ranked.
  shortlist: z.array(CoverFrameCandidateSchema).default([]),
  // What the ranking actually looked at versus what existed. Recorded because the pass SAMPLES on long
  // reels, and a shortlist that silently omitted 30 of 42 frames would read as "these are the best" when
  // it means "these are the best of the ones we showed it".
  sampled: z.number().int().nonnegative().default(0),
  total: z.number().int().nonnegative().default(0),
})
export type ReelCover = z.infer<typeof ReelCoverSchema>

/** Did a human choose this frame? Then a re-rank must not move it. */
export function coverIsCreatorChosen(cover: unknown): boolean {
  const parsed = ReelCoverSchema.safeParse(cover)
  return parsed.success && parsed.data.source === 'creator'
}

// ── Cover readiness (specs/approval-readiness.md, "Cover readiness") ─────────────────────────────────
// Publishing ships the cover file as it is at that moment. The cover is rebuilt off to the side
// (compose_cover) whenever the creator changes its words or frame, so for a few seconds, or for good if a
// rebuild failed, the file can show what the creator has already replaced. A cover is current only when it
// was built from today's words and, if one was picked, today's frame. Every cover file records both, so
// nothing else needs tracking.

/** Every reel's cover lives at this one key, upserted in place on each rebuild. */
export const coverStorageKey = (reelId: string) => `reels/${reelId}/thumbnail.jpg`

export type CoverBlocker = 'cover_missing' | 'cover_out_of_date'

export const COVER_BLOCKER_MESSAGES: Record<CoverBlocker, string> = {
  cover_missing: 'Your cover is still being made. Try again in a moment.',
  cover_out_of_date: 'Your cover is still updating with your latest changes. Try again in a moment.',
}

export interface CoverFacts {
  /** reels.post_meta, unparsed. */
  postMeta: unknown
  /** reels.cover, unparsed. */
  cover: unknown
  /** What the cover file was built from (its asset's meta), or null if there is no cover file. */
  built: { words: unknown; frameAssetId: unknown } | null
}

export type CoverReadiness = { ready: true } | { ready: false; blocker: CoverBlocker; message: string }

const blockedCover = (blocker: CoverBlocker): CoverReadiness => ({ ready: false, blocker, message: COVER_BLOCKER_MESSAGES[blocker] })

/** Can this reel's cover be published as it is? */
export function coverReadiness({ postMeta, cover, built }: CoverFacts): CoverReadiness {
  // No cover words means no cover is made (composeCover returns null), and the platform picks a frame.
  const meta = PostMetaSchema.safeParse(postMeta)
  const words = meta.success ? thumbnailOverlay(meta.data) : ''
  if (!words) return { ready: true }

  if (!built) return blockedCover('cover_missing')
  if (built.words !== words) return blockedCover('cover_out_of_date')
  // No saved pick: the cover falls back to the hero frame, which only a re-render changes.
  const picked = ReelCoverSchema.safeParse(cover)
  if (picked.success && built.frameAssetId !== picked.data.frameAssetId) return blockedCover('cover_out_of_date')
  return { ready: true }
}
