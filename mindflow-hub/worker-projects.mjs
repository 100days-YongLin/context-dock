import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {createProjectSnapshot,restoreProjectSnapshot} from './project-snapshot.mjs'
import {directReceipt} from './direct-receipt.mjs'
import {isDirectSid} from './direct-store.mjs'
import {isPhoneUploadPath,isDesktopUploadPath} from './direct-image-view.mjs'
import {checkedProof} from './direct-delivery-proof.mjs'
import {claimDispatch} from './mindflow-lock.mjs'

const refuse=message=>Object.assign(Error(message),{notSent:true})
const invalid=()=>refuse('请检查本机 Worker 项目目录配置')
const idPattern=/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/

// Local configuration is the only authority for destinations. In particular,
// neither an absolute source path nor a matching project basename is a grant.
export function workerProjects(config) {
  if (typeof config==='string') {
    try { config=JSON.parse(config) } catch { throw invalid() }
  }
  if (!config || Array.isArray(config) || typeof config!=='object') throw invalid()
  const projects=new Map()
  for (const [id,dir] of Object.entries(config)) {
    if (!idPattern.test(id) || typeof dir!=='string' || !path.isAbsolute(dir)) throw invalid()
    let root
    try {
      root=fs.realpathSync(dir)
      if (!fs.statSync(root).isDirectory()) throw invalid()
    } catch { throw invalid() }
    if (root===path.parse(root).root || root===fs.realpathSync(os.homedir()) ||
      [...projects.values()].some(other=>other===root || other.startsWith(root+path.sep) || root.startsWith(other+path.sep)))
      throw invalid()
    projects.set(id,root)
  }
  return projects
}

function validateRoot(root) {
  try {
    if (root && fs.realpathSync(root)===root && fs.statSync(root).isDirectory()) return root
  } catch {}
  throw refuse('目标机未授权此项目或目录已变化')
}

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')

export const restoredProject=cwd=>typeof cwd==='string' && /\/\.mindflow-[a-f0-9]{64}\/project$/.test(cwd)

function authorizedCheckout(root,cwd) {
  if (!restoredProject(cwd) || path.dirname(path.dirname(cwd))!==root) return false
  const marker=path.join(cwd,'..','ready')
  const st=fs.lstatSync(marker,{throwIfNoEntry:false})
  return st?.isFile() && st.size===64 && st.nlink===1 && fs.realpathSync(cwd)===cwd &&
    /^[a-f0-9]{64}$/.test(fs.readFileSync(marker,'utf8'))
}

export async function captureProject(projects,{projectId,workDir}) {
  const authorizedRoot=validateRoot(projects.get(projectId))
  if (workDir===authorizedRoot) return {snapshot:await createProjectSnapshot({authorizedRoot,workDir})}
  // Only a private checkout actually created under this grant can be
  // checkpointed again. Never broaden a grant to an arbitrary subdirectory.
  if (authorizedCheckout(authorizedRoot,workDir))
    return {snapshot:await createProjectSnapshot({authorizedRoot:workDir,workDir})}
  throw refuse('项目目录与本机授权不一致')
}

// Never unpack into the user's working tree. A retried dispatch reuses its
// checkout without reapplying stale bytes on top of the agent's new edits.
export async function restoreCheckout({root,requestId,projectId,snapshot,signal}) {
  validateRoot(root)
  const key=hash([projectId,requestId])
  const folder=path.join(root,'.mindflow-'+key)
  const cwd=path.join(folder,'project')
  const marker=path.join(folder,'ready')
  const version=hash(snapshot)
  let release
  try { release=claimDispatch(root,'snapshot',key) }
  catch { throw refuse('无法锁定本机快照目录') }
  if (!release) throw refuse('该项目快照正在恢复')
  try {
    signal.throwIfAborted()
    if (fs.lstatSync(folder,{throwIfNoEntry:false})) {
      if (fs.realpathSync(folder)!==folder || fs.realpathSync(cwd)!==cwd ||
          fs.realpathSync(marker)!==marker || !fs.lstatSync(marker).isFile() ||
          fs.readFileSync(marker,'utf8')!==version) throw invalid()
    } else {
      const stage=fs.mkdtempSync(path.join(root,'.mindflow-stage-'))
      try {
        const {workDir}=await restoreProjectSnapshot({dir:stage,snapshot})
        signal.throwIfAborted()
        validateRoot(root)
        fs.renameSync(workDir,path.join(stage,'project'))
        fs.writeFileSync(path.join(stage,'ready'),version,{flag:'wx',mode:0o600})
        fs.renameSync(stage,folder)
      } catch (error) {
        if (fs.realpathSync(stage)===stage) fs.rmSync(stage,{recursive:true,force:true})
        throw error
      }
    }
    signal.throwIfAborted()
    return validateRoot(cwd)
  } catch {
    throw refuse('项目快照恢复失败或请求已变化，未启动任务')
  } finally { release() }
}

// Standalone workers expose only local Codex sessions in declared projects.
export function nativeProjects(projects,vaultDir) {
  function owns({cwd,agent}) {
    if (agent!=='codex' || typeof cwd!=='string') return false
    try {
      return [...projects.values()].some(root=>cwd===root ? validateRoot(root)===root : authorizedCheckout(root,cwd))
    } catch { return false }
  }
  function prepare(type,payload,agents) {
    if (type==='refreshDirectCatalog' || type==='projectSnapshot') return
    if (type==='runNode' && payload.projectSnapshot) return
    if (type==='readImage') {
      // Accept only the Hub's two-field job. images.mjs checks the private
      // file and its reference in this session before returning any bytes.
      const sid=payload?.orcaSessionId
      if (isDirectSid(sid) && Object.keys(payload).length===2 &&
          Object.hasOwn(payload,'orcaSessionId') && Object.hasOwn(payload,'path') &&
          (isPhoneUploadPath(payload.path) || isDesktopUploadPath(payload.path,vaultDir))) {
        const matches=agents().filter(a=>a.orcaSessionId===sid)
        if (matches.length===1 && matches[0].runtime==='direct' && owns(matches[0])) return
      }
      throw refuse('仅可读取本机授权 Codex 会话的附图')
    }
    const node=payload.node
    const sid=node?.orcaSessionId || payload.orcaSessionId
    const session=sid && agents().find(a=>a.orcaSessionId===sid && owns(a))
    if (type==='runNode' && node?.runtime==='direct' && node.agent==='codex' &&
        !payload.taskHandoff && !payload.chatHandoff && !payload.workflow) {
      const cwd=sid ? session?.cwd : [...projects.values()].find(dir=>dir===payload.workDir)
      payload.workDir=validateRoot(cwd)
      payload.accessLimit='default'
      return
    }
    if (['readChat','stopNode'].includes(type) && session && payload.orcaSessionId===sid) return
    throw refuse('原生 Worker 仅接受本机声明项目的 Codex 任务')
  }
  function verifyDelivery({orcaSessionId:sid,proof,mobileProbe}) {
    // No Orca fallback or caller-provided workDir in native mode.
    const checked=checkedProof(sid,proof)
    if (!checked?.directKey) throw refuse('原生回执需要有效的直连会话证明')
    const receipt=directReceipt(sid,checked,mobileProbe===true,owns)
    if (receipt.proofId!==checked.id) throw refuse('原生回执未确认，请核对项目授权和会话')
    return receipt
  }
  return {owns,prepare,verifyDelivery}
}
