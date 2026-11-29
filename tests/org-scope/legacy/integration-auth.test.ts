// BAW-2 (#72) · El resolver de org de los endpoints legacy.
//
// Integración: API key + org explícita validada. Sesión: membresía activa.
// Nunca estado global del proceso.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import {
  ORG_A,
  ORG_B,
  ORG_MISSING,
  SLUG_A,
  SLUG_B,
  LEGACY_KEY,
  KEY_ORGS,
  seedTables,
  buildRequest,
  trackedDb,
  type Tables,
  type Tracked,
} from './fixtures'

const h = vi.hoisted(() => ({
  user: null as null | { id: string },
  cookies: {} as Record<string, string>,
  db: null as unknown,
}))

vi.mock('next/headers', () => ({
  cookies: () => ({
    get: (name: string) => (name in h.cookies ? { name, value: h.cookies[name] } : undefined),
    getAll: () => Object.entries(h.cookies).map(([name, value]) => ({ name, value })),
    set: () => {},
  }),
}))
vi.mock('@/lib/supabase-server', () => ({
  createSupabaseServer: () => ({
    auth: { getUser: async () => ({ data: { user: h.user }, error: null }) },
  }),
}))
vi.mock('@/lib/api-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-auth')>()),
  createServiceClient: () => h.db,
}))
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => h.db }))

import { attachInOrg, prepareEmbeds } from '@/lib/org-scoped-embed'
import {
  resolveExplicitOrgId,
  requireIntegrationCaller,
  requireSessionOrIntegrationCaller,
  resolveOrgForRead,
  pickAllowedFields,
} from '@/lib/integration-auth'

let tables: Tables
let tracked: Tracked

function loginAs(id: string | null, activeOrg?: string) {
  h.user = id ? { id } : null
  h.cookies = activeOrg ? { baw_active_org_id: activeOrg } : {}
}

beforeEach(() => {
  vi.clearAllMocks()
  process.env.BAWOS_API_KEY = LEGACY_KEY
  process.env.BAWOS_API_KEY_ORG_IDS = KEY_ORGS
  loginAs(null)
  tables = seedTables()
  tracked = trackedDb(tables)
  h.db = tracked.db
})

const get = (init: Parameters<typeof buildRequest>[2]) => buildRequest('GET', '/api/x', init)
const post = (init: Parameters<typeof buildRequest>[2]) => buildRequest('POST', '/api/x', init)

describe('resolveExplicitOrgId', () => {
  it.each([
    ['header x-baw-org-id', { headers: { 'x-baw-org-id': ORG_A } }],
    ['header x-baw-org-id en mayúsculas', { headers: { 'x-baw-org-id': ORG_A.toUpperCase() } }],
    ['header x-baw-org-slug', { headers: { 'x-baw-org-slug': SLUG_A } }],
    ['query ?org_id=', { query: `org_id=${ORG_A}` }],
    ['query ?org=', { query: `org=${SLUG_A}` }],
  ])('%s → org A', async (_name, init) => {
    expect(await resolveExplicitOrgId(get(init))).toEqual({ ok: true, orgId: ORG_A })
  })

  it('body org_id y body org_slug → org A', async () => {
    expect(await resolveExplicitOrgId(get({}), { org_id: ORG_A })).toEqual({ ok: true, orgId: ORG_A })
    expect(await resolveExplicitOrgId(get({}), { org_slug: SLUG_A })).toEqual({ ok: true, orgId: ORG_A })
  })

  it('varios selectores que coinciden → org A', async () => {
    const res = await resolveExplicitOrgId(
      get({ headers: { 'x-baw-org-id': ORG_A, 'x-baw-org-slug': SLUG_A }, query: `org=${SLUG_A}` }),
      { org_id: ORG_A },
    )
    expect(res).toEqual({ ok: true, orgId: ORG_A })
  })

  it('sin ningún selector → 400', async () => {
    expect(await resolveExplicitOrgId(get({}), { name: 'x' })).toMatchObject({ ok: false, status: 400 })
  })

  it.each([
    ['header A + query slug B', { headers: { 'x-baw-org-id': ORG_A }, query: `org=${SLUG_B}` }, undefined],
    ['header A + body B', { headers: { 'x-baw-org-id': ORG_A } }, { org_id: ORG_B }],
    ['header slug A + query id B', { headers: { 'x-baw-org-slug': SLUG_A }, query: `org_id=${ORG_B}` }, undefined],
    ['body id A + body slug B', {}, { org_id: ORG_A, org_slug: SLUG_B }],
  ])('conflicto (%s) → 400, no gana ninguno', async (_name, init, body) => {
    const res = await resolveExplicitOrgId(get(init), body)
    expect(res).toMatchObject({ ok: false, status: 400 })
    expect((res as { message: string }).message).toMatch(/organizaciones distintas/)
  })

  it.each([
    ['id mal formado', { headers: { 'x-baw-org-id': 'baw' } }, undefined],
    ['id legacy "baw" en query', { query: 'org_id=baw' }, undefined],
    ['body org_id no string', {}, { org_id: 42 }],
    ['body org_id null', {}, { org_id: null }],
    ['body org_slug vacío', {}, { org_slug: '  ' }],
    ['header válido + body org_id null', { headers: { 'x-baw-org-id': ORG_A } }, { org_id: null }],
    ['header válido + body org_slug null', { headers: { 'x-baw-org-id': ORG_A } }, { org_slug: null }],
    ['header válido + query org_id mal formado', { headers: { 'x-baw-org-id': ORG_A }, query: 'org_id=x' }, undefined],
  ])('selector con sintaxis inválida (%s) → 400, aunque otro sea válido', async (_name, init, body) => {
    expect(await resolveExplicitOrgId(get(init), body as Record<string, unknown>)).toMatchObject({
      ok: false,
      status: 400,
    })
  })

  it.each([
    ['UUID inexistente', { headers: { 'x-baw-org-id': ORG_MISSING } }],
    ['slug inexistente', { headers: { 'x-baw-org-slug': 'nope' } }],
    ['UUID inexistente + slug válido', { headers: { 'x-baw-org-id': ORG_MISSING }, query: `org=${SLUG_A}` }],
    ['id válido + slug inexistente', { headers: { 'x-baw-org-id': ORG_A, 'x-baw-org-slug': 'nope' } }],
  ])('selector bien formado que no resuelve (%s) → 403: no se ignora ni revela si existe', async (_name, init) => {
    expect(await resolveExplicitOrgId(get(init))).toMatchObject({ ok: false, status: 403 })
  })

  it.each([
    ['?org_id repetido', `org_id=${ORG_A}&org_id=${ORG_B}`],
    ['?org repetido', `org=${SLUG_A}&org=${SLUG_B}`],
    ['?org_id + ?org de orgs distintas', `org_id=${ORG_A}&org=${SLUG_B}`],
  ])('query con selectores contradictorios (%s) → 400: no gana el primero', async (_name, query) => {
    const res = await resolveExplicitOrgId(get({ query }))
    expect(res).toMatchObject({ ok: false, status: 400 })
    expect((res as { message: string }).message).toMatch(/organizaciones distintas/)
  })

  it('selector repetido que coincide → org A', async () => {
    expect(
      await resolveExplicitOrgId(get({ query: `org_id=${ORG_A}&org_id=${ORG_A.toUpperCase()}&org=${SLUG_A}` })),
    ).toEqual({ ok: true, orgId: ORG_A })
  })

  it('una org fuera de la lista nunca se consulta: existente e inexistente responden igual', async () => {
    process.env.BAWOS_API_KEY_ORG_IDS = ORG_A
    const results = []
    const inits: Parameters<typeof buildRequest>[2][] = [
      { headers: { 'x-baw-org-id': ORG_B } },
      { headers: { 'x-baw-org-id': ORG_MISSING } },
      { headers: { 'x-baw-org-slug': SLUG_B } },
      { headers: { 'x-baw-org-slug': 'nope' } },
    ]
    for (const init of inits) {
      tracked.queries.length = 0
      results.push(await resolveExplicitOrgId(get(init)))
      for (const q of tracked.queries) {
        expect(q.table).toBe('organizations')
        expect(q.eq.some(([k]) => k === 'id')).toBe(false)
        expect(q.in).toEqual([['id', [ORG_A]]])
      }
    }
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1)
    expect(results[0]).toMatchObject({ ok: false, status: 403 })
  })

  it('con la lista vacía responde 403 sin consultar la base', async () => {
    delete process.env.BAWOS_API_KEY_ORG_IDS
    tracked.queries.length = 0
    expect(
      await resolveExplicitOrgId(get({ headers: { 'x-baw-org-id': ORG_A, 'x-baw-org-slug': SLUG_A } })),
    ).toMatchObject({ ok: false, status: 403 })
    expect(await resolveExplicitOrgId(get({ headers: { 'x-baw-org-slug': SLUG_A } }))).toMatchObject({
      ok: false,
      status: 403,
    })
    expect(tracked.queries).toEqual([])
  })

  it('el slug se compara literal: un espacio final es OTRO slug, no se recorta', async () => {
    const ORG_C = '00000000-0000-4000-8000-00000000000c'
    tables.organizations.push({ id: ORG_C, slug: `${SLUG_A} `, name: 'Org C', created_at: '2026-03-01' })
    process.env.BAWOS_API_KEY_ORG_IDS = `${ORG_A},${ORG_C}`
    expect(await resolveExplicitOrgId(get({}), { org_slug: `${SLUG_A} ` })).toEqual({ ok: true, orgId: ORG_C })
    expect(await resolveExplicitOrgId(get({}), { org_slug: SLUG_A })).toEqual({ ok: true, orgId: ORG_A })
    expect(await resolveExplicitOrgId(get({ query: `org=${SLUG_A}%20` }))).toEqual({ ok: true, orgId: ORG_C })
    // Los dos a la vez nombran orgs distintas → conflicto, no «el mismo slug».
    expect(await resolveExplicitOrgId(get({ query: `org=${SLUG_A}` }), { org_slug: `${SLUG_A} ` })).toMatchObject({
      ok: false,
      status: 400,
    })
    // Con solo C habilitada, el slug sin espacio NO la selecciona.
    process.env.BAWOS_API_KEY_ORG_IDS = ORG_C
    expect(await resolveExplicitOrgId(get({}), { org_slug: `${SLUG_A} ` })).toEqual({ ok: true, orgId: ORG_C })
    expect(await resolveExplicitOrgId(get({}), { org_slug: SLUG_A })).toMatchObject({ ok: false, status: 403 })
    const last = tracked.queries.at(-1)!
    expect(last.eq).toContainEqual(['slug', SLUG_A])
  })

  it('BAWOS_API_KEY_ORG_IDS: la llave solo actúa sobre las orgs de la lista', async () => {
    process.env.BAWOS_API_KEY_ORG_IDS = ` ${ORG_A.toUpperCase()} , `
    expect(await resolveExplicitOrgId(get({ headers: { 'x-baw-org-id': ORG_A } }))).toEqual({ ok: true, orgId: ORG_A })
    expect(await resolveExplicitOrgId(get({ headers: { 'x-baw-org-slug': SLUG_A } }))).toEqual({ ok: true, orgId: ORG_A })
    expect(await resolveExplicitOrgId(get({ headers: { 'x-baw-org-id': ORG_B } }))).toMatchObject({
      ok: false,
      status: 403,
    })
    expect(await resolveExplicitOrgId(get({ headers: { 'x-baw-org-slug': SLUG_B } }))).toMatchObject({
      ok: false,
      status: 403,
    })
  })

  it.each([
    ['sin definir', undefined],
    ['vacía', ''],
    ['solo comas y espacios', ' , ,'],
    ['comodín', '*'],
    ['valores que no son UUID', 'all,true,org-a'],
  ])('BAWOS_API_KEY_ORG_IDS %s → la llave no actúa sobre ninguna org (403)', async (_name, value) => {
    if (value === undefined) delete process.env.BAWOS_API_KEY_ORG_IDS
    else process.env.BAWOS_API_KEY_ORG_IDS = value
    for (const org of [ORG_A, ORG_B]) {
      expect(await resolveExplicitOrgId(get({ headers: { 'x-baw-org-id': org } }))).toMatchObject({
        ok: false,
        status: 403,
      })
    }
  })
})

describe('requireIntegrationCaller', () => {
  it('sin llave → 401 aunque traiga org', async () => {
    const res = await requireIntegrationCaller(get({ headers: { 'x-baw-org-id': ORG_A } }))
    expect(res.ok).toBe(false)
    expect((res as { response: Response }).response.status).toBe(401)
  })

  it('sin BAWOS_API_KEY configurada nadie pasa', async () => {
    delete process.env.BAWOS_API_KEY
    const res = await requireIntegrationCaller(get({ key: '', headers: { 'x-baw-org-id': ORG_A } }))
    expect((res as { response: Response }).response.status).toBe(401)
  })

  it('una sesión no sustituye a la llave', async () => {
    loginAs('u-owner-a')
    const res = await requireIntegrationCaller(get({ headers: { 'x-baw-org-id': ORG_A } }))
    expect((res as { response: Response }).response.status).toBe(401)
  })

  it('llave + org → ok; el body llega sin los selectores de org', async () => {
    const res = await requireIntegrationCaller(
      post({ key: LEGACY_KEY, body: { org_id: ORG_A, org_slug: SLUG_A, name: 'x' } }),
      { withBody: true },
    )
    expect(res).toEqual({ ok: true, via: 'integration', orgId: ORG_A, body: { name: 'x' } })
  })

  it.each([
    ['JSON inválido', '{nope'],
    ['arreglo', '[1,2]'],
    ['null', 'null'],
    ['texto', '"hola"'],
  ])('body %s → 400', async (_name, raw) => {
    const res = await requireIntegrationCaller(
      post({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A }, body: raw }),
      { withBody: true },
    )
    expect((res as { response: Response }).response.status).toBe(400)
  })

  it('escritura sin withBody: el body, si viene, también aporta selectores de org', async () => {
    const hdr = { 'x-baw-org-id': ORG_A }
    const conflict = await requireIntegrationCaller(post({ key: LEGACY_KEY, headers: hdr, body: { org_id: ORG_B } }))
    expect((conflict as { response: Response }).response.status).toBe(400)
    const nullSel = await requireIntegrationCaller(post({ key: LEGACY_KEY, headers: hdr, body: { org_id: null } }))
    expect((nullSel as { response: Response }).response.status).toBe(400)
    const bodyOnly = await requireIntegrationCaller(post({ key: LEGACY_KEY, body: { org_id: ORG_A, x: 1 } }))
    expect(bodyOnly).toEqual({ ok: true, via: 'integration', orgId: ORG_A, body: {} })
    const noBody = await requireIntegrationCaller(post({ key: LEGACY_KEY, headers: hdr }))
    expect(noBody).toMatchObject({ ok: true, orgId: ORG_A })
    const garbage = await requireIntegrationCaller(post({ key: LEGACY_KEY, headers: hdr, body: '{nope' }))
    expect((garbage as { response: Response }).response.status).toBe(400)
  })

  it('escritura sin withBody: un body que no se puede leer → 400 (no se trata como vacío)', async () => {
    const broken = new ReadableStream({
      start(controller) {
        controller.error(new Error('stream roto'))
      },
    })
    const request = new NextRequest('http://localhost/api/x', {
      method: 'POST',
      headers: { 'x-api-key': LEGACY_KEY, 'x-baw-org-id': ORG_A },
      body: broken,
      duplex: 'half',
    } as ConstructorParameters<typeof NextRequest>[1])
    const res = await requireIntegrationCaller(request)
    expect(res.ok).toBe(false)
    expect((res as { response: Response }).response.status).toBe(400)
  })

  it('dos requests seguidos en el mismo proceso: cada uno recibe SU org (no hay estado pegajoso)', async () => {
    const a1 = await requireIntegrationCaller(get({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A } }))
    const b = await requireIntegrationCaller(get({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_B } }))
    const a2 = await requireIntegrationCaller(get({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_A } }))
    const none = await requireIntegrationCaller(get({ key: LEGACY_KEY }))
    expect([a1, b, a2].map((r) => (r as { orgId: string }).orgId)).toEqual([ORG_A, ORG_B, ORG_A])
    expect((none as { response: Response }).response.status).toBe(400)
  })
})

describe('requireSessionOrIntegrationCaller', () => {
  it('sesión de miembro → su org activa; ignora selectores de org del request', async () => {
    loginAs('u-viewer-a')
    const res = await requireSessionOrIntegrationCaller(
      post({ headers: { 'x-baw-org-id': ORG_B }, query: `org=${SLUG_B}`, body: { org_id: ORG_B, name: 'x' } }),
      { withBody: true },
    )
    expect(res).toMatchObject({ ok: true, via: 'session', orgId: ORG_A, userId: 'u-viewer-a', body: { name: 'x' } })
  })

  it('la cookie de org activa decide entre las orgs del usuario', async () => {
    loginAs('u-multi', ORG_B)
    expect(await requireSessionOrIntegrationCaller(get({}))).toMatchObject({ ok: true, via: 'session', orgId: ORG_B })
    loginAs('u-multi')
    expect(await requireSessionOrIntegrationCaller(get({}))).toMatchObject({ ok: true, via: 'session', orgId: ORG_A })
  })

  it('una cookie hacia una org sin membresía no la selecciona', async () => {
    loginAs('u-owner-a', ORG_B)
    expect(await requireSessionOrIntegrationCaller(get({}))).toMatchObject({ ok: true, orgId: ORG_A })
  })

  it('membresía revocada → 401; sin sesión → 401', async () => {
    loginAs('u-revoked-a')
    const revoked = await requireSessionOrIntegrationCaller(get({}))
    expect((revoked as { response: Response }).response.status).toBe(401)
    loginAs(null)
    const anon = await requireSessionOrIntegrationCaller(get({}))
    expect((anon as { response: Response }).response.status).toBe(401)
  })

  it("session: 'admin' rechaza a un operador (403) y acepta a un owner", async () => {
    loginAs('u-operator-a')
    const op = await requireSessionOrIntegrationCaller(get({}), { session: 'admin' })
    expect((op as { response: Response }).response.status).toBe(403)
    loginAs('u-owner-a')
    expect(await requireSessionOrIntegrationCaller(get({}), { session: 'admin' })).toMatchObject({ ok: true, orgId: ORG_A })
  })

  it('con llave válida aplica el camino de integración: exige org explícita aunque haya sesión', async () => {
    loginAs('u-owner-a')
    const noOrg = await requireSessionOrIntegrationCaller(get({ key: LEGACY_KEY }))
    expect((noOrg as { response: Response }).response.status).toBe(400)
    const withOrg = await requireSessionOrIntegrationCaller(get({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_B } }))
    expect(withOrg).toMatchObject({ ok: true, via: 'integration', orgId: ORG_B })
  })

  it('llave incorrecta + sin sesión → 401', async () => {
    const res = await requireSessionOrIntegrationCaller(get({ key: 'nope', headers: { 'x-baw-org-id': ORG_A } }))
    expect((res as { response: Response }).response.status).toBe(401)
  })
})

describe('resolveOrgForRead', () => {
  it('sesión → org activa; llave → org explícita; nada → 401; llave sin org → 400', async () => {
    loginAs('u-viewer-a')
    expect(await resolveOrgForRead(get({}))).toEqual({ ok: true, orgId: ORG_A })
    loginAs(null)
    expect(await resolveOrgForRead(get({ key: LEGACY_KEY, headers: { 'x-baw-org-id': ORG_B } }))).toEqual({
      ok: true,
      orgId: ORG_B,
    })
    expect(((await resolveOrgForRead(get({}))) as { response: Response }).response.status).toBe(401)
    expect(((await resolveOrgForRead(get({ key: LEGACY_KEY }))) as { response: Response }).response.status).toBe(400)
    loginAs('u-revoked-a')
    expect(((await resolveOrgForRead(get({}))) as { response: Response }).response.status).toBe(401)
  })
})

describe('attachInOrg / prepareEmbeds: el hijo se empareja por UUID canónico', () => {
  // PostgreSQL compara uuid sin distinguir mayúsculas y devuelve el id en
  // minúsculas. Este doble responde igual: la misma fila para ambas grafías.
  const UNIT = '0b7f6c2e-1111-4222-8333-444455556666'
  const canonicalDb = () => {
    const calls: unknown[][] = []
    const chain: Record<string, unknown> = {}
    for (const m of ['select', 'eq']) chain[m] = () => chain
    chain.in = (_col: string, ids: string[]) => {
      calls.push(ids)
      return chain
    }
    chain.then = (res: (v: unknown) => unknown) =>
      Promise.resolve({ data: [{ id: UNIT, number: 'A-101', org_id: ORG_A }], error: null }).then(res)
    return { db: { from: () => chain } as unknown as Parameters<typeof attachInOrg>[0], calls }
  }
  const EMBED = [{ as: 'unit', fk: 'unit_id', table: 'units' }]

  it.each([
    ['minúsculas', UNIT],
    ['mayúsculas', UNIT.toUpperCase()],
    ['sin guiones (#196)', UNIT.replace(/-/g, '')],
    ['sin guiones y en mayúsculas', UNIT.replace(/-/g, '').toUpperCase()],
    ['entre llaves', `{${UNIT}}`],
  ])('FK en %s → el hijo llega', async (_name, fk) => {
    const { db } = canonicalDb()
    const [row] = await attachInOrg<Record<string, unknown>>(db, ORG_A, [{ id: 'r1', unit_id: fk }], EMBED)
    expect(row.unit).toMatchObject({ id: UNIT, number: 'A-101' })
    const withChildren = await prepareEmbeds(db, ORG_A, { unit_id: fk }, EMBED)
    expect(withChildren<Record<string, unknown>>({ id: 'r1', unit_id: UNIT }).unit).toMatchObject({ id: UNIT })
  })

  it('dos ids distintos nunca se emparejan entre sí por la normalización', async () => {
    const { db } = canonicalDb()
    for (const other of ['0b7f6c2e-1111-4222-8333-444455556667', '0b7f6c2e11114222833344445555666', 'unit-a', '']) {
      const [row] = await attachInOrg<Record<string, unknown>>(db, ORG_A, [{ id: 'r1', unit_id: other }], EMBED)
      expect(row.unit).toBeNull()
    }
  })

  it('una FK que la base no devolvió sigue en null', async () => {
    const { db } = canonicalDb()
    const [row] = await attachInOrg<Record<string, unknown>>(
      db,
      ORG_A,
      [{ id: 'r1', unit_id: '0b7f6c2e-1111-4222-8333-000000000000' }],
      EMBED,
    )
    expect(row.unit).toBeNull()
  })
})

describe('pickAllowedFields', () => {
  it('deja pasar solo lo permitido', () => {
    expect(pickAllowedFields({ a: 1, b: null }, ['a', 'b', 'c'])).toEqual({ ok: true, values: { a: 1, b: null } })
  })

  it.each([['id'], ['org_id_x'], ['created_at'], ['archived_at'], ['__proto__x'], ['constructor']])(
    'un campo fuera de la lista (%s) → 400 que lo nombra',
    async (field) => {
      const res = pickAllowedFields({ a: 1, [field]: 'x' }, ['a'])
      expect(res.ok).toBe(false)
      const response = (res as { response: Response }).response
      expect(response.status).toBe(400)
      expect((await response.json()).error).toContain(field)
    },
  )
})

describe('el cache global de org ya no existe (#72)', () => {
  const SRC = path.resolve(__dirname, '../../../src')
  const files: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(name)) files.push(full)
    }
  }
  walk(SRC)
  // Código sin comentarios: los comentarios sí pueden nombrar los shims.
  const code = (file: string) =>
    readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1')
  const rel = (file: string) => path.relative(SRC, file)

  it('api-auth no exporta getOrgId / getOrgIdAsync / setActiveOrgId', async () => {
    const real = await vi.importActual<Record<string, unknown>>('@/lib/api-auth')
    const exported = Object.keys(real)
    for (const name of ['getOrgId', 'getOrgIdAsync', 'setActiveOrgId']) {
      expect(exported).not.toContain(name)
    }
    expect(exported).toContain('validateApiKey')
  })

  it('api-auth no guarda estado mutable a nivel de módulo ni lee BAW_FALLBACK_ORG_ID', () => {
    const src = code(path.join(SRC, 'lib/api-auth.ts'))
    expect(src).not.toMatch(/^let\s/m)
    expect(src).not.toMatch(/BAW_FALLBACK_ORG_ID|cachedOrgId/)
  })

  it('ningún archivo de src/ llama a getOrgId() ni a getOrgIdAsync()', () => {
    const hits = files.filter((f) => /\bgetOrgId(Async)?\s*\(/.test(code(f))).map(rel)
    expect(hits).toEqual([])
  })

  it('setActiveOrgId solo existe como setter del hook de navegador (useActiveContext)', () => {
    const hits = files.filter((f) => /\bsetActiveOrgId\b/.test(code(f))).map(rel).sort()
    expect(hits).toEqual(['components/WorkspaceSwitcher.tsx', 'lib/useActiveContext.ts'])
  })

  it('ninguna ruta valida la API key por su cuenta: todas pasan por integration-auth', () => {
    const hits = files.filter((f) => /\bvalidateApiKey\s*\(/.test(code(f))).map(rel).sort()
    expect(hits).toEqual(['lib/api-auth.ts', 'lib/integration-auth.ts'])
  })
})
