import { v1ResourceWrite } from '@/lib/agents/v1/resource-write'
import { assignTask, completeTask, updateTask } from '@/lib/agents/v1/task-writes'

export const PATCH = v1ResourceWrite({
  scopes: ['tasks:write'],
  method: 'PATCH',
  endpoint: '/v1/tasks/[id]',
  actions: {
    'task.update': updateTask,
    'task.assign': assignTask,
    'task.complete': completeTask,
  },
})
