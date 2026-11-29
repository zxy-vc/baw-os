// Arnés compartido de los tests de contrato v1 (BAW-9).
//
// Qué es real y qué es simulado (aplica a todos los archivos de este directorio):
//  - Real: las rutas de src/app/api/v1/*, authenticateAgentRequest (prefijo +
//    SHA-256 + scopes + expiración), v1Read/v1Write, idempotencia, clasificador
//    (con sus agent_policies), dispatcher de aprobaciones, org-refs, lifecycle y
//    la paginación.
//  - Simulado: Supabase (tests/v1-contract/fake-db.ts, en memoria) y, donde
//    aplica, sendPaymentReceipt (WhatsApp) y el registry de runners. Nada sale a
//    la red: ni producción, ni Stripe, ni FacturAPI, ni WhatsApp.
//  - Los tests NO dependen de `x-baw-trigger`: ningún request lo manda, así que
//    el origen del disparo es siempre 'auto' (el default).
import { vi } from 'vitest'
import { NextRequest, NextResponse } from 'next/server'
import { makeFakeDb, type FakeDb, type FakeDbOptions, type Row, type Tables } from './fake-db'

export type { Row, Tables, FakeDb }

// SHA-256 hex, idéntico a hashApiKey de src/lib/agents/auth.ts. Se recalcula aquí
// (en vez de importarlo) porque el factory de vi.mock('@/lib/supabase') importa
// este archivo: importar auth → @/lib/supabase crearía un ciclo que cuelga vitest.
async function hashApiKey(plain: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(plain))
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('')
}

export const ORG_A = '00000000-0000-4000-8000-00000000000a'
export const ORG_B = '00000000-0000-4000-8000-00000000000b'
export const AGENT = 'alicia-ops'
export const OTHER_AGENT = 'hugo-cos'

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

/** Ids sembrados. Convención: *A pertenece a la org A, *B a la org B. */
export const ids = {
  unitA1: u(101), unitA2: u(102), unitA3: u(103), unitB1: u(201), unitB2: u(202),
  occA1: u(111), occA2: u(112), occA3: u(113), occB1: u(211),
  contractA1: u(121), contractA2: u(122), contractA3: u(123), contractB1: u(221),
  paymentA1: u(131), paymentA2: u(132), paymentA3: u(133), paymentB1: u(231),
  incidentA1: u(141), incidentA2: u(142), incidentA3: u(143), incidentB1: u(241),
  taskA1: u(151), taskA2: u(152), taskA3: u(153), taskB1: u(251),
  resA1: u(161), resA2: u(162), resA3: u(163), resB1: u(261),
  runA1: u(171), runA2: u(172), runA3: u(173), runB1: u(271),
  apprA1: u(181), apprA2: u(182), apprA3: u(183), apprB1: u(281),
  intA1: u(191), intA2: u(192), intA3: u(193), intB1: u(291),
}

// ── mock de @/lib/supabase ──────────────────────────────────────────────────
// Cada archivo de test declara:
//   vi.mock('@/lib/supabase', async () => (await import('./harness')).supabaseMock)
export const state: { db: FakeDb | null } = { db: null }
export const supabaseMock = {
  createServiceClient: () => {
    if (!state.db) throw new Error('v1-contract: newWorld() no se llamó antes de usar Supabase')
    return state.db
  },
}

// Doble de sendPaymentReceipt (WhatsApp). Cada archivo que lo necesita declara:
//   vi.mock('@/lib/payment-receipt', async () => ({ sendPaymentReceipt: (await import('./harness')).receiptSpy }))
export const receiptSpy = vi.fn()

// Doble del registry de runners (solo agents/:id/run). Cada test registra el suyo.
export const runners: Record<string, { run: (ctx: any) => Promise<any> }> = {} // eslint-disable-line @typescript-eslint/no-explicit-any

// ── mundo sembrado ──────────────────────────────────────────────────────────

function ts(n: number): string {
  // n más alto = más reciente. Distintos entre sí para que la paginación sea estable.
  return new Date(Date.parse('2026-05-01T00:00:00.000Z') + n * 3600_000).toISOString()
}

export function seedTables(): Tables {
  return {
    agents: [
      { id: AGENT, display_name: 'Alicia', full_name: 'Agente Alicia-Ops', family: 'third_party', domain: 'ops', description: 'Operadora 809P', capability_level: 'L2', feedback_level: 'F1', status: 'beta', is_shared_zxy: true },
      { id: OTHER_AGENT, display_name: 'Hugo', full_name: 'Agente Hugo-COS', family: 'third_party', domain: 'ops', description: 'Supervisor', capability_level: 'L1', feedback_level: 'F0', status: 'beta', is_shared_zxy: true },
      { id: 'cobranza', display_name: 'Cobranza', full_name: 'Agente Cobranza', family: 'native', domain: 'finance', description: 'Runner', capability_level: 'L1', feedback_level: 'F0', status: 'active', is_shared_zxy: false },
    ],
    agent_credentials: [],
    agent_policies: [],
    agent_runs: [
      { id: ids.runA1, org_id: ORG_A, agent_id: AGENT, status: 'succeeded', triggered_by: 'cron', input: {}, output: {}, started_at: ts(1), finished_at: ts(1), duration_ms: 10, metrics: {}, error: null },
      { id: ids.runA2, org_id: ORG_A, agent_id: AGENT, status: 'failed', triggered_by: 'agent', input: {}, output: {}, started_at: ts(2), finished_at: ts(2), duration_ms: 20, metrics: {}, error: 'boom' },
      { id: ids.runA3, org_id: ORG_A, agent_id: OTHER_AGENT, status: 'succeeded', triggered_by: 'manual', input: {}, output: {}, started_at: ts(3), finished_at: ts(3), duration_ms: 30, metrics: {}, error: null },
      { id: ids.runB1, org_id: ORG_B, agent_id: AGENT, status: 'succeeded', triggered_by: 'cron', input: { secreto: 'org-b' }, output: {}, started_at: ts(4), finished_at: ts(4), duration_ms: 40, metrics: {}, error: null },
    ],
    agent_actions: [],
    agent_approvals: [
      { id: ids.apprA1, org_id: ORG_A, agent_id: AGENT, credential_id: null, action_type: 'incident.create', resource_type: 'incident', resource_id: null, payload: { title: 'Fuga', priority: 'medium' }, reason: null, status: 'pending', requested_at: ts(1), expires_at: '2099-01-01T00:00:00.000Z', resolved_at: null, resolved_by: null, resolution_note: null, result: null },
      { id: ids.apprA2, org_id: ORG_A, agent_id: AGENT, credential_id: null, action_type: 'task.create', resource_type: 'task', resource_id: null, payload: { title: 'Llamar' }, reason: null, status: 'granted', requested_at: ts(2), expires_at: '2099-01-01T00:00:00.000Z', resolved_at: ts(2), resolved_by: null, resolution_note: null, result: null },
      { id: ids.apprA3, org_id: ORG_A, agent_id: OTHER_AGENT, credential_id: null, action_type: 'unit.create', resource_type: 'unit', resource_id: null, payload: { number: '999' }, reason: null, status: 'pending', requested_at: ts(3), expires_at: '2099-01-01T00:00:00.000Z', resolved_at: null, resolved_by: null, resolution_note: null, result: null },
      { id: ids.apprB1, org_id: ORG_B, agent_id: AGENT, credential_id: null, action_type: 'incident.create', resource_type: 'incident', resource_id: null, payload: { title: 'SECRETO-B' }, reason: null, status: 'pending', requested_at: ts(4), expires_at: '2099-01-01T00:00:00.000Z', resolved_at: null, resolved_by: null, resolution_note: null, result: null },
    ],
    agent_interactions: [
      { id: ids.intA1, agent_id: AGENT, org_id: ORG_A, channel: 'app', channel_id: null, interaction_type: 'chat', interaction_id: 'ia1', discord_guild_id: null, discord_user_id: null, payload: { text: 'A1' }, status: 'deferred', error: null, created_at: ts(1), completed_at: null },
      { id: ids.intA2, agent_id: AGENT, org_id: ORG_A, channel: 'app', channel_id: null, interaction_type: 'chat', interaction_id: 'ia2', discord_guild_id: null, discord_user_id: null, payload: { text: 'A2' }, status: 'processing', error: null, created_at: ts(2), completed_at: null },
      { id: ids.intA3, agent_id: AGENT, org_id: ORG_A, channel: 'app', channel_id: null, interaction_type: 'chat', interaction_id: 'ia3', discord_guild_id: null, discord_user_id: null, payload: { text: 'A3' }, status: 'deferred', error: null, created_at: ts(3), completed_at: null },
      { id: ids.intB1, agent_id: AGENT, org_id: ORG_B, channel: 'app', channel_id: null, interaction_type: 'chat', interaction_id: 'ib1', discord_guild_id: null, discord_user_id: null, payload: { text: 'SECRETO-B' }, status: 'deferred', error: null, created_at: ts(4), completed_at: null },
    ],
    idempotency_keys: [],
    units: [
      { id: ids.unitA1, org_id: ORG_A, number: '101', floor: 1, type: 'LTR', status: 'occupied', area_m2: 40, bedrooms: 1, bathrooms: 1, amenities: null, notes: null, created_at: ts(1), updated_at: ts(1), archived_at: null },
      { id: ids.unitA2, org_id: ORG_A, number: '102', floor: 1, type: 'STR', status: 'available', area_m2: 35, bedrooms: 1, bathrooms: 1, amenities: null, notes: null, created_at: ts(2), updated_at: ts(2), archived_at: null },
      { id: ids.unitA3, org_id: ORG_A, number: '103', floor: 2, type: 'LTR', status: 'available', area_m2: 50, bedrooms: 2, bathrooms: 1, amenities: null, notes: null, created_at: ts(3), updated_at: ts(3), archived_at: null },
      { id: ids.unitB1, org_id: ORG_B, number: '201', floor: 1, type: 'LTR', status: 'occupied', area_m2: 60, bedrooms: 2, bathrooms: 2, amenities: null, notes: 'SECRETO-B', created_at: ts(4), updated_at: ts(4), archived_at: null },
      { id: ids.unitB2, org_id: ORG_B, number: '101', floor: 1, type: 'LTR', status: 'available', area_m2: 60, bedrooms: 2, bathrooms: 2, amenities: null, notes: null, created_at: ts(5), updated_at: ts(5), archived_at: null },
    ],
    occupants: [
      { id: ids.occA1, org_id: ORG_A, name: 'Ana', phone: '5551', email: 'ana@a.test', type: 'ltr', notes: null, rfc: null, requiere_factura: false, created_at: ts(1), archived_at: null },
      { id: ids.occA2, org_id: ORG_A, name: 'Beto', phone: '5552', email: 'beto@a.test', type: 'str', notes: null, rfc: null, requiere_factura: false, created_at: ts(2), archived_at: null },
      { id: ids.occA3, org_id: ORG_A, name: 'Carla', phone: '5553', email: 'carla@a.test', type: 'ltr', notes: null, rfc: null, requiere_factura: true, created_at: ts(3), archived_at: null },
      { id: ids.occB1, org_id: ORG_B, name: 'Inquilino-SECRETO-B', phone: '5559', email: 'b@b.test', type: 'ltr', notes: null, rfc: 'XAXX010101000', requiere_factura: false, created_at: ts(4), archived_at: null },
    ],
    contracts: [
      { id: ids.contractA1, org_id: ORG_A, unit_id: ids.unitA1, occupant_id: ids.occA1, start_date: '2026-01-01', end_date: '2026-12-31', monthly_amount: 9000, deposit_amount: 9000, deposit_paid: true, payment_day: 5, status: 'active', drive_folder_url: null, created_at: ts(1), updated_at: ts(1), archived_at: null },
      { id: ids.contractA2, org_id: ORG_A, unit_id: ids.unitA2, occupant_id: ids.occA2, start_date: '2025-01-01', end_date: '2025-12-31', monthly_amount: 8000, deposit_amount: null, deposit_paid: false, payment_day: 1, status: 'expired', drive_folder_url: null, created_at: ts(2), updated_at: ts(2), archived_at: null },
      { id: ids.contractA3, org_id: ORG_A, unit_id: ids.unitA3, occupant_id: ids.occA3, start_date: '2026-02-01', end_date: '2027-01-31', monthly_amount: 12000, deposit_amount: 12000, deposit_paid: true, payment_day: 10, status: 'active', drive_folder_url: null, created_at: ts(3), updated_at: ts(3), archived_at: null },
      { id: ids.contractB1, org_id: ORG_B, unit_id: ids.unitB1, occupant_id: ids.occB1, start_date: '2026-01-01', end_date: '2026-12-31', monthly_amount: 77777, deposit_amount: null, deposit_paid: false, payment_day: 5, status: 'active', drive_folder_url: null, created_at: ts(4), updated_at: ts(4), archived_at: null },
    ],
    payments: [
      { id: ids.paymentA1, org_id: ORG_A, contract_id: ids.contractA1, amount: 9000, amount_paid: 9000, late_fee_amount: 0, due_date: '2026-03-05', paid_date: '2026-03-04', status: 'paid', method: 'transfer', reference: 'r1', notes: null, created_at: ts(1) },
      { id: ids.paymentA2, org_id: ORG_A, contract_id: ids.contractA1, amount: 9000, amount_paid: 0, late_fee_amount: 0, due_date: '2026-04-05', paid_date: null, status: 'pending', method: null, reference: null, notes: null, created_at: ts(2) },
      { id: ids.paymentA3, org_id: ORG_A, contract_id: ids.contractA3, amount: 12000, amount_paid: 0, late_fee_amount: 0, due_date: '2026-05-10', paid_date: null, status: 'overdue', method: null, reference: null, notes: null, created_at: ts(3) },
      { id: ids.paymentB1, org_id: ORG_B, contract_id: ids.contractB1, amount: 77777, amount_paid: 77777, late_fee_amount: 0, due_date: '2026-03-05', paid_date: '2026-03-05', status: 'paid', method: 'cash', reference: 'SECRETO-B', notes: null, created_at: ts(4) },
    ],
    incidents: [
      { id: ids.incidentA1, org_id: ORG_A, unit_id: ids.unitA1, reported_by: null, title: 'Fuga', description: null, status: 'open', priority: 'urgent', assigned_to: null, assigned_phone: null, estimated_cost: null, actual_cost: null, created_at: ts(1), updated_at: ts(1) },
      { id: ids.incidentA2, org_id: ORG_A, unit_id: ids.unitA2, reported_by: null, title: 'Foco', description: null, status: 'resolved', priority: 'low', assigned_to: null, assigned_phone: null, estimated_cost: null, actual_cost: null, created_at: ts(2), updated_at: ts(2) },
      { id: ids.incidentA3, org_id: ORG_A, unit_id: ids.unitA1, reported_by: null, title: 'Cerradura', description: null, status: 'open', priority: 'medium', assigned_to: null, assigned_phone: null, estimated_cost: null, actual_cost: null, created_at: ts(3), updated_at: ts(3) },
      { id: ids.incidentB1, org_id: ORG_B, unit_id: ids.unitB1, reported_by: null, title: 'SECRETO-B', description: null, status: 'open', priority: 'urgent', assigned_to: null, assigned_phone: null, estimated_cost: null, actual_cost: null, created_at: ts(4), updated_at: ts(4) },
    ],
    tasks: [
      { id: ids.taskA1, org_id: ORG_A, title: 'Llamar a Ana', description: null, assigned_to: null, created_by: 'agent:alicia-ops', entity_type: null, entity_id: null, due_date: null, status: 'pending', priority: 'urgent', created_at: ts(1) },
      { id: ids.taskA2, org_id: ORG_A, title: 'Cobrar', description: null, assigned_to: 'fran', created_by: 'user', entity_type: 'contract', entity_id: ids.contractA1, due_date: null, status: 'done', priority: 'normal', created_at: ts(2) },
      { id: ids.taskA3, org_id: ORG_A, title: 'Pintar', description: null, assigned_to: 'fran', created_by: 'user', entity_type: null, entity_id: null, due_date: null, status: 'pending', priority: 'low', created_at: ts(3) },
      { id: ids.taskB1, org_id: ORG_B, title: 'SECRETO-B', description: null, assigned_to: null, created_by: 'user', entity_type: null, entity_id: null, due_date: null, status: 'pending', priority: 'normal', created_at: ts(4) },
    ],
    reservations: [
      { id: ids.resA1, organization_id: ORG_A, unit_id: ids.unitA2, guest_name: 'Huésped 1', check_in: '2026-06-01', check_out: '2026-06-03', guests_count: 2, price_per_night: 1000, total_price: 2000, status: 'confirmed', payment_status: 'paid', channel: 'direct', external_id: null, created_at: ts(1) },
      { id: ids.resA2, organization_id: ORG_A, unit_id: ids.unitA2, guest_name: 'Huésped 2', check_in: '2026-07-01', check_out: '2026-07-03', guests_count: 1, price_per_night: 1000, total_price: 2000, status: 'cancelled', payment_status: 'pending', channel: 'airbnb', external_id: 'x', created_at: ts(2) },
      { id: ids.resA3, organization_id: ORG_A, unit_id: ids.unitA3, guest_name: 'Huésped 3', check_in: '2026-08-01', check_out: '2026-08-03', guests_count: 1, price_per_night: 1000, total_price: 2000, status: 'confirmed', payment_status: 'pending', channel: 'direct', external_id: null, created_at: ts(3) },
      { id: ids.resB1, organization_id: ORG_B, unit_id: ids.unitB1, guest_name: 'Huésped-SECRETO-B', check_in: '2026-06-01', check_out: '2026-06-03', guests_count: 2, price_per_night: 1000, total_price: 2000, status: 'confirmed', payment_status: 'paid', channel: 'direct', external_id: null, created_at: ts(4) },
    ],
    buildings: [],
  }
}

export const DEFAULT_DB_OPTIONS: FakeDbOptions = {
  // units tiene UNIQUE (org_id, number): v1 devuelve 409 'duplicate' con 23505.
  // idempotency_keys: UNIQUE (org_id, agent_id, idempotency_key) — el upsert de persistIdempotency
  // depende de ese índice. NOTA units: el esquema real (migración 20260429041233) es
  // UNIQUE (building_id, number) con building_id NOT NULL; este valor por defecto es
  // deliberadamente permisivo para que el resto del contrato de units sea ejercitable, y el
  // bug se prueba aparte con notNull/unique reales (ver units.test.ts).
  unique: { units: [['org_id', 'number']], idempotency_keys: [['org_id', 'agent_id', 'idempotency_key']] },
  // PKs UUID: un id malformado en un filtro revienta con 22P02 en Postgres.
  uuidCols: Object.fromEntries(
    ['units', 'occupants', 'contracts', 'payments', 'incidents', 'tasks', 'reservations', 'agent_runs', 'agent_approvals', 'agent_interactions'].map((t) => [t, ['id']])
  ),
  // Valores válidos según las migraciones: incidents (enums incident_status / incident_priority,
  // 20260328010000) y tasks (CHECK, 20260403050000).
  enums: {
    incidents: {
      status: ['open', 'in_progress', 'waiting_parts', 'resolved', 'cancelled'],
      priority: ['low', 'medium', 'high', 'urgent'],
    },
    tasks: { status: ['pending', 'in_progress', 'done'], priority: ['urgent', 'normal', 'low'] },
  },
  defaults: {
    agent_approvals: () => ({
      status: 'pending',
      resolved_at: null,
      resolved_by: null,
      resolution_note: null,
      result: null,
      requested_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
    }),
    agent_runs: () => ({ started_at: new Date().toISOString() }),
  },
}

export interface Policy {
  autonomy_level?: number
  per_action?: Record<string, string>
  active?: boolean
}

export interface World {
  db: FakeDb
  /** Crea una credencial y devuelve la API key en claro. */
  key: (o?: {
    org?: string
    agent?: string
    scopes?: string[]
    status?: string
    expires_at?: string | null
  }) => Promise<string>
  /** Fija (reemplaza) la agent_policy de (org, agent). */
  policy: (org: string, agent: string, p: Policy) => void
}

let keySeq = 0

export async function newWorld(overrides: Partial<Tables> = {}, opts: FakeDbOptions = {}): Promise<World> {
  const tables = { ...seedTables(), ...overrides } as Tables
  receiptSpy.mockReset()
  for (const k of Object.keys(runners)) delete runners[k]
  const db = makeFakeDb(tables, { ...DEFAULT_DB_OPTIONS, ...opts })
  state.db = db
  return {
    db,
    key: async (o = {}) => {
      keySeq++
      const plain = `sk_live_${keySeq.toString(36).padStart(4, '0')}${'f'.repeat(40)}`
      db.tables.agent_credentials.push({
        id: `cred-${keySeq}`,
        org_id: o.org ?? ORG_A,
        agent_id: o.agent ?? AGENT,
        api_key_prefix: plain.slice(0, 12),
        api_key_hash: await hashApiKey(plain),
        scopes: o.scopes ?? [],
        status: o.status ?? 'active',
        expires_at: o.expires_at ?? null,
        rate_limit_tier: 'standard',
      })
      return plain
    },
    policy: (org, agent, p) => {
      db.tables.agent_policies = db.tables.agent_policies.filter((r) => !(r.org_id === org && r.agent_id === agent))
      db.tables.agent_policies.push({
        org_id: org,
        agent_id: agent,
        autonomy_level: p.autonomy_level ?? 2,
        per_action: p.per_action ?? {},
        active: p.active ?? true,
      })
    },
  }
}

// ── llamadas HTTP a las rutas ───────────────────────────────────────────────

export type RouteFn = (req: NextRequest) => Promise<NextResponse>

export interface CallOpts {
  /** Ruta bajo /api/v1, p. ej. '/units' o '/approvals/<id>/grant'. */
  path: string
  method?: string
  /** API key; sin ella no se manda credencial. */
  key?: string
  /** Cómo mandarla (default: Authorization: Bearer). */
  keyHeader?: 'bearer' | 'x-api-key'
  body?: unknown
  rawBody?: string
  query?: Record<string, string | number>
  headers?: Record<string, string>
  idempotencyKey?: string
}

export interface CallResult {
  status: number
  json: any // eslint-disable-line @typescript-eslint/no-explicit-any
}

export async function call(route: RouteFn, o: CallOpts): Promise<CallResult> {
  const url = new URL(`https://baw-os.test/api/v1${o.path}`)
  for (const [k, v] of Object.entries(o.query ?? {})) url.searchParams.set(k, String(v))
  const headers: Record<string, string> = { ...(o.headers ?? {}) }
  if (o.key) {
    if (o.keyHeader === 'x-api-key') headers['x-api-key'] = o.key
    else headers.authorization = `Bearer ${o.key}`
  }
  if (o.idempotencyKey) headers['idempotency-key'] = o.idempotencyKey
  const method = o.method ?? 'GET'
  let body: string | undefined
  if (o.rawBody !== undefined) body = o.rawBody
  else if (o.body !== undefined) body = JSON.stringify(o.body)
  if (body !== undefined) headers['content-type'] = 'application/json'
  const res = await route(new NextRequest(url, { method, headers, body }))
  return { status: res.status, json: await res.json() }
}

// ── aserciones compartidas ──────────────────────────────────────────────────

/** Tablas que una llamada rechazada o diferida NO debe tocar. */
export const AUDIT_TABLES = ['agent_runs', 'agent_actions', 'agent_approvals', 'idempotency_keys']

/** Foto del estado (sin credenciales) para afirmar "no cambió nada". */
export function snapshot(db: FakeDb): string {
  const { agent_credentials: _creds, ...rest } = db.tables // eslint-disable-line @typescript-eslint/no-unused-vars
  return JSON.stringify(rest)
}


/**
 * Barrera: las primeras n llamadas esperan hasta que llegan las n; las siguientes pasan.
 * Si una corrección serializa las requests (la 2ª no puede llegar mientras la 1ª espera),
 * `fallbackMs` (contado desde la primera llegada, holgado para CI cargado) libera la barrera para no colgar el test: el escenario sigue siendo
 * determinista para el bug (ambas llegan de inmediato) y la espera solo ocurre con una corrección.
 */
export function barrier(n: number, fallbackMs = 1500): () => Promise<void> {
  let arrived = 0
  let release!: () => void
  let timer: ReturnType<typeof setTimeout> | undefined
  const gate = new Promise<void>((r) => (release = r))
  return () => {
    arrived++
    // el plazo corre desde la PRIMERA llegada a la consulta (no desde que se crea la barrera)
    if (arrived === 1) timer = setTimeout(() => release(), fallbackMs)
    if (arrived >= n) {
      if (timer) clearTimeout(timer)
      release()
    }
    return gate
  }
}

/**
 * Credencial que resuelve aprobaciones (grant/deny) vía /v1/approvals/:id/{grant,deny}.
 * Punto ÚNICO de acoplamiento con el scope `approvals:resolve` en credenciales de agente:
 * el PR #187 (#175) lo prohíbe y mueve la resolución al camino humano; al integrarse,
 * basta adaptar este helper y `resolve()` de abajo, no cada test.
 */
export function resolverKey(w: World, org: string = ORG_A): Promise<string> {
  return w.key({ org, scopes: ['approvals:resolve'] })
}
