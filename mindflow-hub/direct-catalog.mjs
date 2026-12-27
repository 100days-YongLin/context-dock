import {discoverCodexCommands} from './direct-command-schema.mjs'
import {nativeWorker} from './direct-worker-mcp.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {mkdtemp,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {codexVersion,launchDenied,probeCodexOnce} from './direct-catalog-guard.mjs'
import {withRpc} from './direct-rpc.mjs'
import {cliEnvironment,executable} from './direct-catalog-cli.mjs'

// Test fixtures may replace process.env after import. Child processes inherit
// NODE_TEST_CONTEXT too. Only catalog tests with isolated binaries opt in.
const testContext=Boolean(process.env.NODE_TEST_CONTEXT)
const run=promisify(execFile)
const agents=['codex','antigravity']
const timeout=12000
const effortPattern=/^[a-z][a-z0-9_-]{0,31}$/
const variants=/^(.+)-(none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/
export const validModelId=id=>typeof id==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,159}$/.test(id) && !id.includes('::')
const label=(name,id)=>typeof name==='string' && name.trim() && !/[\x00-\x1f\x7f]/.test(name)?name.trim().slice(0,120):id

export function modelMismatch() {
  return Object.assign(Error('引擎未确认指定的模型或思考强度，已停止执行'),{code:'DIRECT_MODEL_MISMATCH'})
}

export async function codexModels(rpc) {
  const rows=new Map(),seen=new Set()
  let cursor
  do {
    const page=await rpc.call('model/list',{limit:100,includeHidden:false,...(cursor?{cursor}:{})},timeout)
    for (const item of page.data) {
      // Only the exact value sent to Codex identifies a model. An alias or
      // display label can be shared by rows with different selectable values.
      const id=item?.model ?? item?.id
      if (item?.hidden || !validModelId(id)) continue
      if (!rows.has(id)) rows.set(id,{id,label:label(item.displayName,id),efforts:new Set(),defaults:new Set()})
      const row=rows.get(id)
      if (Array.isArray(item.supportedReasoningEfforts)) for (const entry of item.supportedReasoningEfforts) {
        const effort=entry?.reasoningEffort
        if (typeof effort==='string' && effortPattern.test(effort)) row.efforts.add(effort)
      }
      if (typeof item.defaultReasoningEffort==='string' && effortPattern.test(item.defaultReasoningEffort))
        row.defaults.add(item.defaultReasoningEffort)
      if (item.isDefault===true) row.isDefault=true
    }
    cursor=page.nextCursor
    if (cursor && (typeof cursor!=='string' || seen.has(cursor) || seen.size>=50)) throw Error('模型目录分页异常')
    seen.add(cursor)
  } while (cursor)
  // A declared default can be supported on a later page. Never add it as an effort.
  return [...rows.values()].map(({efforts,defaults,...row})=>{
    const preferred=[...defaults].find(value=>efforts.has(value))
    if (preferred) row.defaultEffort=preferred
    return {...row,efforts:[...efforts]}
  })
}

// agy models prints one TSV row per model + thought level. Only merge a
// suffix when the display label independently confirms the same level.
export function agyModelRows(text) {
  return groupAgyModels(text.split(/\r?\n/).map(line=>line.split('\t')))
}

function groupAgyModels(entries) {
  const rows=new Map()
  for (const [raw,name] of entries) {
    if (!validModelId(raw) || typeof name!=='string' || !name.trim()) continue
    const match=variants.exec(raw)
    const level=match && name.trim().toLowerCase().endsWith(' ('+match[2]+')')?match[2]:''
    const id=level?match[1]:raw
    if (!validModelId(id)) continue
    if (!rows.has(id)) rows.set(id,{id,label:label(level?name.trim().slice(0,-level.length-3):name,id),efforts:[]})
    const {efforts}=rows.get(id)
    if (level && !efforts.includes(level)) efforts.push(level)
  }
  return [...rows.values()]
}

// account/read may wait for a remote workspace lookup. The CLI's local
// status check never grants access: the engine authenticates every request.
async function codexLogin(file,cwd,env) {
  const signedOut=/not logged in|not signed in|please (?:sign|log) in|authentication required|未登录/i
  try {
    const {stdout,stderr}=await run(file,['login','status'],{cwd,env,timeout:6000,killSignal:'SIGKILL',maxBuffer:65536})
    return signedOut.test(stdout+'\n'+stderr)?'signed-out':'ready'
  } catch (e) {
    if (launchDenied(e)) return 'blocked'
    return signedOut.test([e.stdout,e.stderr].join('\n'))?'signed-out':'unknown'
  }
}

const signedOut=/please sign in|authentication required|not logged in|请先在本机登录引擎/i
async function probe(agent,file,version) {
  if (!file) return {status:'missing',models:[]}
  let cwd
  const env=cliEnvironment(os.tmpdir())
  try {
    cwd=await mkdtemp(path.join(os.tmpdir(),'mindflow-catalog-'))
    env.PWD=cwd
    let models=[],status='unknown'
    if (agent==='codex') {
      // Never start two copies while macOS is deciding whether to allow launch.
      status=await codexLogin(file,cwd,env)
      if (status==='blocked') return {blocked:true}
      if (codexVersion(file)!==version) return {status:'error',models:[]}
      let denied=false
      try {
        await withRpc({file,args:['app-server','--stdio'],cwd,env,signal:AbortSignal.timeout(timeout),
          onLaunchFailure:failure=>{denied=launchDenied(failure)}},async rpc=>{
          await rpc.call('initialize',{clientInfo:{name:'mindflow',version:'1.0.0'}})
          rpc.notify('initialized',{})
          models=await codexModels(rpc)
        })
      } catch (e) {
        if (denied || launchDenied(e)) return {blocked:true}
        if (status!=='signed-out') throw e
      }
    } else {
      const {stdout,stderr}=await run(file,['models'],{cwd,env,timeout,killSignal:'SIGKILL',maxBuffer:512*1024})
      if (signedOut.test(stdout+'\n'+stderr)) return {status:'signed-out',models:[]}
      models=agyModelRows(stdout)
      status='ready'
    }
    const commands=agent==='codex'?await discoverCodexCommands(file,env):undefined
    return {models,commands,status:!models.length && status==='ready'?'error':status}
  } catch (e) {
    const login=signedOut.test([e.message,e.stderr,e.stdout].join(' '))
    return {status:login?'signed-out':'error',models:[]}
  } finally {
    if (cwd) await rm(cwd,{recursive:true,force:true}).catch(()=>{})
  }
}

let state
function current() {
  const files=[executable('codex'),nativeWorker()?undefined:executable('agy')]
  const disabled=(testContext || !!process.env.NODE_TEST_CONTEXT) && process.env.MINDFLOW_TEST_DIRECT_CATALOG!=='1'
  const version=codexVersion(files[0])
  const key=JSON.stringify([disabled,version,codexVersion(files[1]),process.env.HOME,process.env.CODEX_HOME,...files])
  if (state?.key!==key) state={key,files,version,disabled,directCommandCatalog:{},directModels:{codex:[],antigravity:[]},
    directStatus:Object.fromEntries(agents.map((agent,i)=>[agent,files[i]?'unknown':'missing'])),expires:{},pending:{}}
  return state
}
const snapshot=({directModels,directStatus,directCommandCatalog})=>structuredClone({directModels,directStatus,directCommandCatalog})
// Learn from the live ACP handshake without creating empty sessions on each
// heartbeat. Bind the observation to the CLI installation that started it.
export function observeAgyCatalog() {
  const cache=current()
  if (cache.disabled || !cache.files[1]) return
  return session=>{
    if (cache!==current()) return
    const options=Array.isArray(session.configOptions)?session.configOptions:[]
    const model=options.find(o=>o?.category==='model' || o?.id==='model')
    const choices=Array.isArray(model?.options)?model.options.flatMap(o=>Array.isArray(o?.options)?o.options:[o]):[]
    const available=Array.isArray(session.models?.availableModels)?session.models.availableModels:[]
    const rows=groupAgyModels(available.map(m=>[m?.modelId,m?.name]))
    const byId=new Map(rows.map(row=>[row.id,row]))
    const selected=new Map()
    // Without separate model options only the raw modelId is selectable.
    const items=choices.length?choices:available.map(m=>({value:m?.modelId,name:m?.name}))
    for (const o of items) {
      if (!validModelId(o?.value)) continue
      const id=o.value
      selected.set(id,{id,label:label(o.name,id),efforts:byId.get(id)?.efforts || []})
    }
    if (!selected.size) return
    cache.directModels.antigravity=[...selected.values()]
    cache.directStatus.antigravity='ready'
    cache.agySuccess=Date.now()
    cache.expires.antigravity=Date.now()+60000
  }
}

function refresh(cache,force=false) {
  if (cache.disabled) return
  return Promise.all(agents.map((agent,i)=>{
    if (cache.pending[agent]) return cache.pending[agent]
    if (!force && cache.expires[agent]>Date.now()) return
    const file=cache.files[i]
    const runProbe=()=>probe(agent,file,cache.version)
    const before=cache.directModels[agent]
    const result=agent==='codex' && file?probeCodexOnce(file,cache.version,runProbe):runProbe()
    return cache.pending[agent]=Promise.resolve(result).then(({status,models,commands})=>{
      // A newer ACP handshake wins over a slow CLI listing. Never reuse a
      // previous login's models after sign-out, removal or replacement.
      if (agent==='antigravity') {
        if (before!==cache.directModels[agent] && status!=='signed-out') return
        if (status==='ready') cache.agySuccess=Date.now()
        else if (status==='error' && before.length && Date.now()-cache.agySuccess<300000) {
          models=before
          status='unknown'
        }
      }
      if (agent==='codex') cache.directCommandCatalog=commands?{codex:commands}:{}
      cache.directModels[agent]=models
      cache.directStatus[agent]=status
      cache.expires[agent]=Date.now()+(status==='ready' || status==='missing'?
        (agent==='antigravity'?60000:300000):30000)
    }).finally(()=>{delete cache.pending[agent]})
  }))
}
export function directCatalog() {
  const cache=current()
  if (agents.some(agent=>!(cache.expires[agent]>Date.now()))) void refresh(cache)
  return snapshot(cache)
}
export async function refreshDirectCatalog() {
  const cache=current()
  await refresh(cache,true)
  return cache===current()?snapshot(cache):directCatalog()
}
