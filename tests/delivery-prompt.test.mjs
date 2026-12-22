import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {buildHandoff} from '../mindflow-hub/handoff.mjs'
import {workerPrompt,collectRunOutputs} from '../mindflow-hub/context.mjs'
import {formatPromptWithAttachments} from '../mindflow-hub/images.mjs'
import * as hub from '../mindflow-hub/prompt-decoder.mjs'
import * as local from '../context-dock-plugin/src/prompt-decoder.mjs'
import {hubDeliveries} from '../context-dock-plugin/src/mobile-hub-files.mjs'
import {mobileFiles} from '../context-dock-plugin/src/mobile-files.mjs'

const source=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const ui=vm.createContext({})
vm.runInContext(source('vendor/markdown-it'),ui)
vm.runInContext(source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0]+'\n'+source('messages'),ui)

test('delivery contract survives launch and team follow-ups without changing chat or attachments',()=>{
  const rule=hub.deliveryRule()
  for (const term of ['最底部','## 交付文件','[文件名](绝对路径)','子任务','去重','中间文件','省略整个栏目',
    'record_task_output','title','summary','files','当前会话','工作目录','16 MiB','不得使用软硬链接']) assert.ok(rule.includes(term),term)
  const text='继续\n保留【MindFlow 交付约定】字样'
  const input={name:'fixture.txt',path:'/fixture/fixture.txt'}
  for (const decoder of [hub,local,ui]) {
    assert.equal(decoder.deliveryRule(),rule)
    for (const raw of [text,workerPrompt({id:'n',title:'fixture',prompt:text},false,'previous'),
      '【当前节点团队拓扑】\nteam\n\n【当前节点指令】\n'+text]) {
      const wire=hub.withDeliveryRule(formatPromptWithAttachments(raw,[],[input]))
      assert.equal(wire.split(rule).length,2)
      assert.equal(decoder.unpackPrompt(wire),text)
      assert.equal(ui.extractMessageImages(wire).files[0].path,input.path)
    }
    assert.equal(decoder.unpackPrompt(rule.slice(0,35)+'\n\n'+text),rule.slice(0,35)+'\n\n'+text)
    assert.equal(decoder.unpackPrompt(rule+'\r\n\r\n'+text),text)
  }
  const template=rule.match(/格式为 (.*?)，/)[1]
  const link=href=>template.replace('文件名','报告').replace('绝对路径',href)
  const textLinks=['/fixture/a%20%28b%29.pdf','/fixture/报告.md','/outside.txt','/fixture/input.txt']
    .map(link).join('\n')
  const reply='## 交付文件\n'+textLinks
  const html=ui.formatMessageBodyHtml(reply)
  const chat={state:'done',orcaSessionId:'sid',entries:[{role:'user',ordinal:1,text:'生成'},
    {role:'assistant',ordinal:2,text:reply}]}
  const node={id:'task',sessionHost:'worker',orcaSessionId:'sid',liveState:'done',inputs:[{filePath:'/fixture/input.txt'}]}
  const listed=hubDeliveries({id:'p',workDir:'/fixture'},node,chat,{hash:'fixture'})
  assert.deepEqual(listed.map(f=>f.name),['a (b).pdf','报告.md'])
  assert.match(html,/data-file-link="\/fixture\/a \(b\).pdf"/)
})

test('repeated handoffs preserve earlier messages without embedding the delivery contract',async()=>{
  const node={orcaSessionId:'old',title:'fixture',agent:'codex'}
  const relay=text=>buildHandoff(node,null,'',async()=>({orcaSessionId:'old',state:'done',
    entries:[{role:'user',text:hub.withDeliveryRule(text)}]}))
  const first=await relay('first')
  const second=await relay(workerPrompt({...node,prompt:'second'},true,first))
  assert.deepEqual(JSON.parse(second.split('【MindFlow 对话接力】\n')[1]).entries,
    [{role:'user',text:'first'},{role:'user',text:'second'}])
})

test('MCP default archive identity yields phone-eligible files only for the owning session and root',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-contract-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const vault=path.join(home,'vault'),workDir=path.join(home,'project')
  fs.mkdirSync(workDir)
  const sid='00000000-0000-8000-8000-000000000001',owner='structured-agent-session-'+sid
  const env={HOME:home,TMPDIR:home,PATH:'',MINDFLOW_NATIVE_ONLY:'1',MINDFLOW_STANDALONE:'1',
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_AGENT:'codex',CONTEXT_DOCK_SESSION_ID:sid,
    CONTEXT_DOCK_WORKDIR:workDir,CONTEXT_DOCK_TAB_ID:owner,CONTEXT_DOCK_VAULT:vault}
  const files=[path.join(workDir,'a (b).txt'),path.join(workDir,'报告.md'),path.join(home,'outside.txt')]
  for (const file of files) fs.writeFileSync(file,'fixture')
  const request={jsonrpc:'2.0',id:1,method:'tools/call'}
  const src=new URL('../context-dock-plugin/src/',import.meta.url)
  const options={env,cwd:workDir,timeout:10000,encoding:'utf8'}
  const call=(name,args,environment=env)=>JSON.parse(execFileSync(process.execPath,
    [fileURLToPath(new URL('mcp-server.mjs',src))],{...options,env:environment,
      input:JSON.stringify({...request,params:{name,arguments:args}})+'\n'}))
  const core=JSON.stringify(new URL('vault-core.mjs',src).href)
  execFileSync(process.execPath,['--input-type=module','-e','import {createNode} from '+core+
    ';createNode(process.env.CONTEXT_DOCK_VAULT,{title:"Project"})'],options)
  const nodeId='Project'
  const context=call('get_active_context',{nodeId}).result.content[0].text
  assert.match(context,/当前焦点项目节点: \*\*Project/)
  const archive=args=>call('record_task_output',{title:'Fixture',summary:'ready',files,...args})
  assert.match(archive({files:[files[0]]}).result.content[0].text,new RegExp('session/'+owner))
  assert.match(archive({nodeId,title:'Explicit',files:files.slice(1)}).result.content[0].text,new RegExp('session/'+owner))
  assert.doesNotMatch(context,/nodeId: "Project"/)
  assert.match(context,/省略.*nodeId/)
  const conflict=archive({nodeId:'session/structured-agent-session-00000000-0000-8000-8000-000000000002'})
  assert.ok(conflict.error || conflict.result?.isError)
  const projectOutputs=path.join(vault,'projects',nodeId,'outputs')
  assert.deepEqual(fs.readdirSync(projectOutputs),[])
  const orcaSid='00000000-0000-4000-8000-000000000003'
  const unbound={HOME:home,TMPDIR:home,PATH:'',CONTEXT_DOCK_VAULT:vault,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    ORCA_CLI_COMMAND:path.join(home,'absent'),ORCA_USER_DATA_PATH:home}
  const orca={...unbound,ORCA_AGENT_SESSION_ID:orcaSid,CONTEXT_DOCK_TAB_ID:owner}
  const args={nodeId,title:'Orca',summary:'ready',files:[files[0]]}
  const assigned=call('record_task_output',args,orca)
  assert.match(assigned.result.content[0].text,new RegExp('session/structured-agent-session-'+orcaSid))
  const wrong=call('record_task_output',{...args,nodeId:'session/'+owner},orca)
  assert.ok(wrong.error || wrong.result?.isError)
  assert.deepEqual(fs.readdirSync(projectOutputs),[])
  const legacy=call('record_task_output',args,unbound)
  assert.match(legacy.result.content[0].text,/节点「Project」/)
  assert.equal(fs.readdirSync(projectOutputs).length,1)
  const read='import {getFullSnapshot} from '+core+
    ';console.log(JSON.stringify(getFullSnapshot().nodes.find(n=>n.id==="session/'+owner+'").outputs))'
  const runs=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',read],options))
  const node={id:'task',orcaSessionId:sid,sessionHost:'local',outputs:collectRunOutputs(runs)}
  const list=async()=> (await mobileFiles({id:'p',workDir},node,{vault,token:'fake'},{hash:'fixture'})).files
  assert.deepEqual((await list()).map(f=>f.name).sort(),['a (b).txt','报告.md'])
  node.inputs=[{filePath:files[0]}]
  assert.deepEqual((await list()).map(f=>f.name),['报告.md'])
  node.orcaSessionId='other'
  assert.deepEqual(await list(),[])
})
