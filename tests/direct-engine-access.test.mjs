import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {runProvider} from '../mindflow-hub/direct-provider.mjs'

const fake=String.raw`
const codex=process.argv[2]==='app-server'
const log=value=>require('node:fs').appendFileSync('calls',JSON.stringify(value)+'\n')
log({args:process.argv.slice(2)})
const send=value=>console.log(JSON.stringify(value))
const threadId='session',turnId='turn',sessionId=threadId
const turn={id:turnId,status:'inProgress'}
const options=['allow_always','allow_once','reject_once'].map(kind=>({kind,optionId:kind}))
const requests=codex?[
  ['item/commandExecution/requestApproval',{command:'fixture'}],
  ['item/fileChange/requestApproval',{itemId:'file'}],
  ['item/permissions/requestApproval',{permissions:{network:{enabled:true}}}],
  ['item/commandExecution/requestApproval',{command:'fixture',availableDecisions:['acceptForSession','decline']}],
  ['item/fileChange/requestApproval',{itemId:'file',grantRoot:'/fixture'}],
  ['item/commandExecution/requestApproval',{command:'fixture',threadId:'other'}],
  ['item/commandExecution/requestApproval',{command:'fixture',turnId:'other'}],
  ['item/tool/requestUserInput',{questions:[{id:'q',question:'Choose',options:[{label:'Blue'},{label:'Red'}]}]}],
  ['mcpServer/elicitation/request',{}],
  ['account/chatgptAuthTokens/refresh',{}],
  ['item/permissions/requestApproval',{permissions:{oauth:{grant:true}}}],
  ['item/commandExecution/requestApproval',{command:'  '}]
]:[
  ['session/request_permission',{toolCall:{toolCallId:'a',kind:'execute',title:'Tool'},options}],
  ['session/request_permission',{toolCall:{toolCallId:'a',kind:'execute'},sessionId:'other',options}],
  ['session/request_permission',{toolCall:{toolCallId:'b',kind:'other',title:'Choose'},options}],
  ['session/request_permission',{toolCall:{toolCallId:'c',kind:'read'},options:options.slice(0,1)}],
  ['authenticate',{}],['mcpServer/elicitation/request',{}],
  ['session/request_permission',{toolCall:{toolCallId:'d',kind:'edit'},options:[...options,options[1]]}]
]
let index=0,promptId
function next(){
  if(index===requests.length){
    if(codex) send({method:'turn/completed',params:{threadId,turn:{...turn,status:'completed'}}})
    else send({id:promptId,result:{stopReason:'end_turn'}})
    return
  }
  const [method,p]=requests[index++]
  send({method,id:100+index,params:{...(codex?{threadId,turnId}:{sessionId}),...p}})
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const data=JSON.parse(line),{method,id}=data
  log(data)
  const reply=result=>send({id,result})
  if (!method) return next()
  if (method==='initialize') return reply({agentCapabilities:{loadSession:true}})
  if (method==='thread/start'||method==='thread/resume') return reply({thread:{id:threadId}})
  if (method==='session/new'||method==='session/load') return reply({sessionId})
  if (method==='turn/start'||method==='session/prompt'){
    promptId=id
    if(codex) reply({turn})
    next()
  }
})
`

for (const agent of ['codex','antigravity']) test(agent+' uses device policy per launch, never job grants',async t=>{
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'fixture-access-')))
  const env={HOME:cwd,PATH:cwd,MINDFLOW_TEST_CODEX:'1',MINDFLOW_ACCESS_MODE:'full'}
  for (const [key,value] of Object.entries(env)) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if (old===undefined) delete process.env[key];else process.env[key]=old})
  }
  t.after(()=>fs.rmSync(cwd,{force:true,recursive:true}))
  assert.equal(os.homedir(),cwd)
  const codex=agent==='codex'
  fs.writeFileSync(path.join(cwd,codex?'codex':'agy'),'#!'+process.execPath+'\n'+fake,{mode:0o700})
  const policy=path.join(cwd,'.mindflow-access-v1')
  fs.mkdirSync(policy,{mode:0o700})
  for (const [local,resume,accessLimit] of [[false,false],[true,true],[true,false],[false,true],
    [true,true,'default'],[false,false,'full']]) {
    const full=local && accessLimit!=='default'
    const questions=[]
    fs.writeFileSync(path.join(policy,'mode.json'),JSON.stringify({version:1,mode:local?'full':'default'})+'\n',{mode:0o600})
    const log=path.join(cwd,'calls')
    fs.writeFileSync(log,'')
    await runProvider({agent,cwd,sid:'fixture',prompt:'test',providerId:resume?'session':'',
      accessLimit,accessMode:full?'default':'full',signal:AbortSignal.timeout(8000),
      onSession:id=>assert.equal(id,'session'),onEvent(){},
      onQuestion:({title,options})=>{questions.push(title);return options[0]}})
    const [launch,...rows]=fs.readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    const replies=rows.filter(r=>!r.method).map(r=>r.result)
    if (codex) {
      const start=rows.find(r=>r.method===(resume?'thread/resume':'thread/start')).params
      assert.equal(start.approvalPolicy,full?'never':'on-request')
      assert.equal(start.sandbox,full?'danger-full-access':undefined)
      assert.equal(start.config.mcp_servers.mindflow_browser.enabled,false)
      assert.equal(replies[0].decision,full?'accept':'decline')
      assert.equal(replies[1].decision,full?'accept':'decline')
      assert.deepEqual(replies[2],{scope:'turn',permissions:full?{network:{enabled:true}}:{}})
      assert.equal(replies[3].decision,'decline')
      assert.equal(replies[4].decision,'decline')
      assert.deepEqual(replies.slice(5,7),[undefined,undefined])
      assert.deepEqual(replies[7],{answers:{q:{answers:['Blue']}}})
      assert.equal(replies[8].action,'decline')
      assert.equal(replies[9],undefined)
      assert.deepEqual(replies[10].permissions,{})
      assert.equal(replies[11].decision,'decline')
      if (full) assert.deepEqual(questions,['Choose'])
    } else {
      assert.deepEqual(launch.args,full?['acp','--stdio','--dangerously-skip-permissions']:['acp','--stdio'])
      assert.equal(replies[0].outcome.optionId,full?'allow_once':'reject_once')
      assert.equal(replies[1].outcome.outcome,'cancelled')
      assert.equal(replies[2].outcome.optionId,'reject_once')
      assert.equal(replies[3].outcome.outcome,'cancelled')
      assert.deepEqual(replies.slice(4,6),[undefined,undefined])
      if (full) assert.equal(replies[6].outcome.outcome,'cancelled')
      if (full) assert.deepEqual(questions,['Choose'])
    }
  }
})
