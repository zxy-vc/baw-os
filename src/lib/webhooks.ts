// BaW OS — Webhook Event Dispatcher
import { createServiceClient } from '@/lib/api-auth'

export type WebhookEventType =
  | 'payment.received'
  | 'payment.overdue'
  | 'contract.expiring'
  | 'contract.created'
  | 'incident.opened'
  | 'incident.resolved'
  | 'unit.status_changed'

/**
 * Registra un evento en la bandeja (`webhook_events`) de UNA org.
 *
 * `orgId` es obligatorio: la org validada del caller (sesión o integración).
 * BAW-2 (#72): antes era opcional y caía al shim `getOrgId()`, la org cacheada
 * del proceso, así que el evento podía aparecer en la bandeja de otra org. Sin
 * org no se escribe nada.
 */
export async function logEvent(
  eventType: WebhookEventType | string,
  payload: object,
  source: string,
  orgId: string,
) {
  if (!orgId) {
    console.error('[webhook] Event without org, not logged:', eventType)
    return
  }
  const supabase = createServiceClient()

  const { error } = await supabase.from('webhook_events').insert({
    org_id: orgId,
    event_type: eventType,
    payload,
    source: source || 'api',
    read: false,
  })

  if (error) {
    console.error('[webhook] Failed to log event:', eventType, error.message)
  }
}
