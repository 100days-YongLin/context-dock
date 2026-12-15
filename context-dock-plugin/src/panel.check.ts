import { defineCheck } from 'orca/testing'

export default defineCheck({
  defaultVault: {
    results: {
      'project.list': {
        projects: [
          {
            id: 'repo:demo',
            name: '示例项目',
            kind: 'folder',
            hostId: 'local',
            path: '/example/workspace'
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws:demo',
            kind: 'folder',
            name: '示例工作区',
            projectId: 'repo:demo',
            path: '/example/workspace',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  }
})
