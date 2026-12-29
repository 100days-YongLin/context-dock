import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {isDirectSid,revision} from './direct-store.mjs'
import {querySqliteJson} from './history.mjs'
import {localDispatchBusy} from './mindflow-core.mjs'
import {localCodexRoute,readRemoteHubConfig} from './remote-hub-bridge.mjs'

const idle=state=>['done','failed','interrupted'].includes(state)
const uuid=/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
const run=promisify(execFile)
function directory(value) {
  if (!path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw Error()
  return fs.realpathSync(value)
}

function binding(vault,input) {
  const cfg=readRemoteHubConfig(vault)
  if (cfg.enabled) {
    const route=localCodexRoute(vault,cfg,input)
    if (!route || !idle(route.state) || directory(route.sessionDir)!==directory(route.workDir)) throw Error()
    return directory(route.workDir)
  }
  // A broken bridge configuration must not silently select an old local graph.
  const config=path.join(vault,'remote-hub.json')
  if (fs.existsSync(config) && JSON.parse(fs.readFileSync(config,'utf8')).enabled) throw Error()
  const {pages}=JSON.parse(fs.readFileSync(path.join(vault,'mindflow.json'),'utf8'))
  const matches=pages.filter(p=>p.id===input.pageId)
  const bound=pages.flatMap(p=>p.nodes || []).filter(n=>n.orcaSessionId===input.expectedSessionId)
  const [page]=matches,[node]=bound
  if (matches.length!==1 || bound.length!==1 || node.id!==input.nodeId ||
      page.nodes.filter(n=>n.id===input.nodeId).length!==1 || !page.nodes.includes(node) ||
      input.sessionHost!=='local' || (node.sessionHost || node.launchedHost || node.host)!=='local' ||
      [node.host,node.launchedHost,node.workDirHost,node.workDir?'':page.projectHost].some(h=>h && h!=='local') ||
      node.agent!=='codex' || node.launchedAgent && node.launchedAgent!=='codex' ||
      node.runtime && node.runtime!=='direct' || node.kind==='resource' || node.planId ||
      node.liveState && !idle(node.liveState) || node.sessionBlocked || node.executionPending ||
      node.readOnly || node.messageQueue?.length || node.hasPendingQuestion || node.busy ||
      localDispatchBusy(page.id,node)) throw Error()
  return directory(node.workDir || page.workDir)
}

// Never recover, resume or write a session merely to open the desktop client.
function provider(home,sid,cwd) {
  const {O_RDONLY,O_NOFOLLOW,O_NONBLOCK}=fs.constants
  const fd=fs.openSync(path.join(home,'.mindflow-direct-v1',sid+'.json'),O_RDONLY|O_NOFOLLOW|O_NONBLOCK)
  try {
    const st=fs.fstatSync(fd)
    if (!st.isFile() || st.uid!==process.getuid() || st.nlink!==1 || st.mode & 0o077) throw Error()
    const d=JSON.parse(fs.readFileSync(fd,'utf8'))
    if (d.version!==1 || d.sid!==sid || !Array.isArray(d.entries) || d.agent!=='codex' ||
        !idle(d.state) || d.active || d.pendingQuestion || d.pendingApproval || d.sessionOccupied ||
        typeof d.providerId!=='string' || !uuid.test(d.providerId) || isDirectSid(d.providerId) ||
        directory(d.cwd)!==cwd) throw Error()
    return d.providerId
  } finally { fs.closeSync(fd) }
}

export async function openCodexThread(vault,input,current) {
  if (process.platform!=='darwin') throw Error('仅支持本机 macOS Codex')
  if (!input || Object.keys(input).length!==4 || !isDirectSid(input.expectedSessionId) ||
      !['pageId','nodeId','sessionHost'].every(k=>typeof input[k]==='string' && input[k].trim()) ||
      input.sessionHost==='auto') throw Error('无效的 Codex 会话绑定')
  let id
  try {
    const home=os.homedir(), root=path.join(home,'.codex'), sid=input.expectedSessionId
    if (!current() || process.env.CODEX_HOME && path.resolve(process.env.CODEX_HOME)!==root) throw Error()
    const cwd=binding(vault,input), stamp=revision(sid)
    id=provider(home,sid,cwd)
    const read=(file,sql)=>querySqliteJson(path.join(root,file),sql,{liveOnly:true,timeout:2000,maxBuffer:8192})
    const [threads,turns]=await Promise.all([
      read('state_5.sqlite',`SELECT cwd FROM threads WHERE id='${id}' AND archived=0`),
      read('thread_history_1.sqlite',`SELECT status FROM thread_turns WHERE thread_id='${id}' ORDER BY rollout_ordinal DESC LIMIT 1`)
    ])
    if (threads.length!==1 || directory(threads[0].cwd)!==cwd ||
        !['completed','failed','interrupted'].includes(turns[0]?.status) ||
        !current() || binding(vault,input)!==cwd || revision(sid)!==stamp) throw Error()
  } catch {
    throw Error('无法确认本机 Codex 原会话空闲、绑定及工作目录一致，请等待任务结束并刷新')
  }
  try {
    await run('/usr/bin/open',['-b','com.openai.codex','codex://threads/'+id],{timeout:5000})
  } catch { throw Error('无法打开本机 Codex，请检查桌面应用安装') }
  return {opened:true}
}
