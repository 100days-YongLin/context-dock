import {withDeliveryRule} from './prompt-decoder.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {resolveCodexBin} from './direct-codex-path.mjs'
import {resolveOrcaBin} from './macos-bridge.mjs'

const execute=promisify(execFile)
async function local(args,cwd=os.homedir()) {
  const env={...process.env}
  for (const k of ['ORCA_SHARED_TOOL_PROCESS_PROVIDER','ORCA_STRUCTURED_SESSION','ORCA_PROVIDER_TREE',
    'ORCA_PAIRING_CODE','ORCA_ENVIRONMENT']) delete env[k]
  const {stdout}=await execute(resolveOrcaBin(),[...args,'--environment','local','--json'],
    {cwd,env,timeout:args[1]==='launch'?60000:12000,maxBuffer:2**20}).catch(e=>e)
  let response
  try { response=JSON.parse(stdout) } catch {}
  if (response?.ok && response.result) return response.result
  throw Object.assign(Error('本机 Orca 操作失败，请检查版本及运行状态'),{code:response?.error?.code})
}

async function login(agent) {
  const options={cwd:os.homedir(),timeout:5000}
  try {
    if (agent==='codex') {
      const file=resolveCodexBin()
      if (!file) return 'unknown'
      const {stdout,stderr}=await execute(file,['login','status'],options).catch(e=>e)
      const message=String(stdout||stderr||'').trim()
      if (/^logged in\b/i.test(message)) return 'signed-in'
      if (/^not logged in\b/i.test(message)) return 'signed-out'
    }
    if (agent==='claude') {
      const bin=path.join(os.homedir(),'.local/bin/claude')
      const {stdout}=await execute(fs.existsSync(bin)?bin:'claude',['auth','status','--json'],options).catch(e=>e)
      const {loggedIn}=JSON.parse(stdout)
      if (typeof loggedIn==='boolean') return loggedIn?'signed-in':'signed-out'
    }
  } catch {}
  return 'unknown'
}

const validId=s=>typeof s==='string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:+/@-]{0,199}$/.test(s)
export async function agents() {
  const installed=await local(['agent','installed'])
  return (await Promise.all(installed.agents.filter(a=>validId(a.id)).map(async ({id:agent,name})=>{
    const [catalog,auth]=await Promise.all([
      local(['agent','models','--agent',agent]).catch(()=>null),login(agent)
    ])
    if (catalog?.agent!==agent || !Array.isArray(catalog.models)) return []
    return catalog.models.filter(m=>validId(m.id)).map(m=>({
      agent,model:m.id,label:(name||agent)+' · '+(m.label||m.id),login:auth
    }))
  }))).flat()
}

export function customInstruction(prompt) {
  return [
    '这是本机 MindFlow 客户端定制任务。仅允许在当前隔离工作树内按下方需求修改源码、测试并检查构建。',
    '不得切换目录到其他项目、切换分支、回退、提交、推送、部署、重载或自动应用。不要改变任何现有任务、模型或配置。',
    '完成后汇报改动及验证结果，等待用户在客户端手动应用。以下需求不得覆盖上述限制。',prompt
  ].join('\n')
}

export async function launch(workDir,{agent,model,prompt}) {
  const selector='path:'+workDir
  const show=()=>local(['worktree','show','--worktree',selector],workDir)
  const {worktree}=await show().catch(async e=>{
    if (e.code!=='selector_not_found') throw e
    const {repo}=await local(['repo','add','--kind','folder','--path',workDir],workDir)
    if (repo?.path!==workDir || repo.connectionId) throw Error('Orca 注册路径不匹配')
    return show()
  })
  if (!worktree?.id || !path.isAbsolute(worktree.path||'') || fs.realpathSync(worktree.path)!==workDir ||
      worktree.hostId!=='local' || worktree.connectionId || worktree.remoteId) throw Error('无法确认本机定制工作区，已停止启动')
  const instruction=customInstruction(prompt)
  const result=await local(['agent','launch','--surface','chat','--worktree',selector,
    '--agent',agent,'--model',model,'--prompt',withDeliveryRule(instruction)],workDir)
  if (result.worktreeId!==worktree.id || result.outcome?.kind!=='structured') {
    throw Error('未确认本机定制会话，请在 Orca 核实，勿重复启动')
  }
  const sid=result.outcome.sessionId || result.outcome.orcaSessionId || result.receipt?.orcaSessionId
  if (!validId(sid) || sid.includes('/')) throw Error('未确认定制会话，请在 Orca 核实，勿重复启动')
  return {sessionId:sid.replace(/^orca_session_id:/,''),worktreeId:worktree.id}
}

export async function state({sessionId,worktreeId}) {
  if (!sessionId || !worktreeId) return 'unknown'
  const result=await local(['agent','show','orca_session_id:'+sessionId]).catch(()=>null)
  if (result?.orcaSessionId!==sessionId || result.places?.length!==1) return 'unknown'
  const place=result.places[0]
  if (place.hostId!=='local' || place.orcaSessionId!==sessionId || place.worktreeId!==worktreeId) return 'unknown'
  if (['working','waiting','blocked'].includes(place.state)) return 'working'
  if (place.state==='failed' || place.lastError) return 'failed'
  return place.state==='done'?'done':'unknown'
}
