import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'

function write(dir,file,text) {
  fs.mkdirSync(path.dirname(path.join(dir,file)),{recursive:true})
  fs.writeFileSync(path.join(dir,file),text)
}

async function fixture(t) {
  const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'client 本地 ')))
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}))
  const repo=path.join(tmp,'install'),upstream=path.join(tmp,'upstream')
  const src='context-dock-plugin/src/'
  const env={HOME:tmp,PATH:process.env.PATH,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file'}
  const git=(...args)=>execFileSync('git',['-c','user.name=Test','-c','user.email=test@localhost',...args],{cwd:repo,env,encoding:'utf8',stdio:'pipe'}).trim()
  for (const name of ['client-git','client-engine','client-verify']) {
    const file=src+name+'.mjs'
    write(repo,file,fs.readFileSync(new URL('../'+file,import.meta.url)))
  }
  write(repo,'mindflow-ui/a.js','original')
  write(repo,'.gitignore','ContextVault/\n*.log\ncontext-dock-plugin/orca-plugin.json\n')
  write(repo,src+'editor.html','original')
  write(repo,'scripts/build-mindflow.mjs',`import fs from 'node:fs'
if (process.env.ORCA_AGENT_SESSION_ID||process.env.GITHUB_TOKEN||fs.existsSync('.git')) throw Error('not isolated')
fs.writeFileSync('context-dock-plugin/src/editor.html',fs.readFileSync('mindflow-ui/a.js'))
`)
  write(repo,'tests/good.test.mjs',"if(!process.env.CONTEXT_DOCK_VAULT)throw Error('missing isolated vault')")
  write(repo,'tests/client-integration.test.mjs',"throw Error('recursive verification')")
  git('init','-q','-b','main')
  git('add','.')
  git('commit','-qm','base')
  git('clone','-q',repo,upstream)
  git('remote','add','origin','https://github.com/100days-YongLin/context-dock.git')
  git('update-ref','refs/remotes/origin/main','HEAD')
  const {clientEngine:e}=await import(pathToFileURL(path.join(repo,src+'client-engine.mjs')))
  const {gitEnv,initializePersonal,meta}=await import(pathToFileURL(path.join(repo,src+'client-git.mjs')))
  // No external transport. Only the simulated fetch may reach our local fixture.
  write(tmp,'bin/git',`#!/bin/bash
set -eu
for arg in "$@"; do
  case "$arg" in
    push) exit 91 ;;
    read-tree) if [[ -e "$HOME/fail-checkout" && " $* " == *" -m -u "* ]]; then exit 93; fi ;;
    fetch) exec /usr/bin/git fetch --no-tags "$HOME/upstream" refs/heads/main:refs/remotes/origin/main ;;
  esac
done
exec /usr/bin/git "$@"
`)
  fs.chmodSync(path.join(tmp,'bin/git'),0o700)
  Object.assign(gitEnv,env,{PATH:path.join(tmp,'bin')+':'+env.PATH})
  const remote=(file,text)=>{
    write(upstream,file,text)
    git('-C',upstream,'add','.')
    git('-C',upstream,'commit','-qm','release')
    return git('-C',upstream,'rev-parse','HEAD')
  }
  return {tmp,repo,meta,git,e,initializePersonal,remote}
}

test('official first install creates personal only once, dev and dirty checkouts remain untouched',async t=>{
  const {repo,e,git,initializePersonal}=await fixture(t)
  write(repo,'local.txt','local')
  assert.equal(initializePersonal(),false)
  assert.equal((await e('status')).dirty,true)
  await assert.rejects(e('prepare'),/未提交/)
  fs.unlinkSync(path.join(repo,'local.txt'))
  git('switch','-qc','dev')
  assert.equal(initializePersonal(),false)
  const s=await e('status')
  assert.ok(s.ready&&!s.canApply&&!s.canUpdate)
  const {id,workDir}=await e('prepare',{workDir:'/ignored'})
  write(workDir,'mindflow-ui/a.js','custom')
  assert.match((await e('diff',{id})).diff,/custom/)
  await assert.rejects(e('apply',{id}),/personal/)
  git('switch','-q','main')
  assert.ok(initializePersonal())
  assert.equal(git('branch','--show-current'),'personal')
  assert.equal(initializePersonal(),false)
})

test('verify, stale approval, private apply and one-step undo retain local data',async t=>{
  const {repo,e,git,initializePersonal}=await fixture(t)
  assert.ok(initializePersonal())
  const version=git('rev-parse','HEAD')
  write(repo,'ContextVault/private.md','private')
  const {id,workDir}=await e('prepare')
  assert.equal(fs.existsSync(path.join(workDir,'ContextVault')),false)
  assert.equal(git('-C',workDir,'branch','--show-current'),'custom/'+id)
  write(workDir,'mindflow-ui/a.js','green')
  write(workDir,'mindflow-ui/new.js','feature')
  write(workDir,'scripts/build-mindflow.mjs',fs.readFileSync(path.join(workDir,'scripts/build-mindflow.mjs'),'utf8')+'\n// new.js')
  const result=await e('verify',{id})
  assert.ok(result.passed,result.summary)
  write(workDir,'mindflow-ui/a.js','blue')
  await assert.rejects(e('apply',{id}),/验证/)
  write(workDir,'mindflow-ui/a.js','green')
  const applied=await e('apply',{id})
  assert.equal(applied.previousVersion,version)
  assert.equal(fs.readFileSync(path.join(repo,'context-dock-plugin/src/editor.html'),'utf8'),'green')
  assert.equal(git('status','--porcelain'),'')
  assert.equal((await e('status')).canUndo,true)
  await e('undo')
  assert.equal(git('rev-parse','HEAD'),version)
  assert.equal(fs.readFileSync(path.join(repo,'ContextVault/private.md'),'utf8'),'private')
  await assert.rejects(e('undo'),/没有可撤回/)
})

test('upgrade pins official version, retains personal commits, rolls back and isolates conflicts',async t=>{
  const {tmp,repo,e,git,initializePersonal,remote}=await fixture(t)
  assert.ok(initializePersonal())
  write(repo,'mindflow-ui/a.js','private')
  git('commit','-qam','personal')
  const prev=git('rev-parse','HEAD')
  const first=remote('.github/ISSUE_TEMPLATE/bug.md','bug report')
  assert.deepEqual(await e('checkUpdate'),{available:true,version:first})
  const version=remote('mindflow-ui/other.js','official')
  await assert.rejects(e('update',{version:first}),/已变化/)
  await e('update',{version})
  assert.equal(git('show','HEAD:mindflow-ui/a.js'),'private')
  assert.equal(git('rev-parse','HEAD^2'),version)
  assert.equal((await e('checkUpdate')).available,false)
  const next=remote('mindflow-ui/other.js','next')
  write(tmp,'fail-checkout','')
  await assert.rejects(e('update',{version:next}),/read-tree/)
  fs.unlinkSync(path.join(tmp,'fail-checkout'))
  assert.equal((await e('status')).canUndo,true)
  assert.equal(git('show','HEAD:mindflow-ui/other.js'),'official')
  await e('undo')
  assert.equal(git('rev-parse','HEAD'),prev)
  const conflict=remote('mindflow-ui/a.js','conflicting')
  await assert.rejects(e('update',{version:conflict}),/冲突/)
  assert.equal(git('status','--porcelain'),'')
  assert.equal(git('rev-parse','HEAD'),prev)
  git('remote','set-url','origin','https://example.invalid/user/context-dock')
  await assert.rejects(e('checkUpdate'),/官方/)
})

test('rejects concurrent operations, recovers orphan locks and refuses protected paths',async t=>{
  const {e,initializePersonal,meta}=await fixture(t)
  initializePersonal()
  write(meta,'lock',String(process.pid))
  await assert.rejects(e('prepare'),/进行中/)
  write(meta,'lock','2147483647')
  const {id,workDir}=await e('prepare')
  await assert.rejects(e('diff',{id:'../bad'}),/无效/)
  write(workDir,'.env','blocked')
  await assert.rejects(e('diff',{id}),/保护/)
  fs.unlinkSync(path.join(workDir,'.env'))
  write(workDir,'mindflow-ui/a.js','const api_key="a-fake-test-value"')
  await assert.rejects(e('diff',{id}),/凭据/)
  fs.symlinkSync('a.js',path.join(workDir,'mindflow-ui/link.js'))
  await assert.rejects(e('diff',{id}),/普通源码/)
  fs.unlinkSync(path.join(workDir,'mindflow-ui/link.js'))
  write(workDir,'mindflow-ui/a.js','valid')
  write(workDir,'tests/good.test.mjs','throw Error("blocked")')
  assert.equal((await e('verify',{id})).passed,false)
  await assert.rejects(e('apply',{id}),/验证/)
})
