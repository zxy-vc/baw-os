// BaW OS — Contador de notificaciones no leídas (badge del Inbox)
//
// GET /api/notifications/unread-count responde con el sobre común de la API:
//   { success: true, data: { count: <número> } }
//
// BAW-2 (#192): AppShell y Sidebar leían `json.count` (la raíz), que no existe,
// así que el badge quedaba siempre en 0. El contrato se lee en un solo lugar.

export const UNREAD_COUNT_URL = '/api/notifications/unread-count'

/**
 * Extrae el conteo de la respuesta de la ruta. Devuelve 0 si la respuesta no
 * es un éxito o no trae un entero no negativo (nunca NaN ni negativos: el
 * resultado va directo al badge).
 */
export function unreadCountFromResponse(json: unknown): number {
  if (typeof json !== 'object' || json === null) return 0
  const { success, data } = json as { success?: unknown; data?: unknown }
  if (success !== true || typeof data !== 'object' || data === null) return 0
  const count = (data as { count?: unknown }).count
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
}

/** Pide el conteo de la org activa del usuario. null si la ruta no respondió OK. */
export async function fetchUnreadCount(): Promise<number | null> {
  const res = await fetch(UNREAD_COUNT_URL)
  if (!res.ok) return null
  return unreadCountFromResponse(await res.json())
}

// ── Sondeo ───────────────────────────────────────────────────────────────────

// Mismos nombres que usa useActiveContext al cambiar de compañía. Se repiten
// aquí (y un test comprueba que coinciden) para que este módulo no importe un
// archivo de hooks de React.
export const ACTIVE_ORG_CHANGED_EVENT = 'baw:active-org-changed'
export const ACTIVE_ORG_STORAGE_KEY = 'baw:active_org_id'

type EventTargetLike = {
  addEventListener: (type: string, listener: (e: Event) => void) => void
  removeEventListener: (type: string, listener: (e: Event) => void) => void
}

export interface UnreadPollingOptions {
  intervalMs?: number
  fetchCount?: () => Promise<number | null>
  /** Dónde escuchar el cambio de compañía. Default `window`; null = no escuchar. */
  target?: EventTargetLike | null
}

/**
 * Sondea el contador y entrega cada conteo a `onCount`. Devuelve la función que
 * detiene el sondeo (para el cleanup de un useEffect).
 *
 * El conteo es de la org activa, así que al cambiar de compañía (en esta
 * pestaña o en otra) el badge vuelve a 0 y se pide de nuevo. Una respuesta que
 * se pidió para la compañía anterior, que llega tras detener el sondeo, o que
 * es anterior a otra ya entregada, se descarta: nunca pisa el conteo actual.
 */
export function startUnreadPolling(onCount: (count: number) => void, opts: UnreadPollingOptions = {}): () => void {
  const fetchCount = opts.fetchCount ?? fetchUnreadCount
  const target: EventTargetLike | null =
    opts.target !== undefined ? opts.target : typeof window !== 'undefined' ? window : null
  // Cada lectura lleva un número de orden. Se entrega solo si no es anterior a
  // la última entregada ni anterior al último cambio de compañía: así dos
  // lecturas que se cruzan (de la misma org o de orgs distintas) nunca dejan
  // en el badge el conteo más viejo.
  let seq = 0
  let lastDelivered = 0
  let firstValid = 1
  let stopped = false

  const poll = async () => {
    const mine = ++seq
    let count: number | null = null
    try {
      count = await fetchCount()
    } catch {
      count = null
    }
    if (stopped || mine < firstValid || mine < lastDelivered || count === null) return
    lastDelivered = mine
    onCount(count)
  }
  const onOrgChanged = () => {
    firstValid = seq + 1
    onCount(0)
    void poll()
  }
  const onStorage = (e: Event) => {
    if ((e as StorageEvent).key === ACTIVE_ORG_STORAGE_KEY) onOrgChanged()
  }

  void poll()
  const timer = setInterval(() => void poll(), opts.intervalMs ?? 30_000)
  target?.addEventListener(ACTIVE_ORG_CHANGED_EVENT, onOrgChanged)
  target?.addEventListener('storage', onStorage)

  return () => {
    stopped = true
    clearInterval(timer)
    target?.removeEventListener(ACTIVE_ORG_CHANGED_EVENT, onOrgChanged)
    target?.removeEventListener('storage', onStorage)
  }
}
