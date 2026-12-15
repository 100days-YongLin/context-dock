import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {execFileSync} from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import {setTimeout as delay} from 'node:timers/promises'

test('local scheduler launches on the selected project, reads a receipt and hands off the result',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-local-')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  process.env.CONTEXT_DOCK_VAULT=dir
  process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
  process.env.ORCA_CLI_COMMAND=path.join(dir,'orca')
  fs.writeFileSync(process.env.ORCA_CLI_COMMAND,`#!/usr/bin/env node
const fs=require('fs')
const [group,op,...args]=process.argv.slice(2)
let result={}
const file=__dirname+'/prompt'
if(group==='repo') result={repos:[{id:'repo',path:__dirname}]}
if(op==='launch') {
  fs.writeFileSync(file,args[args.indexOf('--prompt')+1])
  result={orcaSessionId:'session'}
}
if(group==='agent' && op==='list' && fs.existsSync(file)){
  const marker=fs.readFileSync(file,'utf8').match(/MF_[a-f0-9]+ PASS/)?.[0]
  result={agents:[{orcaSessionId:'session',state:'done',lastAssistantMessage:'完成交付\\n'+marker}]}
}
console.log(JSON.stringify(result))`,{mode:0o700})
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({activePageId:'p',pages:[
    {id:'p',title:'项目',workDir:dir,nodes:[{id:'node',host:'local',title:'新子任务'},{id:'image',host:'local',title:'截图',prompt:'旧指令'}]}]}))
  // Keep macOS first execution of the new stub outside the runtime CLI deadlines.
  execFileSync(process.env.ORCA_CLI_COMMAND,['--version'],{timeout:30000})
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  const plan=input=>dispatchHubAction('mindflow.plan',input)
  const draft=await plan({op:'save',pageId:'p',nodeId:'node',plan:{title:'交付',goal:'任务',mode:'auto',
    steps:[{kind:'task',title:'执行',id:'s',dir,host:'local',model:'codex::gpt-6-sol'}]}})
  assert.equal(draft.nodeId,'node')
  await plan({op:'start',id:draft.id,rev:draft.rev})
  for(let i=0;i<80;i++){
    if ((await plan({op:'get',id:draft.id})).state==='done') break
    await delay(100)
  }
  const snap=await dispatchHubAction('mindflow.mutate',{op:'addNode',pageId:'p',parentId:'node'})
  assert.equal(snap.plans[0].state,'done')
  assert.equal(snap.pages[0].nodes.at(-1).inputs[0].content,'完成交付')
  const dataUrl='data:image/png;base64,iVBORw0KGgo='
  const ids={pageId:'p',nodeId:'image'}
  await dispatchHubAction('mindflow.runNode',{...ids,images:[{dataUrl}]})
  const prompt=fs.readFileSync(path.join(dir,'prompt'),'utf8')
  assert.match(prompt,/请查看附图。/)
  assert.doesNotMatch(prompt,/旧指令/)
  const file=prompt.split('] ').at(-1)
  assert.equal(path.dirname(file),path.join(dir,'attachments'))
  assert.equal((await dispatchHubAction('mindflow.readImage',{...ids,path:file})).dataUrl,dataUrl)
  assert.doesNotMatch(fs.readFileSync(path.join(dir,'mindflow.json'),'utf8'),/base64|mindflow-paste/)
})
