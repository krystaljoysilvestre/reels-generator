// The narrator step's request control and selection rules, kept out of the wizard component so they
// can be tested without a browser. See issue #28: a failed or empty voice load must never loop, a slow
// one must end, a late answer must never overwrite a newer one, and the creator's pick is never
// switched behind their back.

/** ElevenLabs voice ids are short alphanumeric strings. Anything else never reaches the provider. */
export function isVoiceId(id: string): boolean {
  return /^[A-Za-z0-9]{8,64}$/.test(id)
}

export const TIMEOUT_MESSAGE = 'That took too long — try again.'

export type LoadOutcome<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'error'; message: string }
  // A newer request replaced this one, or it was cancelled. The caller must not touch any state.
  | { kind: 'stale' }

/**
 * Runs one request at a time for a slot (the recommendation, or the full list):
 * - a repeat call for the same key while one is in flight joins it instead of sending a duplicate;
 * - a call for a different key aborts the older one, whose answer then comes back `stale`;
 * - every request ends: after `timeoutMs` it is aborted and reported as a timeout.
 */
export function createLatestOnly(opts: { timeoutMs: number }) {
  let seq = 0
  let current: { key: string; controller: AbortController; promise: Promise<LoadOutcome<unknown>> } | null = null

  function run<T>(key: string, fn: (signal: AbortSignal) => Promise<T>): Promise<LoadOutcome<T>> {
    if (current && current.key === key) return current.promise as Promise<LoadOutcome<T>>
    current?.controller.abort()
    const mine = ++seq
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, opts.timeoutMs)
    const promise: Promise<LoadOutcome<T>> = (async () => {
      try {
        // Start on the next tick, so `current` below is set before this can settle (a synchronous throw
        // would otherwise run `finally` first and leave a finished request marked as in flight).
        await null
        const data = await fn(controller.signal)
        return mine === seq ? { kind: 'ok', data } : { kind: 'stale' }
      } catch (err) {
        if (mine !== seq) return { kind: 'stale' }
        if (timedOut) return { kind: 'error', message: TIMEOUT_MESSAGE }
        if (controller.signal.aborted) return { kind: 'stale' }
        return { kind: 'error', message: err instanceof Error && err.message ? err.message : 'Something went wrong — try again.' }
      } finally {
        clearTimeout(timer)
        if (current?.controller === controller) current = null
      }
    })()
    current = { key, controller, promise: promise as Promise<LoadOutcome<unknown>> }
    return promise
  }

  return {
    run,
    /** Abort whatever is in flight; its answer comes back `stale`. */
    cancel() {
      seq++
      current?.controller.abort()
      current = null
    },
    inFlight: () => current !== null,
  }
}

export interface PickedVoice {
  providerId: string
  name: string
  gender: string
  description: string
}

/**
 * What happens to the creator's narrator when they re-generate the channel profile.
 * Founder decision 2026-11-30: keep it when the language is unchanged; when the language changed, clear
 * it with a reason and make them choose again (no auto-pick).
 */
export function voiceAfterRegenerate(input: {
  selected: PickedVoice[]
  voiceLanguage: string // the language the pick was made in; '' when unknown
  newLanguage: string
}): { selected: PickedVoice[]; notice: string } {
  const pick = input.selected[0]
  if (!pick) return { selected: [], notice: '' }
  const sameLanguage = input.voiceLanguage === '' || input.voiceLanguage.toLowerCase() === input.newLanguage.toLowerCase()
  if (sameLanguage) return { selected: input.selected, notice: '' }
  return {
    selected: [],
    notice: `${pick.name} narrates in ${input.voiceLanguage}, and your channel is now in ${input.newLanguage}. Pick a ${input.newLanguage} voice.`,
  }
}

/** The language a profile signature (`niche|language|platforms`) was derived for; '' if it has none. */
export function languageOfSignature(sig: string): string {
  const parts = sig.split('|')
  return parts.length >= 3 ? (parts[parts.length - 2] ?? '') : ''
}

/** True when the creator's pick isn't among the rows on screen, so it needs its own "Your narrator" row. */
export function pickNeedsOwnRow(pick: PickedVoice | undefined, shownIds: readonly string[]): boolean {
  return !!pick && !shownIds.includes(pick.providerId)
}

/** The message for a load that succeeded but found nothing to offer. */
export function noVoicesMessage(language: string): string {
  return `We couldn’t find ${language} narrator voices right now. Try again, or choose a voice per story.`
}
