import { v1ResourceWrite } from '@/lib/agents/v1/resource-write'
import { assignIncident, resolveIncident, updateIncidentStatus } from '@/lib/agents/v1/incident-writes'

export const PATCH = v1ResourceWrite({
  scopes: ['incidents:write'],
  method: 'PATCH',
  endpoint: '/v1/incidents/[id]',
  actions: {
    'incident.update_status': updateIncidentStatus,
    'incident.assign': assignIncident,
    'incident.resolve': resolveIncident,
  },
})
