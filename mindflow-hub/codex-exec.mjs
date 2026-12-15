import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {unpackPrompt} from './prompt-decoder.mjs'
import {workerPrompt} from './context.mjs'
import {saveIncomingImages,saveIncomingFiles,formatPromptWithAttachments} from './images.mjs'

const jobs=new Map()
const uuid=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
export function codexBinary() {
  const dirs=[path.join(os.homedir(),'.npm-global/bin'),path.join(os.homedir(),'.local/bin'),'/opt/homebrew/bin','/usr/local/bin',...(process.env.PATH || '').split(path.delimiter)]
  for (const dir of dirs.filter(d=>path.isAbsolute(d))) {
    const file=path.join(dir,'codex')
    try {fs.accessSync(file,fs.constants.X_OK);return file} catch {}
  }
}

export function stopCodex({nodeId,orcaSessionId}) {
  const job=jobs.get(nodeId)
  if (!job || (orcaSessionId && job.sid!==orcaSessionId)) return null
  if (!job.stopping) {
    job.stopping=true
    job.child.kill('SIGINT')
  }
  return {ok:true,mode:'interrupted',orcaSessionId:job.sid}
}

// Resolve dispatch at thread.started. Keep the process and its turn state until close.
export async function runCodex(payload,{vaultDir,workerId,signal,notify=()=>{},binary=codexBinary(),registry}={}) {
  const {node,images,files}=payload
  const sid=node.orcaSessionId || ''
  if (!binary) throw Error('执行设备未安装 Codex CLI')
  if (node.agent!=='codex-native' || (sid && (!sid.startsWith('codex-native:') || !uuid.test(sid.slice(13))))) throw Error('无效的原生 Codex 会话')
  const promptText=String(node.prompt || '').trim()
  if (unpackPrompt(promptText).trimStart().startsWith('【使用 Orca 电脑操控】')) {
    throw Error('Orca 电脑操控入口已移除，请改用 Codex 桌面端节点。')
  }
  const db=registry || await import('./codex-native.mjs')
  const prior=sid?await db.resumeTarget(sid):null
  const cwd=prior?.cwd || payload.workDir || path.join(os.homedir(),'orca/projects/mindflow-workspace')
  if (!prior && !payload.workDir) fs.mkdirSync(cwd,{recursive:true})
  const dir=cwd.replace(/^~\//,os.homedir()+'/')
  if (!path.isAbsolute(dir) || !fs.statSync(dir).isDirectory()) throw Error('Codex 工作目录不可用')
  if (signal?.aborted) throw Error('已取消派发')
  if (jobs.has(node.id) || (sid && [...jobs.values()].some(j=>j.sid===sid))) throw Error('当前会话正在执行，请加入待发队列')
  const env={...process.env}
  for (const key of Object.keys(env)) if (/^(ORCA_|MINDFLOW_|CODEX_THREAD_ID$)/.test(key)) delete env[key]
  const instruction=workerPrompt({...node,prompt:node.prompt || '请查看附件'},false)
  const saved=saveIncomingImages(images,{vaultDir})
  const prompt=formatPromptWithAttachments(instruction,saved,saveIncomingFiles(files,{vaultDir}))
  const args=['exec',...(sid?['resume',prior.id]:['-C',dir]),'--json','--skip-git-repo-check']
  if (node.model && node.model!=='desktop') args.push('-m',node.model)
  if (node.effort) {
    if (!/^(minimal|low|medium|high|xhigh|max)$/.test(node.effort)) throw Error('无效的思考强度')
    args.push('-c','model_reasoning_effort='+node.effort)
  }
  for (const image of saved) args.push('-i',image.path)
  args.push('--','-')
  return new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{cwd:dir,env,stdio:['pipe','pipe','pipe']})
    const job={sid,child,stopping:false}
    jobs.set(node.id,job)
    const cancel=()=>stopCodex({nodeId:node.id})
    signal?.addEventListener('abort',cancel,{once:true})
    const run={previousTurn:prior?.previousTurn,pid:child.pid,runId:randomUUID(),started:Date.now(),state:'working',model:node.model,effort:node.effort,cwd:dir,title:node.title}
    let id='',failure='',error='',completed=false,bound=false
    const timer=setTimeout(()=>{
      if (!id) {failure='等待 Codex 会话超时';child.kill('SIGINT')}
    },15000)
    child.stdin.on('error',()=>{})
    child.stderr.resume()
    const lines=createInterface({input:child.stdout,crlfDelay:Infinity})
    lines.on('line',line=>{
      let e
      try {e=JSON.parse(line)} catch {return}
      if (e.type==='thread.started' && !id) {
        if (failure || job.stopping || typeof e.thread_id!=='string' || !uuid.test(e.thread_id) || (sid && prior.id!==e.thread_id)) {
          failure='Codex 返回的会话 ID 不匹配'
          child.kill('SIGINT')
          return
        }
        clearTimeout(timer)
        id=e.thread_id
        job.sid='codex-native:'+id
        try {db.saveRun(id,run)} catch {failure='无法保存 Codex 会话绑定';child.kill('SIGINT');return}
        bound=true
        resolve({orcaSessionId:job.sid,workerId,execWorkDir:dir,launchedEffort:node.effort || '',mode:sid?'resumed':'launched'})
      }
      if (e.type==='item.completed' && e.item?.type==='agent_message' && typeof e.item.text==='string') {
        run.reply=e.item.text.slice(0,4000)
      }
      if (e.type==='turn.completed') completed=true
      if (e.type==='error' || e.type==='turn.failed') {
        error=String(e.error?.message || e.message || 'Codex 执行失败').replace(/(?:Bearer\s+|sk-)\S+/gi,'[已隐藏]').slice(0,300)
        if (e.type==='turn.failed') failure=error
      }
    })
    child.on('error',()=>{failure='无法启动 Codex CLI'})
    child.once('close',(code,signal)=>{
      clearTimeout(timer)
      signal?.removeEventListener('abort',cancel)
      jobs.delete(node.id)
      const interrupted=job.stopping || signal==='SIGINT' && !failure
      if (!id || !completed || code!==0) failure ||= error || 'Codex 未完成执行（'+(signal || code)+'）'
      if (!bound) reject(Error(interrupted?'已取消派发':failure))
      if (bound) {
        run.state=interrupted?'interrupted':failure?'failed':'done'
        run.ended=Date.now()
        if (run.state==='failed') run.lastError=failure
        if (run.state!=='done') delete run.reply
        try {db.saveRun(id,run)} catch {reject(Error('无法持久化 Codex 状态'))}
      }
      Promise.resolve().then(notify).catch(()=>{})
    })
    child.stdin.end(prompt)
  })
}
