import { and, eq } from 'drizzle-orm'
import { coverReadiness, coverStorageKey, type CoverReadiness } from '@reels/core'
import { getDb } from './client.js'
import { assets, reels } from './schema.js'

// Cover readiness, database side (specs/approval-readiness.md, "Cover readiness"). The rule is
// coverReadiness() in @reels/core; this reads its facts. Every publishing path (the YouTube route, the
// export zip, auto-publish) checks it before shipping the cover file.

/** Can this reel's cover be published as it is? Null if the reel doesn't exist. */
export async function loadCoverReadiness(reelId: string): Promise<CoverReadiness | null> {
  const db = getDb()
  const reel = await db.query.reels.findFirst({ where: eq(reels.id, reelId), columns: { postMeta: true, cover: true } })
  if (!reel) return null
  const coverAsset = await db.query.assets.findFirst({
    where: and(eq(assets.reelId, reelId), eq(assets.storageKey, coverStorageKey(reelId))),
    columns: { meta: true },
  })
  const meta = (coverAsset?.meta ?? null) as { title?: unknown; frameAssetId?: unknown } | null
  return coverReadiness({
    postMeta: reel.postMeta,
    cover: reel.cover,
    built: coverAsset ? { words: meta?.title, frameAssetId: meta?.frameAssetId } : null,
  })
}
