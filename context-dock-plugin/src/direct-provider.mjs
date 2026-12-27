import fs from 'node:fs'
import {executable,cliEnvironment} from './direct-catalog-cli.mjs'
import {readAccessMode} from './direct-access.mjs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {nativeWorker,workerMcp} from './direct-worker-mcp.mjs'
import {isDirectSid} from './direct-store.mjs'
import {withRpc} from './direct-rpc.mjs'
import {runCodex} from './direct-codex.mjs'
import {cachedCodexCommands,discoverCodexCommands} from './direct-command-schema.mjs'
import {parseCommand} from './direct-command.mjs'
import {runAgy} from './direct-agy.mjs'

export function directCapabilities() {
  return {codex:!!executable('codex'),antigravity:!nativeWorker() && !!executable('agy')}
}

function environment({sid,cwd,agent,vaultDir}) {
  const env=cliEnvironment(cwd)
  if (nativeWorker()) {
    if (agent!=='codex') throw Error('隔离接手仅支持 Codex')
    return {env,mcp:null}
  }
  const nativeOnly=process.env.MINDFLOW_NATIVE_ONLY==='1'
  if (nativeOnly && !isDirectSid(sid)) throw Error('缺少有效直连会话')
  const identity={
    CONTEXT_DOCK_SESSION_ID:sid, CONTEXT_DOCK_WORKDIR:cwd,
    CONTEXT_DOCK_TAB_ID:'structured-agent-session-'+sid,
    // Engines may launch stdio servers with only the supplied environment.
    ...(nativeOnly ? {MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_STANDALONE:'1',
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_AGENT:agent}
      : {ORCA_AGENT_SESSION_ID:sid, ORCA_SHARED_TOOL_PROCESS_PROVIDER:agent})
  }
  for (const key of ['CONTEXT_DOCK_VAULT','CONTEXT_DOCK_DISABLE_ORCA_DB']) {
    if (env[key] && !Object.hasOwn(identity,key)) identity[key]=env[key]
  }
  if (vaultDir) identity.CONTEXT_DOCK_VAULT=path.resolve(vaultDir)
  const server=['./mcp-server.mjs','../context-dock-plugin/src/mcp-server.mjs']
    .map(name=>fileURLToPath(new URL(name,import.meta.url))).find(file=>fs.existsSync(file))
  if (!server) throw Error('未找到 ContextDock MCP 服务，请检查本机安装')
  return {env:{...env,...identity},mcp:{command:process.execPath,args:[server],env:identity}}
}

export async function runProvider(options) {
  try {
    return await execute({...options,command:parseCommand(options.command)})
  } catch (error) {
    if (error?.code==='DIRECT_MODEL_MISMATCH' && options.command) {
      await options.onEvent({kind:'message',role:'assistant',text:'引擎未确认指定的模型或思考强度，已停止执行。'})
      throw error
    }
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
  if (codex && (options.command || options.onCommands)) {
    config.commandNames=options.command?await discoverCodexCommands(file,env):cachedCodexCommands(file)
    signal?.throwIfAborted()
  }
  const bridge=mcp && await workerMcp(mcp,env,cwd)
  if (bridge) config.mcp=bridge.mcp
  try {
    signal?.throwIfAborted()
    // Only the executing device can grant access. Never inherit a job's mode.
    config.accessMode=options.accessLimit==='default'?'default':readAccessMode()
    if (options.onSteer) config.onSteer=turn=>options.onSteer({...turn,
      available:()=>turn.available() && (!turn.full || readAccessMode()==='full')})
    const args=codex?['app-server','--stdio']:['acp','--stdio']
    if (!codex && config.accessMode==='full') args.push('--dangerously-skip-permissions')
    await withRpc({file,args,cwd,env,signal},rpc=>(codex?runCodex:runAgy)(rpc,config))
  } finally { bridge?.close(); await events }
}
