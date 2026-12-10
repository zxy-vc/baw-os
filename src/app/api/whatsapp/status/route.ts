import { NextResponse } from 'next/server'
import { OrgContextError, resolveOrgId } from '@/lib/org-context'
import { cobranzaWhatsAppEnabled, whatsAppConfigured } from '@/lib/whatsapp'

export const dynamic = 'force-dynamic'

export async function GET() {
  const headers = { 'Cache-Control': 'private, no-store' }
  try {
    await resolveOrgId()
  } catch (error) {
    if (error instanceof OrgContextError) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401, headers })
    }
    throw error
  }

  const configured = whatsAppConfigured()
  return NextResponse.json({
    configured,
    cobranza_enabled: configured && cobranzaWhatsAppEnabled(),
  }, { headers })
}
