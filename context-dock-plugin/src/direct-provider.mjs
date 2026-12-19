import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {withRpc} from './direct-rpc.mjs'
import {runCodex} from './direct-codex.mjs'
import {parseCommand} from './direct-command.mjs'
import {runAgy} from './direct-agy.mjs'

function searchPath() {
  const dirs=(process.env.PATH || '').split(path.delimiter)
  if (process.platform==='darwin') {
    for (const bin of ['.local/bin','.npm-global/bin']) dirs.push(path.join(process.env.HOME || os.homedir(),bin))
  }
  return [...new Set(dirs.filter(dir=>path.isAbsolute(dir)))]
}

function executable(name) {
  for (const dir of searchPath()) {
    const file=path.join(dir,name)
    try {
      fs.accessSync(file,fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch {}
  }
}

export function directCapabilities() {
  return {codex:!!executable('codex'),antigravity:!!executable('agy')}
}

function environment({sid,cwd,agent}) {
  // A Worker can itself be running inside an unrelated provider session.
  const env={...process.env,PWD:cwd,PATH:[...searchPath(),path.dirname(process.execPath)].join(path.delimiter)}
  for (const key of Object.keys(env)) {
    if (/^(ORCA_|CODEX_(THREAD|TURN|SESSION|INTERNAL|MANAGED|SANDBOX|SHELL|APP_SERVER|ORIGINATOR)|ANTIGRAVITY_(SOURCE|CONVERSATION|SESSION)|CONTEXT_DOCK_(NODE|WORKSPACE|TAB|SESSION))/.test(key)) delete env[key]
  }
  const identity={
    CONTEXT_DOCK_SESSION_ID:sid, CONTEXT_DOCK_WORKDIR:cwd,
    CONTEXT_DOCK_TAB_ID:'structured-agent-session-'+sid,
    ORCA_AGENT_SESSION_ID:sid, ORCA_SHARED_TOOL_PROCESS_PROVIDER:agent
  }
  for (const key of ['CONTEXT_DOCK_VAULT','CONTEXT_DOCK_DISABLE_ORCA_DB']) {
    if (env[key]) identity[key]=env[key]
  }
  const server=['./mcp-server.mjs','../context-dock-plugin/src/mcp-server.mjs']
    .map(name=>fileURLToPath(new URL(name,import.meta.url))).find(file=>fs.existsSync(file))
  if (!server) throw Error('未找到 ContextDock MCP 服务，请检查本机安装')
  return {env:{...env,...identity},mcp:{command:process.execPath,args:[server],env:identity}}
}

export async function runProvider(options) {
  try {
    return await execute({...options,command:parseCommand(options.command)})
  } catch (error) {
    if (options.signal?.aborted || options.command==null || options.command==='') throw error
    const unsupported=error?.code==='DIRECT_COMMAND_UNSUPPORTED'
    const login=/请先在本机登录引擎$/.test(error?.message)
    const text=unsupported?'当前引擎不支持该原生指令或参数，未发送给模型。':
      login?'请先在本机登录引擎。':'原生指令未能完成，请检查引擎状态后再操作。'
    await options.onEvent({kind:'message',role:'assistant',text})
    throw Object.assign(Error(text),{code:unsupported?'DIRECT_COMMAND_UNSUPPORTED':login?'DIRECT_LOGIN_REQUIRED':'DIRECT_COMMAND_FAILED'})
  }
}

async function execute(options) {
  const {agent,signal,cwd,sid,onSession,onQuestion,onEvent,providerId}=options
  signal?.throwIfAborted()
  const codex=agent==='codex'
  if (!codex && agent!=='antigravity') throw Error('不支持的直连引擎')
  const file=executable(codex?'codex':'agy')
  if (!file) throw Error('PATH 未找到 '+(codex?'codex':'agy'))
  if (!sid || !path.isAbsolute(cwd)) throw Error('缺少本机会话或绝对工作目录')
  const {env,mcp}=environment(options)
  const args=codex?['app-server','--stdio']:['acp','--stdio']
  let events=Promise.resolve(),questions=Promise.resolve()
  const config={
    images:[],...options,mcp,
    model:options.model==='default'?'':options.model,
    async save(id) {
      if (typeof id!=='string' || !id.trim() || (providerId && providerId!==id)) throw Error('引擎返回的会话不匹配')
      await onSession(id)
    },
    emit(event) {
      events=events.then(()=>onEvent(event))
      events.catch(()=>{})
    },
    ask(title,choices) {
      // The runtime has one pending question slot per session.
      questions=questions.then(async()=>{
        if (signal?.aborted || !onQuestion) return
        try {
          const answer=await onQuestion({title,options:[...choices]})
          if (!signal?.aborted && choices.includes(answer)) return answer
        } catch { /* Unavailable approval UI means no grant. */ }
      })
      return questions
    }
  }
  try {
    await withRpc({file,args,cwd,env,signal},rpc=>(codex?runCodex:runAgy)(rpc,config))
  } finally { await events }
}
