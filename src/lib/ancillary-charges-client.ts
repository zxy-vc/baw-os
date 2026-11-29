// BaW OS — Acciones de la página /ancillary-charges contra su API
//
// BAW-2 (#193): "terminar" un cargo pasa por el servidor (PATCH
// /api/ancillary-charges, que solo da de baja), que exige membresía activa y
// resuelve la org activa AL CONFIRMAR. Vive aparte de la página para poder probarlo sin DOM.

export interface EndChargeResult {
  ok: boolean
  /** Mensaje del servidor cuando no se pudo terminar. */
  error?: string
}

/** Pide al servidor terminar un cargo (status 'ended'). Nunca lanza. */
export async function endAncillaryCharge(id: string): Promise<EndChargeResult> {
  try {
    const res = await fetch(`/api/ancillary-charges?id=${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'ended' }),
    })
    const json = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null
    // Solo es éxito si el servidor lo confirma: un 404 (cargo de otra org o ya
    // inexistente) o un 401 (membresía revocada) NO es "terminado".
    if (!res.ok || json?.success !== true) {
      return { ok: false, error: json?.error || `No se pudo terminar el cargo (${res.status})` }
    }
    return { ok: true }
  } catch {
    return { ok: false, error: 'Error de red — intenta de nuevo' }
  }
}
