import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fixtureCatalog} from './direct-device-fixture.mjs'

// Replace only the engine transports. Start a new Node process so native HOME
// resolution and all module-level caches belong exclusively to this fixture.
export async function dashboardProcess(t,scenario) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-process-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const src=path.join(home,'src'),root=path.join(home,'vault'),bin=path.join(home,'fake-orca')
  fs.mkdirSync(src)
  fs.mkdirSync(root)
  const plugin=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const file of fs.readdirSync(plugin).filter(name=>name.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,plugin),path.join(src,file))
  fixtureCatalog(src)
  if (scenario==='cold') fs.writeFileSync(path.join(src,'direct-catalog.mjs'),`
    export {validModelId} from './direct-catalog-original.mjs'
    let loaded=false,probe
    export const directCatalog=()=>({directStatus:{codex:'unknown',antigravity:'signed-out'},
      directModels:{codex:loaded?[{id:'first',label:'First',efforts:['low']}]:[],antigravity:[]}})
    export async function refreshDirectCatalog() {
      probe ??= new Promise(resolve=>setTimeout(()=>{ loaded=true; resolve(directCatalog()) },500))
      return probe
    }`)
  fs.writeFileSync(path.join(src,'direct-provider.mjs'),`
    import fs from 'node:fs'
    export const directCapabilities=()=>({codex:true,antigravity:true})
    export async function runProvider({cwd,prompt,onSession,onEvent,providerId,agent,model,effort}) {
      fs.writeFileSync(cwd+'/selection',JSON.stringify({agent,model,effort}))
      fs.appendFileSync(cwd+'/calls',JSON.stringify(prompt)+'\\n')
      onSession(providerId || 'fixture')
      onEvent({kind:'message',role:'assistant',text:'private response'})
    }`)
  fs.writeFileSync(bin,`#!/bin/sh
case "$1 $2" in
  "agent send") echo sent >> "$HOME/answers"; echo '{"delivery":"confirmed"}' ;;
  "agent read") cat "$HOME/source" ;;
  *) echo '{}' ;;
esac`,{mode:0o700})
  const file=fileURLToPath(new URL('./dashboard-scenario.mjs',import.meta.url))
  await promisify(execFile)(process.execPath,[file,scenario],{cwd:home,timeout:30000,env:{
    HOME:home,PATH:'/usr/bin:/bin',CONTEXT_DOCK_VAULT:root,ORCA_CLI_COMMAND:bin,
    ORCA_USER_DATA_PATH:home,CONTEXT_DOCK_DISABLE_ORCA_DB:scenario==='answer'?'0':'1'
  }})
}
