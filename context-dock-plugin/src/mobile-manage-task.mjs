export const manageTask='mindflow.manageTask'
const engines=['codex','antigravity']
const fields=['pageId','nodeId','expectedSessionId','op','title','requestId']
const clean=(s,max=256)=>typeof s==='string' && !!s && s===s.trim() && s.length<=max && !/[\p{C}\p{Zl}\p{Zp}]/u.test(s)
const deny=()=>{throw Object.assign(Error('请核对任务名称、原会话和可用引擎'),{statusCode:403,mobileSafe:true})}

export function checkManageTask(body) {
  const input=body?.input
  const keys=input?.op!=='rename' && Object.hasOwn(input || {},'agent')?[...fields,'agent']:fields
  if (body?.name!==manageTask || Object.keys(body).length!==2 || !input || Array.isArray(input) ||
      Object.keys(input).length!==keys.length || !keys.every(k=>Object.hasOwn(input,k)) ||
      !['child','sibling','rename'].includes(input.op) || !clean(input.pageId) || !clean(input.nodeId) ||
      input.expectedSessionId!=='' && !clean(input.expectedSessionId) || !clean(input.requestId,128) ||
      !clean(input.title,128) || input.agent!==undefined && !engines.includes(input.agent)) deny()
}

export function taskControls(node,scope,visibleIds) {
  if (scope.execution!==true) return {}
  const taskAgents=engines.filter(k=>Array.isArray(node.taskAgents) && node.taskAgents.includes(k))
  return {canCreateChild:node.canCreateChild===true && !!taskAgents.length,
    canCreateSibling:node.canCreateSibling===true && !!taskAgents.length &&
      (!node.parentId || node.parentId!==node.id && (!visibleIds || visibleIds.has(node.parentId))) &&
      (node.extraParentIds==null || Array.isArray(node.extraParentIds) && !node.extraParentIds.length),
    canRenameTask:node.canRenameTask===true,taskAgents}
}

export function taskMutation(node,input,device,scope) {
  const flags=taskControls(node,scope)
  const permission={child:'canCreateChild',sibling:'canCreateSibling',rename:'canRenameTask'}[input.op]
  const account=device?.taskScope ?? device?.id
  if (!flags[permission] || !clean(account,64)) deny()
  if (input.op!=='rename' && !flags.taskAgents.includes(input.agent ?? 'codex')) {
    const engine=flags.taskAgents.includes('codex')?'Codex':'Antigravity'
    throw Object.assign(Error('当前设备仅支持 '+engine+'，请重新选择'),{statusCode:409,mobileSafe:true})
  }
  return {...input,requestId:'mobile:'+account+':'+input.requestId}
}
