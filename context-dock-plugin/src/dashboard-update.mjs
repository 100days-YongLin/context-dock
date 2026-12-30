import {createHash,randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const src=fileURLToPath(new URL('./',import.meta.url))
const label='local.context-dock.dashboard'
function managed() {
  if (process.platform!=='darwin') return false
  try {
    const read=(cmd,...args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:2000,stdio:['ignore','pipe','ignore']})
    const job=read('/bin/launchctl','print','gui/'+process.getuid()+'/'+label)
    const plist=path.join(os.homedir(),'Library/LaunchAgents',label+'.plist')
    const cfg=JSON.parse(read('/usr/bin/plutil','-convert','json','-o','-',plist))
    const entry=path.join(src,'dashboard-server.mjs')
    return job.match(/^\s*pid = (\d+)\s*$/m)?.[1]===String(process.pid) &&
      cfg.Label===label && cfg.KeepAlive===true && cfg.ProgramArguments?.at(-1)===entry &&
      job.split('\n').some(line=>line.trim()===entry)
  } catch { return false }
}

export function fingerprint(dir=src) {
  const hash=createHash('sha256')
  for (const name of fs.readdirSync(dir).filter(n=>n.endsWith('.mjs')).sort()) {
    hash.update(name).update('\0').update(fs.readFileSync(path.join(dir,name))).update('\0')
  }
  return hash.digest('hex')
}

// The last busy check and exit must share one event-loop turn. No prompt
// or task ID is persisted, transferred or submitted by the updater.
export function idleReload({busy,current,verified,exit}) {
  let pending=false,quiet=0
  return {
    request() {pending=true; quiet=0},
    tick() {
      if (!pending) return
      if (busy()) { quiet=0; return }
      if (++quiet<3) return
      if (current()) {pending=false;return}
      quiet=0
      if (verified() && !busy()) {
        pending=false
        exit()
      }
    }
  }
}

export async function managedUpdate() {
  if (!managed()) return
  const [runtime,client,bridge]=await Promise.all([
    import('./direct-runtime.mjs'),import('./client-direct.mjs'),import('./remote-hub-bridge.mjs')
  ])
  const updater=watchUpdate({
    busy:()=>runtime.hasActiveDirectTasks() || client.hasActiveCustomizations() || bridge.hasActiveWorkerJobs(),
    verified:managed,exit:()=>process.exit(0),home:os.homedir(),dir:src
  })
  setInterval(updater.poll,1000).unref()
  return updater
}

export function watchUpdate({busy,verified,exit,home,dir}) {
  const original=fingerprint(dir)
  const ticket=randomUUID()
  const marker=path.join(home,'Library/Caches','mindflow-reload-'+ticket)
  let requests=0
  const reload=idleReload({
    busy:()=>requests>0 || busy(),
    current:()=>original===fingerprint(dir),verified,exit
  })
  function poll() {
    try {
      if (fs.existsSync(marker)) {
        fs.rmdirSync(marker)
        reload.request()
      }
      reload.tick()
    } catch { console.warn('无法核对更新，已保留当前 Dashboard') }
  }
  return {poll,ticket,request:reload.request,begin(){requests++},end(){requests--}}
}
