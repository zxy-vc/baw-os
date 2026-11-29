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
