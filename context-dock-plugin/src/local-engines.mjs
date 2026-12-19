import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {directAnswer,directCapabilities,directHistory,directSend,isDirectSid} from './direct-runtime.mjs'
import {questionRef} from './question-relay.mjs'
import {expandHome} from './vault-core.mjs'
import {resolveOrcaBin} from './macos-bridge.mjs'

const local=host=>!host || ['local','auto'].includes(host)
export const directNode=node=>node?.runtime==='direct' || isDirectSid(node?.orcaSessionId)

export function newRuntime(input,parent,host) {
  if (input.runtime && !['direct','orca'].includes(input.runtime)) throw Error('未知执行方式')
  if (input.runtime) return input.runtime
  if (parent) return directNode(parent)?'direct':'orca'
  if (local(host) && !fs.existsSync(resolveOrcaBin())) {
    const engines=directCapabilities()
    if (engines.codex || engines.antigravity) return 'direct'
  }
  return 'orca'
}

export function validateDirect(node) {
  if (!directNode(node)) return
  if (!local(node.host) || !local(node.sessionHost || node.launchedHost)) throw Error('本地直连仅支持本机')
  if (node.orcaSessionId && !isDirectSid(node.orcaSessionId)) throw Error('原会话无法切换执行方式，请新建节点')
  if (!['codex','antigravity'].includes(node.agent)) throw Error('请选择直连引擎')
}

export function configureLocalNode(node,input={},parent) {
  node.runtime=newRuntime(input,parent,node.host)
  if (node.runtime==='direct') {
    node.agent=input.agent || (directNode(parent) && parent.agent) || (directCapabilities().codex?'codex':'antigravity')
    node.model=input.model || ''
    node.effort=input.effort || ''
    validateDirect(node)
  }
  return node
}

export function directDirectory(dir) {
  const cwd=expandHome(dir) || path.join(os.homedir(),'.mindflow','workspace')
  if (!dir) fs.mkdirSync(cwd,{recursive:true,mode:0o700})
  if (!path.isAbsolute(cwd) || !fs.statSync(cwd,{throwIfNoEntry:false})?.isDirectory()) throw Error('直连工作目录不可用，请选择本机目录')
  return cwd
}

export async function sendDirect(node,dir,prompt,{sid=node.orcaSessionId,images,signal,requestId,command,vaultDir,browserPrompt=''}={}) {
  validateDirect(node)
  const result=await directSend({node:{...node,runtime:'direct',orcaSessionId:sid},prompt:command?'':prompt,command,cwd:directDirectory(dir),
    sid,images,signal,vaultDir,browserPrompt:command?'':browserPrompt,requestId:requestId || randomUUID()})
  if (!isDirectSid(result?.orcaSessionId) || (sid ? result.orcaSessionId!==sid : result.orcaSessionId===node.orcaSessionId)) throw Error('未确认直连会话，请核对后再继续')
  return result
}

export async function answerDirect(sid,text,questionId) {
  if (!text?.trim()) throw Error('请提供明确答复')
  const chat=await directHistory(sid)
  const id=chat.pendingQuestion?.id
  if (!id || !questionId || (questionId!==id && questionId!==questionRef(sid,chat))) throw Error('问题已变化，请刷新后再答复')
  await directAnswer(sid,id,text.trim())
  return {orcaSessionId:sid,answerDelivery:'confirmed'}
}
