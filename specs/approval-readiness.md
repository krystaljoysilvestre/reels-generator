# Approval readiness

**Status:** Built, verified locally against PostgreSQL; not yet deployed
**Date:** 2026-11-29
**Issue:** #29 (block approval of incomplete or stale output)

## The rule

Approval applies only to the complete, current output the creator actually reviewed. A reel can be
approved only when, at the moment of the write, all of these hold:

1. It is waiting at the spot-check gate (`status = 'spot_check'`) and has a rendered video.
2. That render passed its final checks: `render_qa` finished `done` after the latest `render` finished.
3. Nothing the video depends on changed since that render started.
4. The creator's screen showed this version (creator requests only; auto mode has no reviewer).

The rule lives once, as `approvalReadiness()` in `@reels/core`, which explains a refusal and drives the
disabled Approve button. `approveReel()` in `@reels/db` enforces the same rule in one conditional
`UPDATE … WHERE`, so a change landing between check and write cannot be approved. Both the creator route
(`/api/pipeline/approve-spot-check`) and auto mode (`auto-gate.ts`) approve only through `approveReel()`.

## Why a revision counter, not the render's input hash

The render step's input hash is built from what it consumes: timings, the audio mix, scene images. A script
edit doesn't change any of those until the chain re-runs TTS and timing, so comparing hashes cannot see it.
The reel instead counts creator edits.

- `reels.render_inputs_revision`: bumped by every route that changes what the video shows or sounds like.
- `reels.render_started_revision`: copied from the counter when a full render chain starts
  (`trigger-render`, auto mode's storyboard → rendering, and a retry from `generate_tts`). A retry further
  into the chain keeps the old value, because it reuses work made before later edits.
- `reels.rendered_revision`: set from `render_started_revision` when the render step finishes.

Ready means `rendered_revision = render_inputs_revision`. Creator requests must also send `reviewedRevision`,
the counter value the page showed, and it must equal the current counter.

## The shared helper

Every render-affecting route writes through `withRenderInputsChange(reelId, edit)`. It bumps the counter
before the edit (approval is refused while the edit is being written) and after it (a render that started
mid-edit isn't credited with it). Both bumps can only make approval stricter. The worst case is one extra
re-render, never a stale approval.

`apps/web/src/app/api/pipeline/render-inputs-routes.test.ts` makes this a decision for every pipeline route.
It lists the 16 routes that change the video, and fails if one doesn't call the helper. It also lists the
routes that don't change the video, with the reason, and fails if a new route is in neither list.

## What does not invalidate approval

- **Cover and post text** (`set-cover-frame`, `post-meta`): packaging, not the video. A cover that is still
  being built blocks publishing, not approval. That publishing check is a follow-up: `compose_cover` runs
  outside `runStep` and leaves no durable record yet.
- **Channel-level settings** (caption style, grade): they apply to every reel. The approved video is still
  the one the creator watched.

## Pending or failed production work

Any render-chain work moves the reel out of `spot_check`, and a failed render-chain step moves it to
`failed`. Any other work that changes the video goes through an edit route and bumps the counter. The rule
therefore covers pending and failed work without scanning `pipeline_steps` for stale rows. Such a scan
would block approval forever on a leftover row that no current render depends on.

## Deploy note

Migration `0069_approval_readiness` adds the three columns. It treats every existing reel as current:
`render_started_revision = 0` everywhere, and `rendered_revision = 0` where a render exists. A reel already
waiting for approval at deploy stays approvable. Only edits made after deploy invalidate a render.

## Evidence

- `apps/web/src/app/api/pipeline/approve-spot-check/route.integration.test.ts` (real PostgreSQL) covers:
  - the current render approved;
  - a script edit refused;
  - the re-rendered edit approved;
  - a stale screen refused;
  - an edit made mid-render not credited;
  - a missing render;
  - QA running, failed, or older than the render;
  - a re-render in progress;
  - a missing reviewed version;
  - auto mode;
  - another tenant refused.

  Before the fix, the edited-script, missing-render and mid-approval re-render cases all returned 200.
- `apps/web/src/app/(app)/storyboard/[reelId]/reel-ready-approval.test.ts` checks the button:
  - enabled when ready;
  - disabled, with the reason, for each blocker.
