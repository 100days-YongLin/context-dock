import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawnSync} from 'node:child_process'

// Copy only the installed plugin modules. Do not copy a working tree, Hub,
// generated account files, mounted data, project content or shell settings.
function sandbox(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-embedded-install-')))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const home=path.join(root,'home'),app=path.join(root,'app'),bin=path.join(root,'bin')
  const src=path.join(app,'context-dock-plugin/src')
  for (const folder of [home,bin,src,path.join(app,'scripts')]) fs.mkdirSync(folder,{recursive:true})
  const modules=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const file of fs.readdirSync(modules,{withFileTypes:true})) {
    if (file.isFile() && /^[a-z0-9-]+\.mjs$/.test(file.name))
      fs.copyFileSync(new URL(file.name,modules),path.join(src,file.name))
  }
  fs.copyFileSync(new URL('../scripts/install-dashboard.sh',import.meta.url),path.join(app,'scripts/install-dashboard.sh'))
  fs.symlinkSync(process.execPath,path.join(bin,'node'))
  fs.writeFileSync(path.join(bin,'launchctl'),'#!/bin/sh\n[ "$1" = bootstrap ]\n',{mode:0o700})
  fs.writeFileSync(path.join(bin,'curl'),'#!/bin/sh\necho context-dock-local\n',{mode:0o700})
  const env={HOME:home,PATH:bin+':/usr/bin:/bin',MINDFLOW_INSTALL_PATH:bin}
  const project=path.join(home,'fixture project')
  fs.mkdirSync(project)
  const grant=JSON.stringify({demo:project})
  const plist=path.join(home,'Library/LaunchAgents/local.context-dock.dashboard.plist')
  function install(extra={},args=[]) {
    return spawnSync('/bin/bash',['scripts/install-dashboard.sh',...args],{cwd:app,env:{...env,...extra},encoding:'utf8'})
  }
  function read() {
    const script='import sys,json,plistlib; print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))["EnvironmentVariables"]))'
    return JSON.parse(execFileSync('python3',['-c',script,plist],{env}))
  }
  return {app,src,home,env,grant,install,read,plist}
}

test('standalone plugin imports the embedded connector, project modules and mobile image helper without Hub sources',t=>{
  const {app,src,env,grant}=sandbox(t)
  for (const file of ['embedded-projects','worker-projects','project-sync','project-snapshot','direct-mobile-images'])
    assert.ok(fs.existsSync(path.join(src,file+'.mjs')),file)
  assert.ok(!fs.existsSync(path.join(app,'mindflow-hub')))
  const script=`
    import assert from 'node:assert/strict'
    import './remote-hub-bridge.mjs'
    import {embeddedProjects} from './embedded-projects.mjs'
    import {phoneImages} from './direct-mobile-images.mjs'
    const connector=await embeddedProjects({cfg:{workerId:'demo',token:'fixture'},config:process.env.MINDFLOW_WORKER_PROJECTS})
    assert.deepEqual(connector.capabilities,{projectSync:true,snapshotProjects:['demo']})
    assert.throws(()=>phoneImages(Array(5).fill({})))
    connector.close()
  `
  execFileSync(process.execPath,['--input-type=module','-e',script],{
    cwd:src,env:{...env,MINDFLOW_WORKER_PROJECTS:grant,ORCA_CLI_COMMAND:path.join(env.HOME,'absent')},stdio:'pipe'
  })
})

test('installer preserves only explicit grants for the same Dashboard, rejects invalid paths and supports revocation',t=>{
  const {grant,install,read,plist,home}=sandbox(t)
  const key='MINDFLOW_WORKER_PROJECTS'
  assert.equal(install({[key]:grant,MINDFLOW_TOKEN:'private-placeholder'},['--if-absent','--standalone']).status,0)
  assert.deepEqual(JSON.parse(read()[key]),JSON.parse(grant))
  assert.equal(read().MINDFLOW_TOKEN,undefined)
  assert.equal(install().status,0)
  assert.deepEqual(JSON.parse(read()[key]),JSON.parse(grant))
  const before=fs.readFileSync(plist)
  for (const value of ['bad',JSON.stringify({demo:home}),JSON.stringify({demo:'relative'})]) {
    const result=install({[key]:value})
    assert.notEqual(result.status,0)
    assert.ok(!(result.stdout+result.stderr).includes(home))
    assert.ok(fs.readFileSync(plist).equals(before))
  }
  assert.equal(install({[key]:''}).status,0)
  assert.equal(read()[key],undefined)
  assert.equal(install({[key]:grant}).status,0)
  fs.writeFileSync(plist,fs.readFileSync(plist,'utf8').replace('local.context-dock.dashboard','other.job'))
  assert.equal(install().status,0)
  assert.equal(read()[key],undefined)
})

test('native Dashboard reinstall preserves its vault and default Worker without inheriting Orca CLI',t=>{
  const {grant,install,read,home}=sandbox(t)
  assert.equal(install({MINDFLOW_NATIVE_ONLY:'1',CONTEXT_DOCK_VAULT:home,ORCA_CLI_COMMAND:'unused'}).status,0)
  assert.equal(install({MINDFLOW_WORKER_PROJECTS:grant}).status,0)
  const env=read()
  assert.equal(env.MINDFLOW_NATIVE_ONLY,'1')
  assert.equal(env.MINDFLOW_DEFAULT_WORKER,'macbook-pro')
  assert.equal(env.CONTEXT_DOCK_VAULT,home)
  assert.equal(env.ORCA_CLI_COMMAND,undefined)
  assert.deepEqual(JSON.parse(env.MINDFLOW_WORKER_PROJECTS),JSON.parse(grant))
})
