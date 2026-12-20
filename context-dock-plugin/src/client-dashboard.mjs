import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {meta,root,git} from './client-git.mjs'
import {clientEngine} from './client-engine.mjs'
import * as direct from './client-direct.mjs'
import {nativeOnly,legacyReadOnly} from './standalone.mjs'
import * as orca from './client-orca.mjs'

export const clientAction='mindflow.client'
const scope=['pageId','nodeId']
const job=[...scope,'id']
const fields={
  status:[],bind:[...scope,'x','y'],unbind:scope,start:[...scope,'agent','model','prompt','runtime','effort'],
  answer:[...job,'questionId','index'],stop:job,
  diff:job,verify:job,apply:job,undo:[],checkUpdate:[],update:['version']
}
const key=value=>typeof value==='string' && /^[\w:-]{1,200}$/.test(value)
const invalid=()=>{throw Error('客户端操作参数无效')}

function storage(namespace) {
  const file=path.join(meta,'bindings-'+createHash('sha256').update(namespace).digest('hex')+'.json')
  const info=fs.lstatSync(file,{throwIfNoEntry:false})
  if (info && (!info.isFile() || fs.realpathSync(file)!==file)) throw Error('绑定文件异常')
  const rows=info?JSON.parse(fs.readFileSync(file,'utf8')):[]
  function save() {
    if (!fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})?.isDirectory()) throw Error('需要独立安装仓库')
    fs.mkdirSync(meta,{recursive:true,mode:0o700})
    if (fs.realpathSync(meta)!==meta) throw Error('绑定目录异常')
    const tmp=file+'.'+randomUUID()
    fs.writeFileSync(tmp,JSON.stringify(rows),{flag:'wx',mode:0o600})
    fs.renameSync(tmp,file)
  }
  return {rows,save}
}

async function publicRow(binding) {
  const {pageId,nodeId,x,y,id,sessionId,worktreeId,state}=binding
  const row={pageId,nodeId,x,y}
  if (!id) return row
  if (binding.runtime==='direct') return {...row,id,sessionId,runtime:'direct',...direct.status(binding)}
  if (nativeOnly) return {...row,id,sessionId,state:'unknown'}
  const live=await orca.state({sessionId,worktreeId})
  return {...row,id,sessionId,state:live==='unknown' && state==='failed'?'failed':live}
}

async function run(namespace,input) {
  const {op,pageId,nodeId,id,x,y,agent,model,prompt,version}=input
  if (typeof op!=='string' || !Object.hasOwn(fields,op) ||
      Object.keys(input).some(k=>k!=='op' && !fields[op].includes(k))) invalid()
  const {rows,save}=storage(namespace)
  if (op==='status') {
    const [status,agents,bindings]=await Promise.all([clientEngine('status'),nativeOnly?[]:orca.agents().catch(()=>[]),
      Promise.all(rows.map(publicRow))])
    return {...status,...direct.directDevice(),agents,bindings}
  }
  if (op==='update') {
    if (typeof version!=='string' || !/^[a-f0-9]{40}$/.test(version)) invalid()
    return clientEngine(op,{version})
  }
  if (op==='undo' || op==='checkUpdate') return clientEngine(op)
  const byId=fields[op]===job && id!==undefined
  if ((pageId!==undefined || nodeId!==undefined || !byId) && (!key(pageId) || !key(nodeId))) invalid()
  if (byId && !key(id)) invalid()
  const row=rows.find(b=>(!byId || b.id===id) && (pageId===undefined || b.pageId===pageId && b.nodeId===nodeId))
  if (op==='bind') {
    if (![x,y].every(Number.isFinite)) invalid()
    if (row) Object.assign(row,{x,y})
    else rows.push({pageId,nodeId,x,y})
    save()
    return publicRow(row || rows.at(-1))
  }
  if (!row) throw Error('客户端绑定已变化，请刷新')
  const current=await publicRow(row)
  if (op==='answer' || op==='stop') {
    if (row.runtime!=='direct' || row.id!==id || !id) invalid()
    return direct.control(row,input)
  }
  if (current.state==='working' && op!=='diff') throw Error('定制尚未完成，请稍后再试')
  if (op==='unbind') {
    rows.splice(rows.indexOf(row),1)
    save()
    return {ok:true}
  }
  if (op==='start') {
    if (typeof prompt!=='string' || !prompt.trim() || prompt.includes('\0') || prompt.length>32000) invalid()
    const runtime=input.runtime ?? (nativeOnly?'direct':'orca')
    if (nativeOnly && runtime!=='direct') throw Error(legacyReadOnly)
    if (runtime==='direct') direct.validate(input)
    else {
      if (runtime!=='orca' || input.effort!==undefined) invalid()
      const choice=(await orca.agents()).find(a=>a.agent===agent && a.model===model)
      if (!choice || choice.login==='signed-out') throw Error('所选本机模型不可用，请核实登录状态')
    }
    const prepared=await clientEngine('prepare')
    const dir=prepared.workDir
    if (!path.isAbsolute(dir) || fs.realpathSync(dir)!==dir || path.basename(dir)!==prepared.id ||
        await git(dir,['rev-parse','--show-toplevel'])!==dir ||
        await git(dir,['rev-parse','--path-format=absolute','--git-common-dir'])!==path.join(root,'.git') ||
        await git(dir,['branch','--show-current'])!=='custom/'+prepared.id) throw Error('定制工作区校验失败')
    Object.assign(row,{runtime,id:prepared.id,sessionId:'',worktreeId:'',state:'unknown'})
    if (runtime==='direct') {
      Object.assign(row,{sessionId:direct.sessionId(),state:'working'})
      save()
      direct.launch(prepared,input,row.sessionId)
    } else {
      save()
      try {
        Object.assign(row,await orca.launch(dir,{agent,model,prompt}),{state:'working'})
      } catch (error) {
        row.state='failed'
        save()
        throw error
      }
      save()
    }
    return {id:row.id,sessionId:row.sessionId,state:row.state}
  }
  if (!row.id || !row.sessionId) throw Error('缺少定制任务')
  if (op==='apply' && current.state!=='done') throw Error('无法确认定制已完成，请刷新并核实状态')
  return clientEngine(op,{id:row.id})
}

let busy=false
export async function clientDashboard(req,input,namespace) {
  const {remoteAddress,localPort}=req.socket
  const {host,origin,'sec-fetch-site':site}=req.headers
  if (remoteAddress!=='127.0.0.1' || !['127.0.0.1:'+localPort,'localhost:'+localPort].includes(host) ||
      origin!=='http://'+host || site && site!=='same-origin' ||
      Object.keys(req.headers).some(k=>k==='forwarded' || k.startsWith('x-forwarded-'))) {
    throw Object.assign(Error('仅限本机 Dashboard 操作客户端'),{statusCode:403})
  }
  const exclusive=input?.op!=='status'
  if (exclusive && busy) throw Error('已有本机客户端操作进行中')
  if (exclusive) busy=true
  try {return await run(namespace(),input)}
  catch (e) {
    if (e.path || e.syscall || e instanceof SyntaxError || e instanceof TypeError) throw Error('本机客户端操作失败，请检查安装与绑定')
    throw e
  } finally {if (exclusive) busy=false}
}
