// BaW OS — GET /api/cron/cobranza · automatización de cobranza (recordatorios + mora)
// El cron diario manda recordatorios preventivos y avisos de mora por WhatsApp.
// Modo real vs dry-run lo controla COBRANZA_WHATSAPP_ENABLED:
//   - flag 'true'  → el cron envía WhatsApp real (a menos que se fuerce ?dry_run=true)
//   - cualquier otro valor → dry-run de WhatsApp, sin omitir la persistencia de mora.
import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { cobranzaRunner } from '@/lib/agents/cobranza'
import { executeAgentRun } from '@/lib/agents/runner'
import { cobranzaWhatsAppEnabled, whatsAppConfigured } from '@/lib/whatsapp'
import { timingSafeEqualStr } from '@/lib/api-auth'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const cronSecret = process.env.CRON_SECRET || ''
  const token = (request.headers.get('authorization') || '').replace(/^Bearer\s+/, '')
  if (!cronSecret || !timingSafeEqualStr(token, cronSecret)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const dryRunParams = new URL(request.url).searchParams.getAll('dry_run')
  let dryRunReason: string | null = null
  if (!cobranzaWhatsAppEnabled()) {
    dryRunReason = 'whatsapp_disabled'
  } else if (dryRunParams.includes('true')) {
    dryRunReason = 'dry_run_requested'
  } else if (dryRunParams.some((value) => value !== 'false')) {
    dryRunReason = 'invalid_dry_run_parameter'
  } else if (!whatsAppConfigured()) {
    dryRunReason = 'whatsapp_not_configured'
  }
  const mode = { dry_run: dryRunReason !== null, dry_run_reason: dryRunReason }

  const supabase = createServiceClient()
  const { data: orgs, error } = await supabase.from('organizations').select('id')
  if (error) {
    return NextResponse.json({ error: error.message, ...mode }, { status: 500 })
  }
  if (!orgs || orgs.length === 0) {
    return NextResponse.json({ message: 'No organizations', ...mode, runs: [] })
  }

  const runs: Array<{ org_id: string; run_id?: string; status: string; error?: string }> = []
  for (const org of orgs) {
    const orgId = org.id as string
    try {
      const result = await executeAgentRun(cobranzaRunner, {
        orgId,
        agentId: 'cobranza',
        triggeredBy: 'cron',
        input: { dry_run: mode.dry_run },
      })
      runs.push({ org_id: orgId, run_id: result.runId, status: result.status })
    } catch (e) {
      runs.push({
        org_id: orgId,
        status: 'failed',
        error: e instanceof Error ? e.message : 'run_failed',
      })
    }
  }

  return NextResponse.json({ message: 'OK', ...mode, runs })
}
