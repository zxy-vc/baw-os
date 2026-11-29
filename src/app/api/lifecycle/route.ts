// BaW OS — API unificada de ciclo de vida (Archivar / Restaurar)
//
// GET  /api/lifecycle?entity=&id=        → lectura: qué registros cuelgan de la entidad
// POST /api/lifecycle  { entity, id, action: 'archive'|'restore' }
//
// Solo owner/admin del tenant (o platform admin). Scoping estricto por org:
// la entidad debe pertenecer a la org activa del caller; una entidad de otra
// org responde 404, igual que una inexistente.
//
// BAW-2 (#169): `delete` y `force_delete` están DESHABILITADOS (409). Las FKs
// son por id, no por (org_id, id): un borrado físico podía borrar o modificar
// filas de otra org por cascada. Ver src/lib/lifecycle.ts.

import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { requireAdminCaller } from '@/lib/admin-auth'
import {
  archiveEntity,
  restoreEntity,
  checkBlockers,
  entityBelongsToOrg,
  ENTITY_LABEL,
  LifecycleNotFoundError,
  type LifecycleEntity,
} from '@/lib/lifecycle'

export const dynamic = 'force-dynamic'

const VALID_ENTITIES: LifecycleEntity[] = ['building', 'unit', 'contract', 'occupant']
const VALID_ACTIONS = ['archive', 'restore'] as const
type Action = (typeof VALID_ACTIONS)[number]
// Acciones que existieron y ya no se ejecutan (#169). Se reconocen para
// responder 409 con la alternativa, en vez de un 400 genérico.
const DISABLED_ACTIONS = ['delete', 'force_delete']

function isEntity(v: unknown): v is LifecycleEntity {
  return typeof v === 'string' && (VALID_ENTITIES as string[]).includes(v)
}

function notFound(entity: LifecycleEntity) {
  return NextResponse.json({ success: false, error: `${ENTITY_LABEL[entity]} no encontrado` }, { status: 404 })
}

export async function GET(req: NextRequest) {
  const auth = await requireAdminCaller()
  if (!auth.ok) return NextResponse.json({ success: false, error: auth.message }, { status: auth.status })

  const entity = req.nextUrl.searchParams.get('entity')
  const id = req.nextUrl.searchParams.get('id')
  if (!isEntity(entity) || !id) {
    return NextResponse.json({ success: false, error: 'entity e id requeridos' }, { status: 400 })
  }

  const db = createServiceClient()
  if (!(await entityBelongsToOrg(db, entity, id, auth.orgId))) return notFound(entity)

  const preflight = await checkBlockers(db, entity, id)
  return NextResponse.json({ success: true, data: preflight })
}

export async function POST(req: NextRequest) {
  const auth = await requireAdminCaller()
  if (!auth.ok) return NextResponse.json({ success: false, error: auth.message }, { status: auth.status })

  let body: { entity?: unknown; id?: unknown; action?: unknown }
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, error: 'JSON inválido' }, { status: 400 })
  }

  const { entity, id, action } = body
  if (!isEntity(entity) || typeof id !== 'string' || !id) {
    return NextResponse.json({ success: false, error: 'entity e id requeridos' }, { status: 400 })
  }
  const isDisabled = typeof action === 'string' && DISABLED_ACTIONS.includes(action)
  if (!isDisabled && (typeof action !== 'string' || !(VALID_ACTIONS as readonly string[]).includes(action))) {
    return NextResponse.json({ success: false, error: `action inválida (${VALID_ACTIONS.join(', ')})` }, { status: 400 })
  }

  const db = createServiceClient()
  try {
    if (!(await entityBelongsToOrg(db, entity, id, auth.orgId))) return notFound(entity)

    // #169: sin borrado físico. Id ajeno → 404 (arriba); id propio → 409.
    if (isDisabled) {
      return NextResponse.json(
        {
          success: false,
          error: `El borrado físico está deshabilitado. Archiva el ${ENTITY_LABEL[entity]} en su lugar (action: 'archive').`,
        },
        { status: 409 }
      )
    }

    switch (action as Action) {
      case 'archive':
        await archiveEntity(db, entity, id, auth.orgId)
        break
      case 'restore':
        await restoreEntity(db, entity, id, auth.orgId)
        break
    }
  } catch (e) {
    if (e instanceof LifecycleNotFoundError) return notFound(entity)
    const msg = e instanceof Error ? e.message : 'Error desconocido'
    return NextResponse.json({ success: false, error: msg }, { status: 500 })
  }

  return NextResponse.json({ success: true })
}
