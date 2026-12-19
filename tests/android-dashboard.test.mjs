import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'

test('only a same-origin local Dashboard can start Android discovery and invite a phone',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'android-dashboard-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const src=path.join(home,'src'),vault=path.join(home,'vault')
  fs.mkdirSync(src)
  fs.mkdirSync(vault)
  const plugin=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const file of fs.readdirSync(plugin).filter(f=>f.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,plugin),path.join(src,file))
  // Keep the real gateway, TLS generation and manage state machine. Never
  // enumerate host interfaces, multicast, or listen outside loopback.
  fs.renameSync(path.join(src,'mobile-gateway.mjs'),path.join(src,'gateway.mjs'))
  fs.writeFileSync(path.join(src,'mobile-gateway.mjs'),`
    import {createMobileGateway as create} from './gateway.mjs'
    export {mobileName} from './gateway.mjs'
    export const calls=[]
    export function createMobileGateway(options) {
      const gateway=create({...options,
        addresses:()=>[{address:'192.168.1.8'}],listen:server=>server.listen(0,'127.0.0.1'),
        html:()=>'<html></html>',dispatch:async()=>({pages:[{id:'p',nodes:[]}]}),
        startDiscovery:async()=>{
          let invited=''
          return {nearby:()=>[{id:'ab'.repeat(16),name:'Phone'}],invited:()=>invited,
            invite:id=>invited=id,stop(){},error:()=>''}
        }})
      return {...gateway,manage(input){calls.push(input);return gateway.manage(input)}}
    }`)
  const file=fileURLToPath(new URL('./android-dashboard-scenario.mjs',import.meta.url))
  await promisify(execFile)(process.execPath,[file],{cwd:home,timeout:30000,env:{
    HOME:home,PATH:'/usr/bin:/bin',CONTEXT_DOCK_VAULT:vault,ORCA_USER_DATA_PATH:home,
    ORCA_CLI_COMMAND:path.join(home,'missing'),CONTEXT_DOCK_DISABLE_ORCA_DB:'1'
  }})
})
