import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { and, eq, inArray } from 'drizzle-orm'
import { approveReel, channels, getDb, pipelineSteps, reels, renderFinishedFields, scenes, stories, users } from '@reels/db'

// #29 approval readiness (specs/approval-readiness.md), against a real PostgreSQL database. Approval
// applies only to the complete, current output the creator actually reviewed.
const mocks = vi.hoisted(() => ({ owner: vi.fn(), enqueue: vi.fn() }))
vi.mock('@/lib/api-access', () => ({ requireReelOwner: mocks.owner }))
vi.mock('@reels/queue', () => ({ enqueueStep: mocks.enqueue }))
import { POST as approve } from './route'
import { POST as editSceneText } from '../edit-scene-text/route'
import { POST as setSceneTier } from '../set-scene-tier/route'
import { POST as triggerRender } from '../trigger-render/route'

const TEST_DATABASE_URL = process.env['TEST_DATABASE_URL']
const userId = randomUUID()
const channelIds: string[] = []
let reelId: string
let storyId: string

function post(url: string, body: unknown) {
  return new NextRequest(`https://app.example.test/api/pipeline/${url}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
  })
}
const reelRow = async () => (await getDb().query.reels.findFirst({ where: eq(reels.id, reelId) }))!
const approveAt = (reviewedRevision: number) => approve(post('approve-spot-check', { reelId, reviewedRevision }))
const editScript = () => editSceneText(post('edit-scene-text', { reelId, sceneIdx: 2, narrationText: 'A different ending.' }))
const rerender = () => triggerRender(post('trigger-render', { reelId, voiceId: 'voice-1' }))
async function refusal(response: Response) {
  expect(response.status).toBe(409)
  return ((await response.json()) as { blocker: string }).blocker
}
async function setStep(stepName: 'render' | 'render_qa', status: 'done' | 'running' | 'failed', finishedAt: Date) {
  await getDb().update(pipelineSteps).set({ status, finishedAt })
    .where(and(eq(pipelineSteps.reelId, reelId), eq(pipelineSteps.stepName, stepName)))
}
/** What the worker does when a render chain finishes and passes its checks. */
async function finishRender() {
  await getDb().update(reels).set({ ...renderFinishedFields(), status: 'spot_check' }).where(eq(reels.id, reelId))
  await setStep('render', 'done', new Date(Date.now() + 1_000))
  await setStep('render_qa', 'done', new Date(Date.now() + 2_000))
}

describe.skipIf(!TEST_DATABASE_URL)('approval readiness (#29)', () => {
  beforeAll(async () => {
    process.env['DATABASE_URL'] = TEST_DATABASE_URL
    await getDb().insert(users).values({ id: userId, email: `${userId}@example.test`, status: 'active' })
  })
  beforeEach(async () => {
    vi.resetAllMocks()
    mocks.owner.mockResolvedValue({ id: userId, status: 'active', role: 'tester' })
    mocks.enqueue.mockResolvedValue(undefined)
    const channelId = randomUUID()
    storyId = randomUUID()
    reelId = randomUUID()
    channelIds.push(channelId)
    const db = getDb()
    await db.insert(channels).values({ id: channelId, userId, name: 'Approval test', nicheDescription: 'Fixture' })
    await db.insert(stories).values({ id: storyId, channelId, title: 'Fixture', body: 'First line.\nSecond line.' })
    // A reel whose render (of revision 0) passed its checks and waits at the spot-check gate.
    await db.insert(reels).values({
      id: reelId, channelId, storyId, status: 'spot_check', voiceId: 'voice-1', renderUrl: `reels/${reelId}/final.mp4`,
      renderInputsRevision: 0, renderStartedRevision: 0, renderedRevision: 0,
    })
    await db.insert(scenes).values([
      { reelId, idx: 1, narrationText: 'First line.' },
      { reelId, idx: 2, narrationText: 'Second line.' },
    ])
    const renderedAt = new Date()
    await db.insert(pipelineSteps).values([
      { reelId, stepName: 'render', status: 'done', finishedAt: renderedAt },
      { reelId, stepName: 'render_qa', status: 'done', finishedAt: new Date(renderedAt.getTime() + 1_000) },
    ])
  })
  afterAll(async () => {
    if (channelIds.length) await getDb().delete(channels).where(inArray(channels.id, channelIds))
    await getDb().delete(users).where(eq(users.id, userId))
  })

  it('approves the current render the creator reviewed', async () => {
    expect((await approveAt(0)).status).toBe(200)
    expect((await reelRow()).status).toBe('approved')
    expect((await getDb().query.stories.findFirst({ where: eq(stories.id, storyId) }))!.isReference).toBe(true)
  })

  it('refuses approval after the script was edited since the last render, from any screen', async () => {
    // "Back to editing" on a finished reel: the edit is accepted and the reel stays in spot_check.
    expect((await editScript()).status).toBe(200)
    const reel = await reelRow()
    expect(reel.status).toBe('spot_check')
    expect(reel.renderInputsRevision).toBeGreaterThan(0)
    // The video still speaks "Second line.", whether the request carries the old or the new revision.
    expect(await refusal(await approveAt(0))).toBe('unrendered_changes')
    expect(await refusal(await approveAt(reel.renderInputsRevision))).toBe('unrendered_changes')
    expect((await reelRow()).status).toBe('spot_check')
  })

  it('approves again once the edit has been re-rendered and checked', async () => {
    await editScript()
    const edited = (await reelRow()).renderInputsRevision
    expect((await rerender()).status).toBe(200)
    expect((await reelRow()).renderStartedRevision).toBe(edited)
    await finishRender()
    expect((await approveAt(edited)).status).toBe(200)
  })

  it('refuses approval from a screen showing an earlier version, even if the reel is now ready', async () => {
    await editScript()
    await rerender()
    await finishRender()
    // The creator's tab loaded before the edit and never showed the new render.
    expect(await refusal(await approveAt(0))).toBe('reviewed_older_version')
    expect((await reelRow()).status).toBe('spot_check')
  })

  it('does not credit a render with an edit made while it was rendering', async () => {
    await rerender()
    // set-scene-tier has no status gate, so an edit can land mid-render.
    expect((await setSceneTier(post('set-scene-tier', { reelId, sceneIdx: 1, tier: 'video' }))).status).toBe(200)
    await finishRender()
    expect(await refusal(await approveAt((await reelRow()).renderInputsRevision))).toBe('unrendered_changes')
  })

  it('refuses approval when the reel has no render', async () => {
    await getDb().update(reels).set({ renderUrl: null }).where(eq(reels.id, reelId))
    expect(await refusal(await approveAt(0))).toBe('no_render')
  })

  it.each([
    ['still running', 'running' as const, 1_000],
    ['failed', 'failed' as const, 1_000],
    ['from an earlier render', 'done' as const, -60_000],
  ])('refuses approval when the final checks are %s', async (_label, status, offsetMs) => {
    await setStep('render_qa', status, new Date(Date.now() + offsetMs))
    expect(await refusal(await approveAt(0))).toBe('qa_not_passed')
  })

  it('refuses approval once a re-render has started, and leaves the render running', async () => {
    expect((await rerender()).status).toBe(200)
    expect(await refusal(await approveAt(0))).toBe('not_at_review')
    expect((await reelRow()).status).toBe('rendering')
  })

  it('refuses a request that does not say which version was reviewed', async () => {
    expect((await approve(post('approve-spot-check', { reelId }))).status).toBe(400)
    expect((await reelRow()).status).toBe('spot_check')
  })

  it('applies the same rule to auto mode, which approves without a reviewed version', async () => {
    await editScript()
    expect(await approveReel(reelId)).toMatchObject({ approved: false, readiness: { blocker: 'unrendered_changes' } })
    await rerender()
    await finishRender()
    expect(await approveReel(reelId)).toEqual({ approved: true })
    expect((await reelRow()).status).toBe('approved')
  })

  it('keeps the ownership check: another tenant cannot approve', async () => {
    mocks.owner.mockResolvedValue(NextResponse.json({ error: 'Not found' }, { status: 404 }))
    expect((await approveAt(0)).status).toBe(404)
    expect((await reelRow()).status).toBe('spot_check')
  })
})
