import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Approval readiness (specs/approval-readiness.md) depends on every route that changes what a reel's
// video shows or sounds like going through withRenderInputsChange(). This test makes that a decision for
// every pipeline route: a new route fails here until it is classified.

/** Routes that change the video's inputs. Each must write through withRenderInputsChange(). */
const CHANGES_THE_VIDEO = [
  'add-sound', 'edit-scene-text', 'preview-animation', 'preview-sound', 'regen-image', 'remove-sound',
  'save-video-effects', 'set-music-mood', 'set-reel-music', 'set-scene-image', 'set-scene-image-upload',
  'set-scene-motion', 'set-scene-onscreen', 'set-scene-tier', 'set-voice', 'suggest-motion',
]

/** Routes that don't, and why. */
const LEAVES_THE_VIDEO_ALONE: Record<string, string> = {
  'active-renders': 'read only',
  'approve-spot-check': 'the approval itself',
  'approve-story': 'before any render',
  'create-compilation': 'creates a separate compilation',
  'create-reel': 'creates a new reel',
  'export-post-package': 'read only',
  'export-subtitles': 'read only',
  'mark-published': 'publishing record',
  'post-meta': 'post text and cover: packaging, not the video',
  'preview-voice': 'no reel writes',
  'provide-story': 'before any render',
  'publish-youtube': 'publishing',
  'record-metrics': 'performance numbers',
  'regen-options': 'proposes options; only records their cost',
  'regenerate-story': 'before any render',
  'reject-story': 'before any render',
  'retry-reel': 'restarts the pipeline; sets the render-start revision itself',
  'scene-image-upload': 'issues an upload URL; set-scene-image-upload applies the image',
  'set-cover-frame': 'cover: blocks publishing, not approval',
  'stems': 'read only',
  'status': 'read only',
  'trigger-render': 'starts the render; sets the render-start revision itself',
  'update-op-minutes': 'operator time tracking',
}

const routesDir = __dirname
const routes = readdirSync(routesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)

describe('render-input routes', () => {
  it('classifies every pipeline route', () => {
    const classified = new Set([...CHANGES_THE_VIDEO, ...Object.keys(LEAVES_THE_VIDEO_ALONE)])
    expect(routes.filter((route) => !classified.has(route))).toEqual([])
    expect([...classified].filter((route) => !routes.includes(route))).toEqual([])
  })

  it.each(CHANGES_THE_VIDEO)('%s writes through withRenderInputsChange', (route) => {
    const source = readFileSync(join(routesDir, route, 'route.ts'), 'utf8')
    expect(source).toContain('withRenderInputsChange(')
  })
})
