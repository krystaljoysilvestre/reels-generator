// Approval readiness — the ONE rule for "may this reel be approved?" (specs/approval-readiness.md).
//
// Approval applies only to the complete, current output the creator actually reviewed. The database
// enforces the same rule atomically in approveReel() (@reels/db); this pure form explains a refusal and
// lets the UI disable the button with the same reason. Keep the two in step: approval-readiness tests in
// @reels/db exercise both against the same cases.

export type ApprovalBlocker =
  | 'not_at_review'          // the reel isn't waiting at the spot-check gate
  | 'no_render'              // nothing has been rendered
  | 'qa_not_passed'          // the final checks haven't passed on the current render
  | 'unrendered_changes'     // the creator changed something the video depends on after it was rendered
  | 'reviewed_older_version' // the request was made from a screen showing an earlier version

export interface ApprovalFacts {
  status: string
  hasRender: boolean
  /** render_qa finished 'done' after the latest render finished. */
  qaPassedForRender: boolean
  renderInputsRevision: number
  renderedRevision: number | null
  /** The revision the creator's screen showed. Undefined = not a creator request (auto mode). */
  reviewedRevision?: number | null | undefined
}

export type ApprovalReadiness = { ready: true } | { ready: false; blocker: ApprovalBlocker; message: string }

export const APPROVAL_BLOCKER_MESSAGES: Record<ApprovalBlocker, string> = {
  not_at_review: 'This reel isn’t waiting for approval.',
  no_render: 'There’s no finished video to approve yet.',
  qa_not_passed: 'The final checks haven’t passed on this video yet.',
  unrendered_changes: 'You’ve made changes since this video was made. Re-render to approve it.',
  reviewed_older_version: 'This reel changed since you opened it. Watch the latest version, then approve.',
}

export function blockedApproval(blocker: ApprovalBlocker): ApprovalReadiness {
  return { ready: false, blocker, message: APPROVAL_BLOCKER_MESSAGES[blocker] }
}

export function approvalReadiness(facts: ApprovalFacts): ApprovalReadiness {
  if (facts.status !== 'spot_check') return blockedApproval('not_at_review')
  if (!facts.hasRender) return blockedApproval('no_render')
  if (!facts.qaPassedForRender) return blockedApproval('qa_not_passed')
  if (facts.renderedRevision !== facts.renderInputsRevision) return blockedApproval('unrendered_changes')
  if (facts.reviewedRevision !== undefined && facts.reviewedRevision !== facts.renderInputsRevision) {
    return blockedApproval('reviewed_older_version')
  }
  return { ready: true }
}
