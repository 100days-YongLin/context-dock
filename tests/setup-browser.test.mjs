import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawn,spawnSync} from 'node:child_process'
import {once} from 'node:events'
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

// Written into the isolated fake npm project. Never import a real browser.
function fakePlaywright() {
  const fs=require('node:fs')
  const exe=()=>process.env.PLAYWRIGHT_BROWSERS_PATH+'/chromium-1/fake'
  exports.chromium={executablePath:exe,async launchPersistentContext(profile,options){
    if (!profile.endsWith('/session/profile') || options.headless!==false || options.viewport!==null || !options.chromiumSandbox ||
        process.env.PLAYWRIGHT_MCP_CDP_ENDPOINT || options.args.some(a=>a.includes('://'))) throw Error('unsafe')
    fs.appendFileSync('login-events','open\n')
    return {pages:()=>[{isClosed:()=>false,url:()=>fs.existsSync('unexpected')?'unexpected':'about:blank'}],
      async close(){fs.appendFileSync('login-events','cleanup\n')},
      async waitForEvent(event,{timeout}) {
        if(event!=='close'||timeout!==0) throw Error('wrong event')
        while (!fs.existsSync('closed')) await new Promise(r=>setTimeout(r,25))
        fs.appendFileSync('login-events','closed\n')
      }}
  }}
}

function fakeInstall() {
  const fs=require('node:fs')
  fs.appendFileSync('installs','browser\n')
  fs.mkdirSync('browsers/chromium-1',{recursive:true})
  fs.writeFileSync('browsers/chromium-1/INSTALLATION_COMPLETE','')
  fs.writeFileSync('browsers/chromium-1/fake','fixture',{mode:0o700})
}

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'browser test ')))
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}))
  const base=path.join(home,'.local/share/mindflow-browser/v'+version)
  fs.mkdirSync(path.join(home,'scripts'))
  fs.mkdirSync(path.join(home,'mindflow-hub'))
  const resolver='mindflow-hub/direct-codex-path.mjs'
  fs.copyFileSync(new URL('../'+resolver,import.meta.url),path.join(home,resolver))
  const entry=path.join(home,'scripts/setup-browser.mjs')
  fs.copyFileSync(script,entry)
  fs.copyFileSync(path.join(path.dirname(script),'browser-mcp.mjs'),path.join(home,'scripts/browser-mcp.mjs'))
  fs.writeFileSync(path.join(home,'scripts/browser-doctor.mjs'),`
    import fs from 'node:fs'
    export async function doctor(launcher,{quiet}) {
      fs.appendFileSync('diagnostics','doctor\\n')
      if (fs.existsSync('fail')) throw Error('mock failure')
      if (!quiet) console.log('manual')
    }`)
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
    fs.appendFileSync(process.env.HOME+'/installs','npm\\n')
    fs.writeFileSync('node_modules/@playwright/mcp/cli.js','')
    fs.mkdirSync('node_modules/playwright-core/lib',{recursive:true})
    fs.writeFileSync('node_modules/playwright-core/lib/coreBundle.js','')
    fs.writeFileSync('node_modules/playwright-core/browsers.json','{}')
    fs.writeFileSync('node_modules/playwright/index.js',${JSON.stringify('('+fakePlaywright.toString()+')()')})
    fs.writeFileSync('node_modules/playwright/cli.js',${JSON.stringify('('+fakeInstall.toString()+')()')})
  `)
  const opts={cwd:home,encoding:'utf8',timeout:15000,env:{HOME:home,PATH:home,PLAYWRIGHT_MCP_CDP_ENDPOINT:'forbidden'}}
  const run=(...args)=>spawnSync(process.execPath,[entry,...args],opts)
  const start=mode=>spawn(process.execPath,[entry,mode],opts)
  return {home,base,run,start}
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

test('ensure caches success only, repairs missing components independently and never adopts a parent',t=>{
  const {home,base,run}=fixture(t)
  const read=file=>fs.readFileSync(path.join(base,file),'utf8')
  const ensure=registered=>{
    const r=run('--ensure')
    assert.equal(r.status,0,r.stderr)
    assert.equal(r.stdout,JSON.stringify({ready:true,registeredNow:registered})+'\n')
  }
  fs.writeFileSync(path.join(home,'fail'),'')
  assert.equal(run('--ensure').status,1)
  assert.ok(!fs.existsSync(path.join(base,'verified.sha256')))
  assert.ok(!fs.existsSync(path.join(home,'registration')))
  fs.unlinkSync(path.join(home,'fail'))
  ensure(true)
  ensure(false)
  const counts=()=>fs.readFileSync(path.join(home,'diagnostics'),'utf8').trim().split('\n').length
  assert.equal(counts(),2)
  fs.appendFileSync(path.join(home,'scripts/browser-mcp.mjs'),'\n// new launcher')
  ensure(false)
  assert.equal(counts(),3)
  assert.equal(read('installer/installs'),'npm\n')
  assert.equal(read('installs'),'browser\n')
  fs.unlinkSync(path.join(base,'browsers/chromium-1/fake'))
  ensure(false)
  assert.equal(read('installs'),'browser\nbrowser\n')
  fs.unlinkSync(path.join(base,'node_modules/@playwright/mcp/cli.js'))
  ensure(false)
  assert.equal(read('installer/installs'),'npm\nnpm\n')
  assert.equal(read('installs'),'browser\nbrowser\n')
  fs.unlinkSync(path.join(home,'registration'))
  ensure(true)
  assert.equal(run('--doctor').stdout,'manual\n')
  assert.equal(counts(),6)
})

test('cached login refreshes only a known launcher under lock without setup or registration changes',t=>{
  const {home,base,run}=fixture(t)
  assert.equal(run('--ensure').status,0)
  const source=path.join(home,'scripts/browser-mcp.mjs')
  const launcher=path.join(base,'browser-mcp.mjs')
  const registration=path.join(home,'registration')
  const read=file=>fs.readFileSync(file,'utf8')
  const original=read(launcher), registered=read(registration)
  fs.writeFileSync(path.join(base,'closed'),'')
  fs.appendFileSync(source,'\n// launcher update')
  const lock=path.join(path.dirname(base),'setup.lock')
  fs.symlinkSync(String(process.pid),lock)
  assert.match(run('--dashboard-login').stderr,/正在准备或登录/)
  fs.unlinkSync(lock)
  assert.equal(run('--check').status,1)
  assert.equal(run('--doctor').status,1)
  assert.equal(read(launcher),original)
  const refresh=()=>{
    const before=fs.statSync(launcher).ino
    const r=run('--dashboard-login')
    assert.equal(r.status,0,r.stderr)
    assert.equal(r.stdout,'LOGIN_READY\n')
    assert.notEqual(fs.statSync(launcher).ino,before)
    assert.equal(read(launcher),read(source))
  }
  refresh()
  // Upgrade from the shipped launcher even when the verifier itself changed.
  fs.writeFileSync(launcher,original.replace('viewport:null,',''))
  fs.writeFileSync(path.join(base,'verified.sha256'),'previous verifier')
  refresh()
  assert.equal(read(registration),registered)
  assert.equal(read(path.join(home,'diagnostics')),'doctor\n')
  assert.equal(read(path.join(base,'installer/installs')),'npm\n')
  assert.equal(read(path.join(base,'installs')),'browser\n')
})

test('login preserves custom launchers and registrations and never repairs dependencies',t=>{
  const {home,base,run}=fixture(t)
  assert.equal(run('--ensure').status,0)
  fs.writeFileSync(path.join(base,'closed'),'')
  const launcher=path.join(base,'browser-mcp.mjs')
  const registration=path.join(home,'registration')
  const original=fs.readFileSync(launcher,'utf8'), registered=fs.readFileSync(registration)
  fs.appendFileSync(path.join(home,'scripts/browser-mcp.mjs'),'\n// update')
  const refuse=expected=>{
    assert.equal(run('--dashboard-login').status,1)
    assert.equal(fs.readFileSync(launcher,'utf8'),expected)
    assert.ok(!fs.existsSync(path.join(base,'login-events')))
  }
  fs.writeFileSync(registration,'{"enabled":false}')
  refuse(original)
  assert.equal(fs.readFileSync(registration,'utf8'),'{"enabled":false}')
  fs.unlinkSync(registration)
  refuse(original)
  assert.ok(!fs.existsSync(registration))
  fs.writeFileSync(registration,registered)
  fs.writeFileSync(launcher,'// custom')
  refuse('// custom')
  const other=path.join(home,'other')
  fs.renameSync(launcher,other)
  fs.symlinkSync(other,launcher)
  refuse('// custom')
  assert.ok(fs.lstatSync(launcher).isSymbolicLink())
  fs.unlinkSync(launcher)
  fs.writeFileSync(launcher,original)
  const exe=path.join(base,'browsers/chromium-1/fake')
  fs.unlinkSync(exe)
  refuse(original)
  assert.ok(!fs.existsSync(exe))
})

test('dashboard login confirms only its own blank page, waits for close and excludes concurrent calls',async t=>{
  const {base,run,start}=fixture(t)
  assert.equal(run('--ensure').status,0)
  assert.equal(run('--dashboard-login','https://example.invalid').status,1)
  const child=start('--dashboard-login')
  const closed=once(child,'close')
  t.after(()=>{if(child.exitCode===null) child.kill()})
  const [data]=await Promise.race([once(child.stdout,'data'),closed.then(()=>{throw Error('early exit')})])
  assert.equal(String(data),'LOGIN_READY\n')
  assert.equal(child.exitCode,null)
  assert.match(run('--dashboard-login').stderr,/正在准备或登录/)
  fs.writeFileSync(path.join(base,'closed'),'')
  assert.equal((await closed)[0],0)
  assert.equal(fs.readFileSync(path.join(base,'login-events'),'utf8'),'open\nclosed\n')
  const lock=path.join(base,'session/profile/SingletonLock')
  fs.symlinkSync('host-'+process.pid,lock)
  const r=run('--dashboard-login')
  assert.equal(r.status,1)
  assert.equal(r.stdout,'')
  assert.match(r.stderr,/占用/)
  fs.unlinkSync(lock)
  fs.writeFileSync(path.join(base,'unexpected'),'')
  const unexpected=run('--dashboard-login')
  assert.equal(unexpected.status,1)
  assert.equal(unexpected.stdout,'')
  assert.match(fs.readFileSync(path.join(base,'login-events'),'utf8'),/cleanup/)
})

test('Dashboard PATH prefers listed user Codex and stale setup lock recovers without replacing other versions',t=>{
  const {home,base}=fixture(t)
  const userBin=path.join(home,'.npm-global/bin')
  fs.mkdirSync(userBin,{recursive:true})
  fs.renameSync(path.join(home,'codex'),path.join(userBin,'codex'))
  for (const [prefix,version] of [['old','0.117.0'],['.npm-global','0.177.4']]) {
    const pkg=path.join(home,prefix,'lib/node_modules/@openai/codex')
    const entry=path.join(pkg,'bin/codex.js'),bin=path.join(home,prefix,'bin/codex')
    fs.mkdirSync(path.dirname(entry),{recursive:true})
    fs.mkdirSync(path.dirname(bin),{recursive:true})
    fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({name:'@openai/codex',version,bin:{codex:'bin/codex.js'}}))
    if (prefix==='old') fs.writeFileSync(entry,'#!/bin/sh\nexit 9\n',{mode:0o700})
    else fs.renameSync(bin,entry)
    fs.symlinkSync(entry,bin)
  }
  const run=()=>spawnSync(process.execPath,[path.join(home,'scripts/setup-browser.mjs'),'--ensure'],
    {cwd:home,encoding:'utf8',timeout:15000,env:{HOME:home,PATH:[path.join(home,'old/bin'),home,userBin].join(path.delimiter)}})
  privateDir(path.dirname(base))
  fs.symlinkSync('2147483647',path.join(path.dirname(base),'setup.lock'))
  const first=run()
  assert.equal(first.status,0,first.stderr)
  const pkg=path.join(base,'node_modules/@playwright/mcp/package.json')
  const other='{"version":"custom"}'
  fs.writeFileSync(pkg,other)
  assert.match(run().stderr,/其他版本/)
  assert.equal(fs.readFileSync(pkg,'utf8'),other)
})
