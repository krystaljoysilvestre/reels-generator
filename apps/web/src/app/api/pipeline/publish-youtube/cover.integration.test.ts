import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { and, eq, inArray } from 'drizzle-orm'
import { assets, channels, getDb, reels, users } from '@reels/db'
import { coverStorageKey } from '@reels/core'
import type * as Database from '@reels/db'

// Cover readiness (specs/approval-readiness.md, "Cover readiness"), against a real PostgreSQL database.
// Publishing ships the cover the creator last saved, never one still being rebuilt.
const mocks = vi.hoisted(() => ({ owner: vi.fn(), enqueue: vi.fn(), upload: vi.fn(), download: vi.fn(), auth: vi.fn() }))
vi.mock('@/lib/api-access', () => ({ requireReelOwner: mocks.owner }))
vi.mock('@reels/queue', () => ({ enqueueStep: mocks.enqueue }))
vi.mock('@reels/providers', () => ({
  uploadToYouTube: mocks.upload, downloadBuffer: mocks.download, toElevenLabsLang: () => 'en',
  checkRateLimit: async () => ({ ok: true }),
}))
vi.mock('@reels/db', async () => ({
  ...await vi.importActual<typeof Database>('@reels/db'),
  resolveYouTubeAuth: mocks.auth, markConnectionError: vi.fn(),
}))
import { POST as publishYouTube } from './route'
import { GET as exportPackage } from '../export-post-package/route'
import { PATCH as savePostMeta } from '../post-meta/route'
import { POST as setCoverFrame } from '../set-cover-frame/route'

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']
const userId = randomUUID()
const channelIds: string[] = []
let reelId: string
let frameA: string
let frameB: string

const postMeta = (thumbnailText: string) => ({ v: 1, title: 'The Title', thumbnailText, hook: '', caption: 'Caption', hashtags: [], language: '' })
const json = (url: string, method: string, body: unknown) => new NextRequest(`https://app.example.test/api/pipeline/${url}`, {
  method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
})
const publish = () => publishYouTube(json('publish-youtube', 'POST', { reelId }))
const download = () => exportPackage(new NextRequest(`https://app.example.test/api/pipeline/export-post-package?reelId=${reelId}`))
const saveWords = (words: string) => savePostMeta(json('post-meta', 'PATCH', { reelId, postMeta: postMeta(words) }))
async function refusal(response: Response) {
  expect(response.status).toBe(409)
  return ((await response.json()) as { blocker: string }).blocker
}
const rebuildsRequested = () => mocks.enqueue.mock.calls.filter(([job]) => (job as { stepName: string }).stepName === 'compose_cover').length
/** What compose_cover does: rebuild the file in place and record what it was built from. */
async function coverBuiltFrom(words: string, frameAssetId: string) {
  await getDb().update(assets).set({ meta: { role: 'thumbnail', title: words, frameAssetId }, createdAt: new Date() })
    .where(and(eq(assets.reelId, reelId), eq(assets.storageKey, coverStorageKey(reelId))))
}

describe.skipIf(!TEST_DATABASE_URL)('cover readiness for publishing', () => {
  beforeAll(async () => {
    process.env['DATABASE_URL'] = TEST_DATABASE_URL
    await getDb().insert(users).values({ id: userId, email: `${userId}@example.test`, status: 'active' })
  })
  beforeEach(async () => {
    vi.resetAllMocks()
    mocks.owner.mockResolvedValue({ id: userId, status: 'active', role: 'tester' })
    mocks.enqueue.mockResolvedValue(undefined)
    mocks.auth.mockResolvedValue({ clientId: 'fixture', clientSecret: 'fixture', refreshToken: 'fixture' })
    mocks.download.mockImplementation(async (key: string) => Buffer.from(`file ${key}`))
    mocks.upload.mockResolvedValue({ videoId: 'fixture-video', url: 'https://youtu.be/fixture-video' })
    const channelId = randomUUID()
    reelId = randomUUID()
    frameA = randomUUID()
    frameB = randomUUID()
    channelIds.push(channelId)
    const db = getDb()
    await db.insert(channels).values({ id: channelId, userId, name: 'Cover test', nicheDescription: 'Fixture', targetPlatforms: ['youtube_shorts'] })
    // An approved reel whose cover was built from its current words and its picked frame.
    await db.insert(reels).values({
      id: reelId, channelId, status: 'approved', renderUrl: `reels/${reelId}/final.mp4`, postMeta: postMeta('OLD WORDS'),
      cover: { frameAssetId: frameA, source: 'ranked', shortlist: [], sampled: 0, total: 0 },
    })
    await db.insert(assets).values([
      { reelId, kind: 'render', provider: 'fixture', storageKey: `reels/${reelId}/final.mp4` },
      { id: frameA, reelId, kind: 'image', provider: 'fixture', storageKey: `reels/${reelId}/scene-1.webp` },
      { id: frameB, reelId, kind: 'image', provider: 'fixture', storageKey: `reels/${reelId}/scene-2.webp` },
      { reelId, channelId, kind: 'image', provider: 'local', storageKey: coverStorageKey(reelId), meta: { role: 'thumbnail', title: 'OLD WORDS', frameAssetId: frameA } },
    ])
  })
  afterAll(async () => {
    if (channelIds.length) await getDb().delete(channels).where(inArray(channels.id, channelIds))
    await getDb().delete(users).where(eq(users.id, userId))
  })

  it('publishes a current cover', async () => {
    expect((await publish()).status).toBe(200)
    expect(mocks.upload).toHaveBeenCalledWith(expect.objectContaining({ thumbnailJpeg: Buffer.from(`file ${coverStorageKey(reelId)}`) }))
  })

  it('refuses to publish or export a cover still showing the old words, and asks for a rebuild', async () => {
    expect(await saveWords('NEW WORDS')).toMatchObject({ status: 200 })
    expect(rebuildsRequested()).toBe(1)
    expect(await refusal(await publish())).toBe('cover_out_of_date')
    expect(await refusal(await download())).toBe('cover_out_of_date')
    expect(mocks.upload).not.toHaveBeenCalled()
    expect(rebuildsRequested()).toBe(3)
  })

  it('publishes once the rebuild has landed', async () => {
    await saveWords('NEW WORDS')
    await coverBuiltFrom('NEW WORDS', frameA)
    expect((await publish()).status).toBe(200)
    expect(mocks.upload).toHaveBeenCalledOnce()
  })

  it('retries a rebuild that never ran when the same words are saved again', async () => {
    mocks.enqueue.mockRejectedValueOnce(new Error('queue down'))
    expect(await (await saveWords('NEW WORDS')).json()).toMatchObject({ coverRebuildQueueFailed: true })
    expect(await (await saveWords('NEW WORDS')).json()).toMatchObject({ coverRebuilding: true })
    expect(mocks.enqueue).toHaveBeenCalledTimes(2)
  })

  it('does not ask for a rebuild when a save leaves the cover current', async () => {
    expect(await (await saveWords('OLD WORDS')).json()).toMatchObject({ coverRebuilding: false })
    expect(mocks.enqueue).not.toHaveBeenCalled()
  })

  it('refuses a cover built from a frame the creator has since replaced', async () => {
    expect((await setCoverFrame(json('set-cover-frame', 'POST', { reelId, assetId: frameB }))).status).toBe(200)
    expect(await refusal(await publish())).toBe('cover_out_of_date')
    await coverBuiltFrom('OLD WORDS', frameB)
    expect((await publish()).status).toBe(200)
  })

  it('refuses when there are cover words but no cover file', async () => {
    await getDb().delete(assets).where(and(eq(assets.reelId, reelId), eq(assets.storageKey, coverStorageKey(reelId))))
    expect(await refusal(await publish())).toBe('cover_missing')
    expect(await refusal(await download())).toBe('cover_missing')
  })

  it('publishes a reel with no post text, which has no cover to wait for', async () => {
    await getDb().update(reels).set({ postMeta: null }).where(eq(reels.id, reelId))
    await getDb().delete(assets).where(and(eq(assets.reelId, reelId), eq(assets.storageKey, coverStorageKey(reelId))))
    expect((await publish()).status).toBe(200)
  })
})
