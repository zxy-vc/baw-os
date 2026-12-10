// BaW OS — API Key Authentication for Agent Interface
import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'

/** Comparación en tiempo constante (evita canal lateral por tiempo). */
export function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export function createServiceClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

// ────────────────────────────────────────────────────────────────────────────
// BAW-2 (#72): aquí YA NO hay resolución de org.
//
// Este módulo tenía `getOrgId()`, `getOrgIdAsync()` y `setActiveOrgId()`: un
// cache global en memoria del proceso ("la última org vista", o la más antigua,
// o `BAW_FALLBACK_ORG_ID`). Con 2+ tenants el request de una org podía operar
// sobre otra. Se eliminó al migrar su último uso.
//
// La org de un request se resuelve SIEMPRE por request:
//  - sesión de usuario → `resolveOrgId()` (`src/lib/org-context.ts`) o
//    `requireMemberCaller()` / `requireAdminCaller()` (`src/lib/admin-auth.ts`);
//  - integración con API key → `requireIntegrationCaller()`
//    (`src/lib/integration-auth.ts`): org explícita validada, obligatoria;
//  - agentes → la org de su credencial (`src/lib/agents/auth.ts`).
// No reintroducir estado de org a nivel de módulo.
// ────────────────────────────────────────────────────────────────────────────

export function unauthorized(message = 'Unauthorized') {
  return NextResponse.json(
    { success: false, data: null, error: message },
    { status: 401 }
  )
}

export function apiError(message: string, status = 400) {
  return NextResponse.json(
    { success: false, data: null, error: message },
    { status }
  )
}

export function apiOk<T>(data: T) {
  return NextResponse.json({ success: true, data })
}

/**
 * ¿El request trae la API key global (`BAWOS_API_KEY`)? Es una credencial de
 * plataforma: NO identifica tenant. Las rutas no la usan directo; pasan por
 * `requireIntegrationCaller()`, que además exige una org explícita.
 */
export function validateApiKey(request: NextRequest): boolean {
  const apiKey = request.headers.get('x-api-key')
  const expected = process.env.BAWOS_API_KEY
  if (!expected || !apiKey) return false
  return timingSafeEqualStr(apiKey, expected)
}
