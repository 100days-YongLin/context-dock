import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'

const promptOverride='【使用 Orca 电脑操控】\n仅供模拟测试'
const ids={pageId:'page',nodeId:'task'}
const pin=(sessionId,host='local')=>({...ids,promptOverride,computerTarget:{sessionId,host}})
const task={id:'task',title:'Test',agent:'codex',host:'local',inputs:[],outputs:[]}
const graph=nodes=>JSON.stringify({activePageId:'page',pages:[{id:'page',nodes}]})
function fixture(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-pin-')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('retired computer requests fail closed while Orca-managed Codex still sends normally',async t=>{
  const dir=fixture(t),bin=path.join(dir,'orca'),env={...process.env}
  t.after(()=>{process.env=env})
  Object.assign(process.env,{CONTEXT_DOCK_VAULT:dir,ORCA_CLI_COMMAND:bin,ORCA_USER_DATA_PATH:dir,
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CODEX_HOME:dir})
  fs.writeFileSync(bin,`#!/bin/sh
echo "$@" >> "$0.calls"
if [ "$1 $2" = "agent send" ]; then echo '{"delivery":"confirmed"}'; else echo '{}'; fi
`,{mode:0o700})
  execFileSync(bin,['--version'],{timeout:30000})
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  const run=input=>dispatchHubAction('mindflow.runNode',input,{clientOnly:true})
  const save=fields=>fs.writeFileSync(path.join(dir,'mindflow.json'),graph([{...task,workDir:dir,...fields}]))
  save({orcaSessionId:'bound'})
  for (const target of ['codex-native','codex-desktop','codex-app']) {
    await assert.rejects(dispatchHubAction('agent.launch',{target}),/只读/)
    await assert.rejects(dispatchHubAction('context.aiPopulate',{agent:target}),/只读/)
  }
  await assert.rejects(dispatchHubAction('mindflow.queue',{...ids,op:'enqueue',text:promptOverride}),/电脑操控/)
  for (const input of [pin(''),pin('other'),pin('bound','mini'),{...ids,promptOverride},
    {...pin('bound'),forceNewLaunch:true},{...pin('bound'),answerQuestion:true}]) {
    await assert.rejects(run(input),/电脑操控/)
  }
  save({orcaSessionId:'bound',host:'env:mini'})
  await assert.rejects(run(pin('bound')),/电脑操控/)
  save({orcaSessionId:'bound',launchedModel:'old',model:'new'})
  await assert.rejects(run(pin('bound')),/电脑操控/)
  assert.equal(fs.readFileSync(bin+'.calls','utf8'),'--version\n')
  for(const fields of [{agent:'codex-native'},{agent:'codex-desktop'},{launchedAgent:'codex-native'},
    {agent:'codex',orcaSessionId:'codex-native:legacy'}]) {
    save({...fields,prompt:'old',messageQueue:[{id:'q_legacy',text:'keep'}]})
    await assert.rejects(run({...ids,promptOverride:'never relay'}),/只读/)
    await dispatchHubAction('mindflow.getSnapshot',{})
    await new Promise(resolve=>setImmediate(resolve))
    const saved=JSON.parse(fs.readFileSync(path.join(dir,'mindflow.json'))).pages[0].nodes[0]
    assert.deepEqual(saved.messageQueue,[{id:'q_legacy',text:'keep'}])
    assert.equal(saved.prompt,'old')
  }
  assert.doesNotMatch(fs.readFileSync(bin+'.calls','utf8'),/agent (launch|send)/)
  save({orcaSessionId:'bound'})
  await run({...ids,promptOverride:'normal reply'})
  const {withDeliveryRule}=await import('../mindflow-hub/prompt-decoder.mjs')
  const expected='agent send orca_session_id:bound '+withDeliveryRule('normal reply')+' --json\n'
  assert.ok(fs.readFileSync(bin+'.calls','utf8').includes(expected), 'send must preserve the bound session, delivery rule and original reply')
  assert.doesNotMatch(fs.readFileSync(bin+'.calls','utf8'),/agent launch|电脑操控/)
})

test('legacy hook is inert even with a valid incoming event',()=>{
  const result=execFileSync(process.execPath,['scripts/codex-hook.mjs'],{input:'{"hook_event_name":"Stop"}'})
  assert.equal(result.length,0)
})
