import { beforeEach, describe, expect, it, vi } from 'vitest'
import { assets } from '@reels/db'
import { attachSpend, spendFromError } from '@reels/providers'
import { AudioScriptSchema } from '@reels/core'
import type * as DbModule from '@reels/db'
import type * as ProvidersModule from '@reels/providers'
import type { CostSink } from '../harness.js'
import { generateSfx } from './generate-sfx.js'

type AssetRow = { storageKey: string; costCents: number; meta: Record<string, unknown> }
const state = vi.hoisted(() => ({
  db: null as unknown,
  audioScript: null as unknown,
  assetRows: [] as AssetRow[],
  steps: new Map<string, { inputHash: string; output: unknown; costCents: number }>(),
  spent: 0,
  failedCost: 0,
  failPersistence: false,
  provider: vi.fn(),
}))
vi.mock('@reels/db', async (importOriginal) => ({
  ...await importOriginal<typeof DbModule>(),
  getDb: () => state.db,
}))
vi.mock('@reels/providers', async (importOriginal) => ({
  ...await importOriginal<typeof ProvidersModule>(),
  generateSfx: state.provider,
}))
// Use the real pool and production SFX orchestration. Only provider/database transports and the
// independently tested harness ledger/cache are replaced, so no external calls run in these tests.
vi.mock('../harness.js', () => ({
  runStep: async (
    ctx: { stepName: string; inputHash: string },
    run: (cost: CostSink) => Promise<{ output: unknown; costCents: number }>,
  ) => {
    const cached = state.steps.get(ctx.stepName)
    if (cached?.inputHash === ctx.inputHash) return { output: cached.output, costCents: 0, skipped: true }
    let total = 0
    const sink: CostSink = { add: (cents) => { total += cents }, get total() { return total } }
    try {
      const result = await run(sink)
      state.spent += result.costCents
      state.steps.set(ctx.stepName, { ...result, inputHash: ctx.inputHash })
      return { ...result, skipped: false }
    } catch (error) {
      state.failedCost = total + spendFromError(error)
      state.spent += state.failedCost
      throw error
    }
  },
}))

function makeDb() {
  return {
    query: {
      reels: { findFirst: async () => ({ id: 'reel-1', channelId: 'channel-1', storyId: null, audioScript: state.audioScript, operatorSfx: [] }) },
      channels: { findFirst: async () => ({ audioPacks: { ambientPacks: {}, sfxEnabled: true } }) },
      assets: { findMany: async () => state.assetRows },
    },
    insert: (table: unknown) => ({
      values: (values: AssetRow) => ({
        onConflictDoUpdate: async () => {
          if (table !== assets) throw new Error('Unexpected fixture insert')
          if (state.failPersistence) throw new Error('Database write failed after synthesis')
          state.assetRows.push(values)
        },
      }),
    }),
  }
}

const click = { anchor: 'Shape the story', prompt: 'A soft button click', targetDurationSec: 2 }
const sweep = { anchor: 'A finished reel', prompt: 'A gentle air sweep', targetDurationSec: 5 }
const completedStep = () => state.steps.get('generate_sfx')!

beforeEach(() => {
  state.provider.mockReset()
  state.provider.mockImplementation(async ({ anchorLabel }: { anchorLabel: string }) => ({
    audioStorageKey: `reels/reel-1/sfx/${anchorLabel}.mp3`,
    durationMs: anchorLabel === click.anchor ? 2000 : 5000,
    costCents: anchorLabel === click.anchor ? 2 : 4,
  }))
  state.audioScript = AudioScriptSchema.parse({ ambient: { packTags: ['quiet'] }, sfx: [click, sweep] })
  state.assetRows = []
  state.steps.clear()
  state.spent = 0
  state.failedCost = 0
  state.failPersistence = false
  state.db = makeDb()
})

describe('generateSfx pooled cost accounting', () => {
  it('records paid upload failure and successful sibling spend, then only regenerates the missing cue', async () => {
    state.provider
      .mockResolvedValueOnce({ audioStorageKey: 'reels/reel-1/sfx/click.mp3', durationMs: 2000, costCents: 2 })
      .mockRejectedValueOnce(attachSpend(new Error('Upload failed after paid synthesis'), 4))

    await expect(generateSfx('reel-1')).rejects.toThrow('1/2 sfx cue(s) failed: Upload failed after paid synthesis')
    expect(state.failedCost).toBe(6)
    expect(state.spent).toBe(6)
    expect(state.assetRows).toHaveLength(1)
    expect(state.assetRows[0]!.meta['anchor']).toBe(click.anchor)
    expect(state.steps.has('generate_sfx')).toBe(false)

    await generateSfx('reel-1')
    expect(state.provider).toHaveBeenCalledTimes(3)
    expect(state.provider.mock.calls[2]![0]).toMatchObject({ anchorLabel: sweep.anchor })
    expect(state.spent).toBe(10)
    expect(completedStep().costCents).toBe(4)
    expect(state.assetRows).toHaveLength(2)
  })

  it('preserves spend from every failed cue when the pool combines their errors', async () => {
    state.provider
      .mockRejectedValueOnce(attachSpend(new Error('First upload failed'), 2))
      .mockRejectedValueOnce(attachSpend(new Error('Second upload failed'), 4))

    await expect(generateSfx('reel-1')).rejects.toThrow('2/2 sfx cue(s) failed')
    expect(state.failedCost).toBe(6)
    expect(state.spent).toBe(6)
    expect(state.assetRows).toHaveLength(0)
  })

  it('charges successful cues once and skips them on step and per-asset cache hits', async () => {
    await generateSfx('reel-1')
    expect(completedStep().costCents).toBe(6)
    await generateSfx('reel-1')
    expect(state.spent).toBe(6)
    expect(state.provider).toHaveBeenCalledTimes(2)

    // A missing batch ledger still must reuse the individually persisted successful cues.
    state.steps.clear()
    await generateSfx('reel-1')
    expect(completedStep().costCents).toBe(0)
    expect(state.spent).toBe(6)
    expect(state.provider).toHaveBeenCalledTimes(2)
    expect(state.assetRows).toHaveLength(2)
  })

  it('does not invent spend for an unpaid provider failure', async () => {
    state.provider.mockRejectedValueOnce(new Error('Provider unavailable before synthesis'))

    await expect(generateSfx('reel-1')).rejects.toThrow('Provider unavailable before synthesis')
    expect(state.failedCost).toBe(4)
    expect(state.spent).toBe(4)
    expect(state.assetRows).toHaveLength(1)
  })

  it('still records successful synthesis exactly once if asset persistence subsequently fails', async () => {
    state.audioScript = AudioScriptSchema.parse({ ambient: { packTags: ['quiet'] }, sfx: [click] })
    state.failPersistence = true

    await expect(generateSfx('reel-1')).rejects.toThrow('Database write failed after synthesis')
    expect(state.failedCost).toBe(2)
    expect(state.spent).toBe(2)
    expect(state.assetRows).toHaveLength(0)
  })
})
