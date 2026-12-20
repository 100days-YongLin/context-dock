import fs from 'node:fs'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {randomUUID,createHash} from 'node:crypto'
import {root,meta,git,gitEnv,inspect} from './client-git.mjs'
import {temporary,preview,snapshot,verifyTree,checkTree,changed,isGenerated} from './client-verify.mjs'

const execute=promisify(execFile)
const lock=path.join(meta,'lock'),undoFile=path.join(meta,'undo.json')
const baseDir=path.join(path.dirname(root),'.mindflow-custom-'+createHash('sha256').update(root).digest('hex').slice(0,12))
const read=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return null}}
function save(file,value) {
  const tmp=file+'.'+randomUUID()
  fs.writeFileSync(tmp,JSON.stringify(value),{flag:'wx',mode:0o600})
  fs.renameSync(tmp,file)
}
const sha=s=>typeof s==='string' && /^[a-f0-9]{40}$/.test(s)
const busyReason='已有客户端操作进行中，请稍后再试。'
const branchReason='当前分支仅可预览，请在干净的本机 personal 分支上应用或更新。'
const dirtyReason='安装目录有未提交的更改或 Git 操作未结束，请先保存并处理。'
const originReason='请核对 origin 来源，更新仅支持官方 100days-YongLin/context-dock。'
const stateReason=s=>s.dirty?dirtyReason:!s.branch?'当前 Git 处于分离状态。':''
const canWrite=s=>s.branch==='personal'&&!stateReason(s)

function lockedByLiveProcess() {
  if (!fs.existsSync(lock)) return false
  const pid=Number(fs.readFileSync(lock,'utf8'))
  if (!Number.isSafeInteger(pid)||pid<=0) return true
  try {process.kill(pid,0);return true} catch (err) {return err.code!=='ESRCH'}
}

async function status() {
  const result={ready:false,reason:'',branch:'',version:'',canUndo:false,canApply:false,canUpdate:false,busy:false}
  try {
    const state=await inspect()
    const orca=process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca'
    const cli=process.env.MINDFLOW_NATIVE_ONLY==='1' ? null : await execute(orca,['--version'],{env:gitEnv,timeout:4000}).catch(()=>null)
    const busy=lockedByLiveProcess(),reason=busy?busyReason:stateReason(state)
    const writable=!busy&&canWrite(state)
    const undo=read(undoFile)
    return {...result,...state,busy,ready:!reason,reason:reason||(!writable?branchReason:!state.official?originReason:''),
      cliAvailable:!!cli,canApply:writable,canUpdate:writable&&state.official,
      canUndo:writable&&undo?.version===state.version&&sha(undo.previousVersion)}
  } catch (e) {return {...result,reason:e.message}}
}

async function locked(fn) {
  fs.mkdirSync(meta,{recursive:true,mode:0o700})
  if (fs.realpathSync(meta)!==meta) throw Error('客户端状态目录异常。')
  // Publish a fully written PID atomically. Competing stale-lock cleaners
  // claim the same old inode under a unique tombstone before unlinking it.
  const token=lock+'.'+randomUUID()
  fs.writeFileSync(token,String(process.pid),{flag:'wx',mode:0o600})
  try {
    const old=fs.statSync(lock,{throwIfNoEntry:false})
    if (old) {
      if (lockedByLiveProcess()) throw Error(busyReason)
      const stale=lock+'.stale-'+old.ino+'-'+old.birthtimeMs
      fs.linkSync(lock,stale)
      if (fs.statSync(stale).ino!==old.ino) throw Error(busyReason)
      fs.unlinkSync(lock)
    }
    fs.linkSync(token,lock)
  } catch {throw Error(busyReason)} finally {fs.unlinkSync(token)}
  try {return await fn()} finally {fs.unlinkSync(lock)}
}

async function prepare({branch,version}) {
  const id=randomUUID(),workDir=path.join(baseDir,id)
  fs.mkdirSync(baseDir,{recursive:true,mode:0o700})
  if (fs.realpathSync(baseDir)!==baseDir) throw Error('工作区路径无效。')
  await git(root,['worktree','add','--no-track','-b','custom/'+id,workDir,version])
  save(path.join(meta,id+'.json'),{branch,version})
  return {id,workDir}
}

// Completion belongs to the prepared worktree. Never rewrite a shared
// bindings array from a provider callback racing another client operation.
export function directCompletion(id,sid,complete=false) {
  if (!sid || !/^[a-f0-9-]{36}$/.test(id) || fs.realpathSync(meta)!==meta) return false
  const file=path.join(meta,id+'.json'),record=read(file)
  if (!record || !sha(record.version)) return false
  if (complete) save(file,{...record,completedSession:sid})
  return record.completedSession===sid
}

async function checkWorkspace(id,state) {
  if (typeof id!=='string'||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw Error('定制工作区 ID 无效。')
  const file=path.join(meta,id+'.json'),record=read(file),dir=path.join(baseDir,id)
  if (!record || !fs.existsSync(dir) || fs.realpathSync(dir)!==dir ||
      await git(dir,['rev-parse','--show-toplevel'])!==dir ||
      await git(dir,['rev-parse','--path-format=absolute','--git-common-dir'])!==path.join(root,'.git') ||
      await git(dir,['branch','--show-current'])!=='custom/'+id) throw Error('定制工作区不存在或归属已变化。')
  if (record.used || record.branch!==state.branch || record.version!==state.version) throw Error('安装版本已变化或已应用，请重新准备定制。')
  return {dir,file,record}
}

async function custom(op,id,state) {
  const {dir,file,record}=await checkWorkspace(id,state)
  const capture=()=>temporary(tmp=>snapshot(dir,state.version,path.join(tmp,'index')))
  if (op==='verify') {
    delete record.verified
    save(file,record)
    try {
      const source=await capture()
      if (!(await changed(state.version,source)).length) throw Error('没有待验证的改动。')
      const {built,summary}=await verifyTree(state.version,source)
      if (source!==await capture()) throw Error('验证期间内容发生变化，请重新验证。')
      if (!(await changed(state.version,built)).length) throw Error('构建后没有可应用的源码改动。')
      save(file,{...record,verified:{source,built}})
      return {passed:true,summary}
    } catch (e) {return {passed:false,summary:e.message}}
  }
  const tree=await capture()
  const verified=record.verified?.source===tree && sha(record.verified?.built)
  if (op==='diff') return {...await preview(state.version,verified?record.verified.built:tree),verified}
  if (!verified) throw Error('请先验证，改动后需重新验证。')
  const result=await publish(state,record.verified.built)
  save(file,{...record,used:true})
  return result
}

async function switchTree(state,version,undo=false) {
  const before=state.version
  const files=await changed(before,version)
  const additions=(await git(root,['diff','--no-renames','--diff-filter=A','--name-only','-z',before,version])).split('\0').filter(Boolean)
  for (const f of additions) {
    let parent=root
    for (const component of f.split('/')) {
      parent=path.join(parent,component)
      const stat=fs.lstatSync(parent,{throwIfNoEntry:false})
      if (stat && (!stat.isDirectory() || parent===path.join(root,f))) throw Error('目标路径已有本机文件，未覆盖。')
    }
  }
  const current=await inspect()
  if (!canWrite(current)||current.version!==before) throw Error('个人版本或工作区已变化，操作取消。')
  if (!undo) save(undoFile+'.next',{previousVersion:before,version})
  // Two-tree checkout rejects local edits. Advance the private ref only if HEAD is unchanged.
  await git(root,['read-tree','-m','-u',before,version])
  try {await git(root,['update-ref','-m','MindFlow personal','refs/heads/personal',version,before])}
  catch (err) {
    await git(root,['read-tree','-m','-u',version,before])
    throw err
  }
  if (undo) fs.unlinkSync(undoFile)
  else fs.renameSync(undoFile+'.next',undoFile)
  const needsReload=files.some(f=>/^context-dock-plugin\/src\/.*\.mjs$/.test(f))
  return {version,previousVersion:before,needsReload,files,
    summary:(undo?'已撤回':'已应用')+'。'+(needsReload?'请等任务完成后重载本机 Dashboard，MCP 变更需重新加载会话。':'刷新本机页面即可生效。')}
}

async function publish(state,tree,upstream) {
  await checkTree(state.version,tree,!!upstream)
  const next=await git(root,['commit-tree',tree,'-p',state.version,...(upstream?['-p',upstream]:[]),
    '-m',upstream?'Merge official MindFlow main into personal':'Apply verified MindFlow customization'])
  return switchTree(state,next)
}

async function checkUpdate(state) {
  if (!state.official) throw Error(originReason)
  try {
    await git(root,['fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head','origin',
      'refs/heads/main:refs/remotes/origin/main'])
  } catch {throw Error('无法获取官方 main，请检查网络与 origin。')}
  const version=await git(root,['rev-parse','refs/remotes/origin/main'])
  const available=(await git(root,['rev-list','--count',state.version+'..'+version]))!=='0'
  return {available,version}
}

async function update(state,expected) {
  if (!sha(expected)) throw Error('请先检查并确认完整更新版本。')
  const {available,version}=await checkUpdate(state)
  if (version!==expected) throw Error('官方版本已变化，请重新检查并确认更新。')
  if (!available) throw Error('已包含此官方版本。')
  // merge-tree never checks out the incoming revision. Only generated bundles
  // may be resolved by rebuilding. Source conflicts require human review.
  const args=['-c','core.hooksPath=/dev/null','merge-tree','--write-tree','--name-only','-z',state.version,version]
  let tree
  try {tree=(await execute('git',args,{cwd:root,env:gitEnv,timeout:30000})).stdout.split('\0')[0]}
  catch (e) {
    const [candidate,...rest]=String(e.stdout||'').split('\0')
    const conflicts=rest.slice(0,rest.indexOf(''))
    if (e.code!==1||!sha(candidate)||!conflicts.length||!conflicts.every(isGenerated)) {
      throw Error('无法合并官方版本，请检查源码冲突和 Git 版本（需 2.38+）。个人版本已保留。')
    }
    tree=candidate
  }
  await checkTree(state.version,tree,true)
  const {built}=await verifyTree(state.version,tree,true)
  return publish(state,built,version)
}

export async function clientEngine(op,input={}) {
  if (op==='status') return status()
  if (!['prepare','diff','verify','apply','undo','checkUpdate','update'].includes(op)) throw Error('未知客户端操作。')
  if (!fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})?.isDirectory()) throw Error('未找到安装仓库。')
  return locked(async()=>{
    const state=await inspect()
    if (stateReason(state)) throw Error(stateReason(state))
    if (['apply','undo','update'].includes(op)&&!canWrite(state)) throw Error(branchReason)
    if (op==='prepare') return prepare(state)
    if (op==='checkUpdate') return checkUpdate(state)
    if (op==='update') return update(state,input.version)
    if (op==='undo') {
      const record=read(undoFile)
      if (record?.version!==state.version || !sha(record.previousVersion) ||
          await git(root,['rev-parse','HEAD^1'])!==record.previousVersion) throw Error('没有可撤回的最近应用或升级。')
      return switchTree(state,record.previousVersion,true)
    }
    return custom(op,input.id,state)
  })
}
