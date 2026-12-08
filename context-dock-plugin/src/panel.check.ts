import { defineCheck } from 'orca/testing'

export default defineCheck({
  defaultVault: {
    results: {
      'project.list': {
        projects: [
          {
            id: 'repo:phd',
            name: '博士开题 - PhD Proposal',
            kind: 'folder',
            hostId: 'local',
            path: '/Users/chenyonglin/ResearchWork/260911 PhD开题'
          }
        ],
        truncated: false
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws:phd',
            kind: 'folder',
            name: '科研 · PhD 开题',
            projectId: 'repo:phd',
            path: '/Users/chenyonglin/ResearchWork/260911 PhD开题',
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      }
    }
  }
})
