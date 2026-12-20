#!/usr/bin/env node
// Execute only on the source Mac. The only online graph operation is the
// planner's snapshot. Never pass an offline binding command to a child.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual,parseArgs} from 'node:util'
import {isDirectSid} from '../mindflow-hub/direct-store.mjs'

const usage='node scripts/prepare-direct-migration.mjs --host HOST --out NEWDIR [--apply]'
let stage='参数检查'
const check=ok=>{if (!ok) throw Error()}
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
function run(step,name,...args) {
  stage=step
  const script=fileURLToPath(new URL(name+'.mjs',import.meta.url))
  // Child diagnostics may include file paths or profile details.
  return execFileSync(process.execPath,[script,...args],{encoding:'utf8',stdio:'pipe',maxBuffer:16*1024*1024})
}

function publish(temp,receipt,items,accepted) {
  const result=read(temp)
  const pair=i=>JSON.stringify([i.pageId,i.nodeId])
  const planned=new Map(items.map(i=>[pair(i),i]))
  check(result.version===1 && Object.keys(result).length===2 && Array.isArray(result.items) &&
    result.items.length===accepted)
  for (const {sid,...item} of result.items) {
    check(isDeepStrictEqual(planned.get(pair(item)),item) && (item.sourceSid?isDirectSid(sid):sid===''))
    planned.delete(pair(item))
  }
  fs.linkSync(temp,receipt)
  fs.unlinkSync(temp)
}

function prepare() {
  const string={type:'string',multiple:true}
  const {values:v}=parseArgs({options:{host:string,out:string,apply:{type:'boolean',multiple:true},help:{type:'boolean'}}})
  if (v.help) return console.log(usage+'\n请在原设备执行。默认只生成私有清单并备份、核验及预演导入，--apply 也不会修改在线图。')
  check(v.host?.length===1 && v.out?.length===1 && (v.apply?.length ?? 0)<=1)
  const [host]=v.host,apply=v.apply?.[0]===true,home=os.homedir()
  check(/^[\w.-]{1,128}$/.test(host) && host!=='auto' && v.out[0].trim())
  const source=path.resolve(process.env.ORCA_USER_DATA_PATH || path.join(home,'Library/Application Support/orca'))
  stage='创建私有新目录'
  const dest=path.resolve(v.out[0])
  const out=path.join(fs.realpathSync(path.dirname(dest)),path.basename(dest))
  for (const dir of [source,path.join(home,'.mindflow-direct-v1')]) {
    const root=fs.existsSync(dir)?fs.realpathSync(dir):dir
    check(out!==root && !out.startsWith(root+path.sep))
  }
  fs.mkdirSync(out,{mode:0o700})
  const plan=path.join(out,'plan.json'),selector=plan+'.sids',archive=path.join(out,'archive')
  const temp=path.join(out,'.receipt.tmp'),receipt=path.join(out,'receipt.json')
  const stats=JSON.parse(run('设备快照与清单','plan-direct-migration','--host',host,'--out',plan))
  const {version,items}=read(plan),sids=read(selector)
  const fields=['pageId','nodeId','host','sourceSid','agent','model','effort','cwd']
  check(version===1 && Array.isArray(items) && items.length===stats.planned &&
    items.every(i=>i.host===host && Object.keys(i).length===fields.length && fields.every(k=>typeof i[k]==='string')) &&
    isDeepStrictEqual(sids,items.map(i=>i.sourceSid).filter(Boolean)))
  let accepted=items.length
  if (sids.length) {
    run('本机在线只读备份','migrate-orca-history','backup','--source',source,'--online','--sids',selector,
      '--host',host,'--out',archive)
    run('归档核验','migrate-orca-history','verify','--source',archive)
    const report=run('直连导入检查','import-orca-direct','--archive',archive,'--plan',plan,
      '--host',host,'--out',temp,...(apply?['--apply']:[]))
    const last=JSON.parse(report.trim().split('\n').at(-1))
    check(last.apply===apply && last.total===items.length && Number.isSafeInteger(last.accepted) &&
      last.accepted>=0 && last.accepted<=items.length)
    accepted=last.accepted
  } else if (apply) {
    // There is no Orca database prerequisite for unbound tasks.
    fs.writeFileSync(temp,JSON.stringify({version,items:items.map(i=>({...i,sid:''}))})+'\n',{flag:'wx',mode:0o600})
  }
  if (apply) {
    stage='发布私有回执'
    publish(temp,receipt,items,accepted)
  }
  console.log(JSON.stringify({apply,planned:items.length,bound:sids.length,unbound:items.length-sids.length,
    excluded:stats.skipped,accepted,skipped:items.length-accepted}))
  if (accepted<items.length) console.log('部分任务未通过导入检查，请核对原设备、历史、附件和工作目录。只有通过的任务可绑定。')
  if (!apply) console.log('仅预演，未生成直连记录或回执。核对后请使用另一新目录并加 --apply。')
  if (!accepted) console.log('没有可绑定任务，无需更换原图。')
  console.log('未修改在线图。请私密保管输出。仅在实际导入后，停写并备份原图，使用离线原图副本生成新文件，核对后再切换。')
  console.log('node scripts/apply-direct-bindings.mjs --state FROZEN_GRAPH.json --receipt NEWDIR/receipt.json --out NEW_GRAPH.json')
}

try { prepare() } catch {
  console.error(stage+'失败。请核对来源、设备与权限，保留已有文件，使用未占用的新目录重试。')
  console.error(usage)
  process.exitCode=1
}
