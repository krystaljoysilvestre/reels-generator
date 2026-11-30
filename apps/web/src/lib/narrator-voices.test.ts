import { describe, expect, it } from 'vitest'
import {
  createLatestOnly,
  isVoiceId,
  languageOfSignature,
  noVoicesMessage,
  pickNeedsOwnRow,
  TIMEOUT_MESSAGE,
  voiceAfterRegenerate,
} from './narrator-voices'

const deferred = <T,>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
// Resolves when the signal aborts, the way fetch rejects.
const abortable = <T,>(signal: AbortSignal, inner: Promise<T>) =>
  Promise.race([inner, new Promise<T>((_, rej) => signal.addEventListener('abort', () => rej(new Error('aborted'))))])

describe('createLatestOnly', () => {
  it('reports a failure, then succeeds on retry (failed-then-successful)', async () => {
    const slot = createLatestOnly({ timeoutMs: 1000 })
    const first = await slot.run('sig', async () => { throw new Error('Could not load voices — try again.') })
    expect(first).toEqual({ kind: 'error', message: 'Could not load voices — try again.' })
    expect(slot.inFlight()).toBe(false)
    const second = await slot.run('sig', async () => ['voiceA'])
    expect(second).toEqual({ kind: 'ok', data: ['voiceA'] })
  })

  it('joins repeated clicks for the same request instead of sending duplicates', async () => {
    const slot = createLatestOnly({ timeoutMs: 1000 })
    const gate = deferred<string[]>()
    let calls = 0
    const fn = async () => { calls++; return gate.promise }
    const a = slot.run('sig', fn)
    const b = slot.run('sig', fn)
    const c = slot.run('sig', fn)
    gate.resolve(['voiceA'])
    expect(await Promise.all([a, b, c])).toEqual([{ kind: 'ok', data: ['voiceA'] }, { kind: 'ok', data: ['voiceA'] }, { kind: 'ok', data: ['voiceA'] }])
    expect(calls).toBe(1)
  })

  it('never lets a late answer for an older request overwrite a newer one', async () => {
    const slot = createLatestOnly({ timeoutMs: 1000 })
    const old = deferred<string>()
    // The old request ignores abort and answers late anyway — it must still come back stale.
    const first = slot.run('old-profile', async () => old.promise)
    const second = slot.run('new-profile', async () => 'new')
    old.resolve('old')
    expect(await first).toEqual({ kind: 'stale' })
    expect(await second).toEqual({ kind: 'ok', data: 'new' })
  })

  it('aborts the older request when a newer one starts', async () => {
    const slot = createLatestOnly({ timeoutMs: 1000 })
    let aborted = false
    const first = slot.run('old', (signal) => {
      signal.addEventListener('abort', () => { aborted = true })
      return abortable(signal, new Promise<string>(() => {}))
    })
    await Promise.resolve()
    void slot.run('new', async () => 'new')
    expect(await first).toEqual({ kind: 'stale' })
    expect(aborted).toBe(true)
  })

  it('ends a request that never answers with a timeout the creator can retry', async () => {
    const slot = createLatestOnly({ timeoutMs: 20 })
    const out = await slot.run('sig', (signal) => abortable(signal, new Promise<string>(() => {})))
    expect(out).toEqual({ kind: 'error', message: TIMEOUT_MESSAGE })
    expect(slot.inFlight()).toBe(false)
    expect(await slot.run('sig', async () => 'ok')).toEqual({ kind: 'ok', data: 'ok' })
  })

  it('reports a cancelled request as stale', async () => {
    const slot = createLatestOnly({ timeoutMs: 1000 })
    const out = slot.run('sig', (signal) => abortable(signal, new Promise<string>(() => {})))
    await Promise.resolve()
    slot.cancel()
    expect(await out).toEqual({ kind: 'stale' })
  })

  it('treats a synchronous throw as a finished request, so a retry runs', async () => {
    const slot = createLatestOnly({ timeoutMs: 1000 })
    const out = await slot.run('sig', () => { throw new Error('boom') })
    expect(out).toEqual({ kind: 'error', message: 'boom' })
    expect(await slot.run('sig', async () => 'ok')).toEqual({ kind: 'ok', data: 'ok' })
  })
})

describe('voiceAfterRegenerate', () => {
  const blake = { providerId: 'voiceB', name: 'Blake', gender: 'male', description: '' }

  it('keeps the pick when the language is unchanged', () => {
    expect(voiceAfterRegenerate({ selected: [blake], voiceLanguage: 'English', newLanguage: 'english' })).toEqual({ selected: [blake], notice: '' })
  })
  it('keeps the pick when its language is unknown (older drafts)', () => {
    expect(voiceAfterRegenerate({ selected: [blake], voiceLanguage: '', newLanguage: 'Tagalog' }).selected).toEqual([blake])
  })
  it('clears the pick with a reason when the language changed', () => {
    const r = voiceAfterRegenerate({ selected: [blake], voiceLanguage: 'English', newLanguage: 'Tagalog' })
    expect(r.selected).toEqual([])
    expect(r.notice).toContain('Blake')
    expect(r.notice).toContain('Tagalog')
  })
  it('has nothing to do without a pick', () => {
    expect(voiceAfterRegenerate({ selected: [], voiceLanguage: 'English', newLanguage: 'Tagalog' })).toEqual({ selected: [], notice: '' })
  })
})

describe('helpers', () => {
  it('reads the language from a profile signature, even when the niche contains a pipe', () => {
    expect(languageOfSignature('Odd | towns|English|tiktok')).toBe('English')
    expect(languageOfSignature('')).toBe('')
  })
  it('restored draft: a pick missing from the list on screen gets its own row', () => {
    const pick = { providerId: 'voiceGone', name: 'Old Narrator', gender: 'male', description: '' }
    expect(pickNeedsOwnRow(pick, ['voiceA', 'voiceB'])).toBe(true)
    expect(pickNeedsOwnRow(pick, ['voiceGone'])).toBe(false)
    expect(pickNeedsOwnRow(undefined, [])).toBe(false)
  })
  it('accepts provider ids only', () => {
    expect(isVoiceId('MFZUKuGQUsGJPQjTS4wC')).toBe(true)
    expect(isVoiceId('../etc/passwd')).toBe(false)
    expect(isVoiceId('')).toBe(false)
  })
  it('names the language when nothing was found', () => {
    expect(noVoicesMessage('Tagalog')).toContain('Tagalog')
  })
})
