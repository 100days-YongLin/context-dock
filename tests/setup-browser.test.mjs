import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {allowed,browserEnv,privateDir,version} from '../scripts/browser-mcp.mjs'

const script=fileURLToPath(new URL('../scripts/setup-browser.mjs',import.meta.url))
const call=(name,args={})=>allowed({jsonrpc:'2.0',method:'tools/call',params:{name,arguments:args}})

test('dedicated browser rejects code execution, inherited endpoints and file access',()=>{
  assert.ok(call('browser_close'))
  assert.ok(call('browser_navigate',{url:'http://127.0.0.1:1234/'}))
  for (const url of ['file:///tmp/a','javascript:alert(1)','data:text/html,test','https://example@test.invalid']) {
    assert.ok(!call('browser_navigate',{url}))
  }
  for (const name of ['browser_run_code_unsafe','browser_evaluate','browser_file_upload','browser_install','browser_cookie_list','browser_get_config']) {
    assert.ok(!call(name))
  }
  assert.ok(!call('browser_snapshot',{filename:'output.json'}))
  assert.ok(!allowed([{method:'tools/call'}]))
  assert.deepEqual(Object.keys(browserEnv('/base','/base/session')).sort(),['HOME','LANG','PATH','PLAYWRIGHT_BROWSERS_PATH','TMPDIR'])
})

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'browser test ')))
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}))
  const base=path.join(home,'.local/share/mindflow-browser/v'+version)
  const executable=(name,body)=>fs.writeFileSync(path.join(home,name),'#!'+process.execPath+'\nconst fs=require("node:fs")\n'+body,{mode:0o700})
  executable('codex',`
    const [kind,op,name,sep,command,...args]=process.argv.slice(2)
    if (kind!=='mcp'||name!=='mindflow_browser') process.exit(2)
    if (op==='get') {
      if (!fs.existsSync('registration')) { console.error("No MCP server named 'mindflow_browser'");process.exit(1) }
      console.log(fs.readFileSync('registration','utf8'))
    } else if(op==='add' && sep==='--') {
      fs.writeFileSync('registration',JSON.stringify({enabled:true,transport:{command,args}}),{flag:'wx'})
    } else if(op==='remove') fs.unlinkSync('registration')
    else process.exit(3)
  `)
  executable('npm',`
    const args=process.argv.slice(2)
    if(args[0]!=='install'||args[1]!=='--prefix'||args[2]!==process.cwd()||!args.includes('--ignore-scripts')||
       !args.includes('@playwright/mcp@${version}')||!fs.existsSync('package.json')) process.exit(1)
    fs.mkdirSync('node_modules/@playwright/mcp',{recursive:true})
    fs.writeFileSync('node_modules/@playwright/mcp/package.json','{"version":"${version}"}')
    fs.mkdirSync('node_modules/playwright',{recursive:true})
    fs.writeFileSync('node_modules/playwright/cli.js',"const fs=require('node:fs');fs.mkdirSync('browsers/chromium-1',{recursive:true});fs.writeFileSync('browsers/chromium-1/INSTALLATION_COMPLETE','')")
  `)
  const run=(...args)=>spawnSync(process.execPath,[script,...args],{cwd:home,encoding:'utf8',env:{HOME:home,PATH:home}})
  return {home,base,run}
}

test('private prefix protects ancestor npm project, registration is repeatable and removable',t=>{
  const {home,base,run}=fixture(t)
  const pkg=path.join(home,'package.json')
  fs.writeFileSync(pkg,'{"private":true}')
  assert.equal(run('--check').status,1)
  assert.equal(fs.existsSync(base),false)
  for (const args of [[],[],['--check']]) {
    const r=run(...args)
    assert.equal(r.status,0,r.stderr)
  }
  assert.equal(fs.readFileSync(pkg,'utf8'),'{"private":true}')
  assert.equal(fs.existsSync(path.join(home,'node_modules')),false)
  const {transport}=JSON.parse(fs.readFileSync(path.join(home,'registration')))
  assert.deepEqual(transport.args,[path.join(base,'browser-mcp.mjs'),'--serve'])
  assert.equal(fs.statSync(base).mode&0o777,0o700)
  assert.equal(run('--login').status,1)
  assert.equal(run('--remove').status,0)
  assert.ok(!fs.existsSync(path.join(home,'registration')))
  assert.ok(fs.existsSync(base))
})

test('refuse conflicting registrations and shared or symlinked browser directories',t=>{
  const {home,run}=fixture(t)
  const file=path.join(home,'registration')
  const old=JSON.stringify({enabled:true,transport:{command:'other',args:[]}})
  fs.writeFileSync(file,old)
  for (const args of [[],['--remove'],['--cdp-endpoint']]) assert.equal(run(...args).status,1)
  assert.equal(fs.readFileSync(file,'utf8'),old)
  const dir=path.join(home,'dir')
  privateDir(dir)
  fs.symlinkSync(dir,path.join(home,'alias'))
  assert.throws(()=>privateDir(path.join(home,'alias')),/0700/)
  fs.chmodSync(dir,0o755)
  assert.throws(()=>privateDir(dir),/0700/)
})
