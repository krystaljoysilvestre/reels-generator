import { describe, expect, it } from 'vitest'
import { COVER_BLOCKER_MESSAGES, coverReadiness } from './reel-cover.js'

// Cover readiness (specs/approval-readiness.md, "Cover readiness"): publish only the cover built from the
// creator's current words and frame.
const postMeta = { v: 1, title: 'The Title', thumbnailText: 'NEW WORDS', caption: 'Caption', hashtags: [] }
const picked = { frameAssetId: 'frame-2', source: 'creator', shortlist: [], sampled: 0, total: 0 }

describe('coverReadiness', () => {
  it('is ready when the cover was built from the current words and the picked frame', () => {
    expect(coverReadiness({ postMeta, cover: picked, built: { words: 'NEW WORDS', frameAssetId: 'frame-2' } })).toEqual({ ready: true })
  })

  it('is ready with no saved pick, whatever frame the cover fell back to', () => {
    expect(coverReadiness({ postMeta, cover: null, built: { words: 'NEW WORDS', frameAssetId: 'hero' } })).toEqual({ ready: true })
  })

  it('falls back to the title when there are no cover words, as the cover itself does', () => {
    const titleOnly = { ...postMeta, thumbnailText: '' }
    expect(coverReadiness({ postMeta: titleOnly, cover: null, built: { words: 'The Title', frameAssetId: 'f' } })).toEqual({ ready: true })
    expect(coverReadiness({ postMeta: titleOnly, cover: null, built: { words: 'NEW WORDS', frameAssetId: 'f' } }))
      .toMatchObject({ ready: false, blocker: 'cover_out_of_date' })
  })

  it('needs no cover when the reel has no post text yet', () => {
    expect(coverReadiness({ postMeta: null, cover: null, built: null })).toEqual({ ready: true })
  })

  it('refuses a cover still showing the old words', () => {
    expect(coverReadiness({ postMeta, cover: picked, built: { words: 'OLD WORDS', frameAssetId: 'frame-2' } }))
      .toEqual({ ready: false, blocker: 'cover_out_of_date', message: COVER_BLOCKER_MESSAGES.cover_out_of_date })
  })

  it('refuses a cover built from a frame the creator has since replaced', () => {
    expect(coverReadiness({ postMeta, cover: picked, built: { words: 'NEW WORDS', frameAssetId: 'frame-1' } }))
      .toMatchObject({ ready: false, blocker: 'cover_out_of_date' })
  })

  it('refuses when the reel has cover words but no cover file', () => {
    expect(coverReadiness({ postMeta, cover: picked, built: null }))
      .toEqual({ ready: false, blocker: 'cover_missing', message: COVER_BLOCKER_MESSAGES.cover_missing })
  })
})
