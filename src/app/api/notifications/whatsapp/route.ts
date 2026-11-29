// BaW OS — WhatsApp Notifications API
//
// BAW-2 (#72): solo integración. API key + org explícita validada por request
// (antes: `getOrgId()`, la org cacheada en el proceso). El ocupante debe ser de
// esa org y el registro del mensaje se crea y se actualiza dentro de ella.
import { NextRequest } from 'next/server'
import { createServiceClient, apiError, apiOk } from '@/lib/api-auth'
import {
  requireIntegrationCaller,
  invalidRefFormat,
  malformedRefField,
  INVALID_TEXT_REPRESENTATION,
} from '@/lib/integration-auth'

const MESSAGE_TEMPLATES: Record<string, (name: string) => string> = {
  mora: (name) => `Hola ${name}, tu pago del mes está pendiente. Por favor realiza tu transferencia a la brevedad. BaW.`,
  recordatorio: (name) => `Hola ${name}, te recordamos que tu pago vence pronto. BaW.`,
  welcome: (name) => `Hola ${name}, bienvenido a BaW. Cualquier duda estamos a tus órdenes.`,
}

export async function POST(request: NextRequest) {
  const caller = await requireIntegrationCaller(request, { withBody: true })
  if (!caller.ok) return caller.response
  const { orgId } = caller
  const body = caller.body as { occupant_id?: string; message_type?: string; custom_message?: string }

  const supabase = createServiceClient()

  const { occupant_id, message_type, custom_message } = body
  if (!occupant_id || !message_type) {
    return apiError('occupant_id and message_type are required')
  }
  // El id debe ser un texto: un arreglo u objeto se serializa distinto en el
  // filtro de lectura y en el insert, y llegaba a la escritura (#196).
  if (malformedRefField([{ table: 'occupants', id: occupant_id, field: 'occupant_id' }])) {
    return invalidRefFormat('occupant_id')
  }

  // Get occupant info
  const { data: occupant, error: occErr } = await supabase
    .from('occupants')
    .select('name, phone')
    .eq('id', occupant_id)
    .eq('org_id', orgId) // audit 2026-06-12: sin esto, cross-tenant lookup
    .maybeSingle()

  // Un occupant_id mal formado es un error del caller (400); cualquier otro
  // fallo de la lectura es del servicio (500). En ningún caso se envía nada.
  if (occErr?.code === INVALID_TEXT_REPRESENTATION) return invalidRefFormat('occupant_id')
  if (occErr) return apiError(`No se pudo leer de la base de datos; no se guardó nada: ${occErr.message}`, 500)
  if (!occupant) return apiError('Occupant not found', 404)
  if (!occupant.phone) return apiError('Occupant has no phone number')

  const message = message_type === 'custom'
    ? custom_message || ''
    : (MESSAGE_TEMPLATES[message_type]?.(occupant.name) || custom_message || '')

  if (!message) return apiError('Message is empty')

  // Insert notification record
  const { data: notification, error: insertErr } = await supabase
    .from('whatsapp_notifications')
    .insert({
      org_id: orgId,
      occupant_id,
      message_type,
      message,
      status: 'pending',
    })
    .select()
    .single()

  if (insertErr) return apiError(insertErr.message, 500)

  // Attempt webhook delivery if configured
  const webhookUrl = process.env.WHATSAPP_WEBHOOK_URL
  let status = 'pending'

  if (webhookUrl) {
    try {
      const res = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: occupant.phone, message, message_type }),
      })
      status = res.ok ? 'sent' : 'failed'
    } catch {
      status = 'failed'
    }

    await supabase
      .from('whatsapp_notifications')
      .update({ status, sent_at: status === 'sent' ? new Date().toISOString() : null })
      .eq('id', notification.id)
      .eq('org_id', orgId)
  }

  return apiOk({ ...notification, status, message: status === 'sent' ? 'Mensaje enviado' : status === 'failed' ? 'Error al enviar' : 'Mensaje en cola' })
}
