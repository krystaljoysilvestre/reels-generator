import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assets } from '@reels/db'
import { attachSpend, spendFromError } from '@reels/providers'
import type * as DbModule from '@reels/db'
import type * as ProvidersModule from '@reels/providers'
import type * as ChildProcessModule from 'node:child_process'
import type * as FsPromisesModule from 'node:fs/promises'
import type { CostSink } from '../harness.js'
import { animateScenes } from './animate-scenes.js'

type AssetRow = { id: string; kind: string; storageKey: string; costCents?: number; meta: Record<string, unknown> }
const state = vi.hoisted(() => ({
  db: null as unknown,
  reel: { id: 'reel-1', channelId: 'channel-1', timings: null, costCents: 0 },
  assetRows: [] as AssetRow[],
  steps: new Map<string, { inputHash: string; output: unknown; costCents: number }>(),
  generateVideo: vi.fn(),
  llmCall: vi.fn(),
  downloadBuffer: vi.fn(),
  execFile: vi.fn(),
  spotFoley: vi.fn(),
}))

vi.mock('@reels/db', async (importOriginal) => ({
  ...await importOriginal<typeof DbModule>(),
  getDb: () => state.db,
}))
vi.mock('@reels/providers', async (importOriginal) => ({
  ...await importOriginal<typeof ProvidersModule>(),
  generateVideo: state.generateVideo,
  llmCall: state.llmCall,
  downloadBuffer: state.downloadBuffer,
}))
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof ChildProcessModule>(),
  execFile: state.execFile,
}))
vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof FsPromisesModule>(),
  mkdir: vi.fn(), writeFile: vi.fn(), rm: vi.fn(),
  readFile: async () => Buffer.from('QA frame'),
}))
vi.mock('./foley-spot.js', () => ({ spotFoleyForReel: state.spotFoley }))
// Exercise production clip generation, QA, rerolls and asset persistence. Replace only external
// transports and the separately tested harness ledger/cache; no provider, database or ffmpeg runs.
vi.mock('../harness.js', () => ({
  runStep: async (
    ctx: { stepName: string; inputHash: string },
    run: (cost: CostSink) => Promise<{ output: unknown; costCents: number }>,
  ) => {
    const cached = state.steps.get(ctx.stepName)
    if (cached?.inputHash === ctx.inputHash) return { output: cached.output, costCents: 0, skipped: true }
    let total = 0
    const sink: CostSink = { add: (amount) => { total += amount }, get total() { return total } }
    try {
      const result = await run(sink)
      state.reel.costCents += result.costCents
      state.steps.set(ctx.stepName, { ...result, inputHash: ctx.inputHash })
      return { ...result, skipped: false }
    } catch (error) {
      state.reel.costCents += total + spendFromError(error)
      throw error
    }
  },
}))

function makeDb() {
  return {
    query: {
      reels: { findFirst: async () => state.reel },
      channels: { findFirst: async () => ({ targetSeconds: 30 }) },
      scenes: { findMany: async () => [{ id: 'scene-1', idx: 0, tier: 'video', imageAssetId: 'image-1', motionPrompt: 'Slow camera drift' }] },
      assets: { findMany: async () => state.assetRows },
    },
    insert: (table: unknown) => ({
      values: (values: Omit<AssetRow, 'id'>) => ({
        onConflictDoUpdate: async () => {
          if (table !== assets) throw new Error('Unexpected insert in fixture')
          const existing = state.assetRows.find((asset) => asset.storageKey === values.storageKey)
          if (existing) Object.assign(existing, values)
          else state.assetRows.push({ ...values, id: 'video-1' })
        },
      }),
    }),
  }
}

const step = () => state.steps.get('animate_scenes:s0v0')!
const video = () => state.assetRows.find((asset) => asset.kind === 'video')!

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  state.reel = { id: 'reel-1', channelId: 'channel-1', timings: null, costCents: 0 }
  state.assetRows = [{ id: 'image-1', kind: 'image', storageKey: 'still.png', meta: {} }]
  state.steps.clear()
  state.db = makeDb()
  state.generateVideo.mockResolvedValue({ asset: { storageKey: 'clip.mp4', meta: {} }, costCents: 35 })
  state.downloadBuffer.mockResolvedValue(Buffer.from('video'))
  state.execFile.mockImplementation((_command: string, _args: string[], callback: (error: Error | null) => void) => callback(null))
  state.llmCall.mockResolvedValue({ data: { pass: true, issues: [] }, costCents: 1 })
})
afterEach(() => vi.restoreAllMocks())

describe('animateScenes QA cost accounting', () => {
  it('keeps a clip after paid QA fails and returns the incurred QA spend to the harness', async () => {
    state.llmCall.mockRejectedValueOnce(attachSpend(new Error('QA schema repair exhausted'), 4))

    await animateScenes('reel-1')

    expect(state.reel.costCents).toBe(39)
    expect(step().costCents).toBe(39)
    expect(video().costCents).toBe(39)
    expect(video().meta).not.toHaveProperty('qaIssues')
    expect(state.generateVideo).toHaveBeenCalledTimes(1)
    expect(state.llmCall).toHaveBeenCalledTimes(1)
    expect(state.spotFoley).toHaveBeenCalledWith('reel-1')
  })

  it('includes paid QA failure on a reroll alongside both generated clips and the first verdict', async () => {
    state.llmCall
      .mockResolvedValueOnce({ data: { pass: false, issues: ['Hands warp'] }, costCents: 2 })
      .mockRejectedValueOnce(attachSpend(new Error('QA schema repair exhausted'), 4))

    await animateScenes('reel-1')

    expect(state.generateVideo).toHaveBeenCalledTimes(2)
    expect(state.llmCall).toHaveBeenCalledTimes(2)
    expect(state.reel.costCents).toBe(76)
    expect(step().costCents).toBe(76)
    expect(video().costCents).toBe(76)
    expect(video().meta).not.toHaveProperty('qaIssues')
  })

  it('counts successful QA once and reuses its existing clip without further paid calls', async () => {
    await animateScenes('reel-1')
    await animateScenes('reel-1')

    expect(state.reel.costCents).toBe(36)
    expect(step().costCents).toBe(36)
    expect(video().costCents).toBe(36)
    expect(state.generateVideo).toHaveBeenCalledTimes(1)
    expect(state.llmCall).toHaveBeenCalledTimes(1)
  })

  it('does not repeat paid QA on a completed step cache hit', async () => {
    await animateScenes('reel-1')
    // Simulate a stale asset listing while the durable per-scene step is already complete.
    state.assetRows = state.assetRows.filter((asset) => asset.kind === 'image')
    await animateScenes('reel-1')

    expect(state.reel.costCents).toBe(36)
    expect(state.generateVideo).toHaveBeenCalledTimes(1)
    expect(state.llmCall).toHaveBeenCalledTimes(1)
  })

  it('keeps unpaid frame extraction failure free and continues with the generated clip', async () => {
    state.execFile.mockImplementationOnce((_command: string, _args: string[], callback: (error: Error) => void) => callback(new Error('ffmpeg failed')))

    await animateScenes('reel-1')

    expect(state.reel.costCents).toBe(35)
    expect(step().costCents).toBe(35)
    expect(video().costCents).toBe(35)
    expect(state.llmCall).not.toHaveBeenCalled()
    expect(state.generateVideo).toHaveBeenCalledTimes(1)
    expect(state.spotFoley).toHaveBeenCalledWith('reel-1')
  })

  it('does not invent QA spend when a provider error carries no paid usage', async () => {
    state.llmCall.mockRejectedValueOnce(new Error('Provider unavailable before a paid response'))

    await animateScenes('reel-1')

    expect(state.reel.costCents).toBe(35)
    expect(step().costCents).toBe(35)
    expect(video().costCents).toBe(35)
    expect(state.generateVideo).toHaveBeenCalledTimes(1)
  })
})
