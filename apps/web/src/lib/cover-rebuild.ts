import { enqueueStep } from '@reels/queue'

/**
 * Ask the worker to rebuild a reel's cover from its current words and frame. Free (no model call) and
 * takes seconds. Best-effort: a queue outage is logged and the caller still answers; the next save or
 * publish attempt asks again. Returns whether the rebuild was queued.
 */
export async function requestCoverRebuild(reelId: string, from: string): Promise<boolean> {
  try {
    await enqueueStep({ reelId, stepName: 'compose_cover' })
    return true
  } catch (err) {
    console.warn(`[${from}] cover rebuild not queued for ${reelId.slice(0, 8)}: ${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}
