import type { NextRequest } from 'next/server'
import { NextResponse } from 'next/server'
import { checkRateLimit, voiceAvailability } from '@reels/providers'
import { requireApiUser } from '@/lib/api-access'
import { isVoiceId } from '@/lib/narrator-voices'

export const dynamic = 'force-dynamic'

// Is a saved narrator voice still usable? Free (catalog reads only), but each call reaches the provider,
// so it is rate-limited per user. `unknown` means the check itself failed — the wizard keeps the voice
// and lets the creator carry on; only a confirmed `missing` asks them to pick another.
export async function GET(req: NextRequest) {
  const gate = await requireApiUser()
  if (gate instanceof NextResponse) return gate
  const id = req.nextUrl.searchParams.get('id') ?? ''
  if (!isVoiceId(id)) return NextResponse.json({ error: 'Invalid voice id' }, { status: 400 })
  if (!(await checkRateLimit(`voices:check:${gate.id}`, 30, 60_000)).ok) {
    return NextResponse.json({ status: 'unknown' })
  }
  try {
    return NextResponse.json({ status: await voiceAvailability(id) })
  } catch (err) {
    console.warn(`[voices] availability check failed for ${id}:`, err instanceof Error ? err.message : err)
    return NextResponse.json({ status: 'unknown' })
  }
}
