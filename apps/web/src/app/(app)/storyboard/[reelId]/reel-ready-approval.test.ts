import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APPROVAL_BLOCKER_MESSAGES } from '@reels/core'

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }))
vi.mock('@/components/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }))
import { ReelReady } from './ReelReady'

beforeEach(() => { vi.stubGlobal('React', React) })
afterEach(() => { vi.unstubAllGlobals() })

// #29: the Approve button follows the shared readiness rule (specs/approval-readiness.md).
function render(approvalBlockedReason: string | null) {
  return renderToStaticMarkup(React.createElement(ReelReady, {
    reelId: 'reel', channelId: 'channel', status: 'spot_check', title: 'A finished story', renderUrl: 'reels/reel/final.mp4',
    coverUrl: null, sceneCount: 2, estSecs: 30, timedSecs: 30, voiceName: 'Narrator', musicName: 'None', costCents: 0,
    qa: 'passed', approvalBlockedReason, coverBlockedReason: null, scheduledAt: null, metricsViews: null, postMeta: null,
    onBack: vi.fn(), onRerender: vi.fn(), onApprove: vi.fn(), loading: null, error: null,
    coverPicker: null, publishTools: null, destinations: [], historicalPublications: [], hasSubtitles: false,
  }))
}
const approveButton = (html: string) => html.match(/<button[^>]*>(?:(?!<\/button>).)*Approve reel/s)?.[0] ?? ''

describe('Approve reel button', () => {
  it('is enabled for the current, checked render', () => {
    const html = render(null)
    expect(approveButton(html)).not.toBe('')
    expect(approveButton(html)).not.toContain('disabled')
  })

  it.each(Object.entries(APPROVAL_BLOCKER_MESSAGES))('is disabled with the reason when %s', (_blocker, message) => {
    const html = render(message)
    expect(approveButton(html)).toContain('disabled')
    expect(html).toContain(message)
  })
})
