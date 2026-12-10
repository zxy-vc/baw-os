import { generateKeyPairSync, sign } from 'node:crypto'
import { NextRequest } from 'next/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '@/app/api/agents/discord-interactions/route'
import { makeFakeSupabase, type Row } from '../helpers/fake-supabase'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const publicKeyHex = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url').toString('hex')
const orgId = '00000000-0000-0000-0000-00000000000a'
const otherOrgId = '00000000-0000-0000-0000-00000000000b'
const approvalId = '00000000-0000-0000-0000-0000000000aa'
const discordUserId = '123456789012345678'
const otherUserId = '987654321098765432'

let tables: Record<string, Row[]>
let db: ReturnType<typeof makeFakeSupabase>
const fetchSpy = vi.fn(() => { throw new Error('Unexpected network request') })
vi.mock('@/lib/supabase', () => ({ createServiceClient: () => db }))

function clickApproval(customId: string, sender: Record<string, unknown>) {
  const body = JSON.stringify({
    id: 'test-interaction',
    type: 3,
    data: { custom_id: customId, component_type: 2 },
    ...sender,
  })
  const timestamp = Math.floor(Date.now() / 1000).toString()
  return POST(new NextRequest('http://localhost/api/agents/discord-interactions', {
    method: 'POST',
    headers: {
      'x-signature-timestamp': timestamp,
      'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), privateKey).toString('hex'),
    },
    body,
  }))
}

const guildSender = { guild_id: 'test-guild', member: { user: { id: discordUserId } } }
const directSender = { user: { id: discordUserId } }
const grant = `baw:alicia-ops:approval:grant:${approvalId}`
const legacyGrant = `baw:approval:grant:${approvalId}`
const deny = `baw:alicia-ops:approval:deny:${approvalId}`
const legacyDeny = `baw:approval:deny:${approvalId}`

beforeEach(() => {
  vi.stubEnv('DISCORD_PUBLIC_KEY', publicKeyHex)
  vi.stubEnv('DISCORD_DEFAULT_ORG_ID', otherOrgId)
  vi.stubGlobal('fetch', fetchSpy)
  fetchSpy.mockClear()
  tables = {
    agent_approvals: [{
      id: approvalId,
      org_id: orgId,
      agent_id: 'alicia-ops',
      action_type: 'incident.create',
      payload: { title: 'Incidencia de prueba' },
      status: 'pending',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      resolved_by_discord_user: null,
    }],
    discord_approvers: [],
    agent_interactions: [],
    incidents: [],
  }
  db = makeFakeSupabase(tables)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('Discord approvals', () => {
  it.each([grant, legacyGrant])('ejecuta %s en la org de la solicitud y guarda el ID de Discord', async (customId) => {
    tables.discord_approvers.push({ org_id: orgId, discord_user_id: discordUserId })

    const response = await clickApproval(customId, guildSender)
    expect(await response.json()).toMatchObject({ type: 7 })
    expect(tables.incidents).toHaveLength(1)
    expect(tables.incidents[0]).toMatchObject({ org_id: orgId, title: 'Incidencia de prueba' })
    expect(tables.agent_approvals[0]).toMatchObject({
      status: 'granted', resolved_by_discord_user: discordUserId,
    })
    expect(tables.agent_interactions).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it.each([deny, legacyDeny])('permite %s en un mensaje directo y guarda el ID de Discord', async (customId) => {
    tables.discord_approvers.push({ org_id: orgId, discord_user_id: discordUserId })

    const response = await clickApproval(customId, directSender)
    expect(await response.json()).toMatchObject({ type: 7 })
    expect(tables.agent_approvals[0]).toMatchObject({
      status: 'denied', resolved_by_discord_user: discordUserId,
    })
    expect(tables.incidents).toEqual([])
  })

  it('conserva la auditoría y retira los botones si falla el guardado después de ejecutar', async () => {
    tables.discord_approvers.push({ org_id: orgId, discord_user_id: discordUserId })
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const from = db.from
    vi.spyOn(db, 'from').mockImplementation((table) => {
      const query = from(table)
      if (table === 'agent_approvals') {
        const update = query.update
        query.update = (patch) => {
          if (patch.status !== undefined) return update(patch)
          query.then = (resolve, reject) => Promise.resolve({
            data: null, error: { message: 'No se pudo guardar' },
          }).then(resolve, reject)
          return query
        }
      }
      return query
    })

    const response = await clickApproval(grant, guildSender)

    expect(await response.json()).toEqual({
      type: 7,
      data: {
        content: '⚠️ La acción se ejecutó, pero no se guardó la resolución. Verifica el resultado en BaW OS.',
        components: [],
      },
    })
    expect(tables.agent_approvals[0].status).toBe('granted')
    expect(tables.incidents).toHaveLength(1)
    expect(tables.agent_runs[0].input).toMatchObject({
      approval_id: approvalId, resolved_by_discord_user: discordUserId,
    })
    expect(tables.agent_actions[0]).toMatchObject({ status: 'ok', entity_id: tables.incidents[0].id })
  })

  it.each([
    ['usuario no autorizado', [{ org_id: orgId, discord_user_id: otherUserId }], grant, guildSender],
    ['aprobador de otra org', [{ org_id: otherOrgId, discord_user_id: discordUserId }], grant, guildSender],
    ['lista vacía', [], grant, guildSender],
    ['denegación legacy sin permiso', [], legacyDeny, guildSender],
    ['click sin usuario', [{ org_id: orgId, discord_user_id: discordUserId }], grant, {}],
  ])('rechaza %s sin resolver, ejecutar ni encolar', async (_case, approvers, customId, sender) => {
    tables.discord_approvers = approvers
    const initialApproval = { ...tables.agent_approvals[0] }

    const response = await clickApproval(customId, sender)

    expect(await response.json()).toEqual({
      type: 4, data: { content: 'No estás autorizado para aprobar', flags: 64 },
    })
    expect(tables.agent_approvals).toEqual([initialApproval])
    expect(tables.incidents).toEqual([])
    expect(tables.agent_interactions).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
