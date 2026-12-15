import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {workerPrompt} from '../mindflow-hub/context.mjs'
import {formatPromptWithAttachments} from '../mindflow-hub/images.mjs'

function section(file,start,end) {
  const src=readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
  return src.slice(src.indexOf(start),src.indexOf(end))
}
const source=[
  section('tasks','  function canOpenDesktop','  function spawnChildBranch'),
  section('canvas','  function findModelMeta','  function renderChrome'),
  section('messages','  function extractMessageFiles','  const markdown'),
  readFileSync(new URL('../mindflow-ui/desktop.js',import.meta.url),'utf8'),
  section('navigation','  function relayTargetHost','  function queueNextMessage'),
  section('chat','  function nativeDesktopRecovery','  async function recoverFailedTurn')
].join('\n')
const unavailable='The browser access host is unavailable'
function fixture(message=unavailable) {
  const node={id:'n',agent:'codex-native',host:'local',orcaSessionId:'sid',liveState:'done'}
  const page={id:'p',nodes:[node]}
  const history={state:'done',nativeTurn:'t',orcaSessionId:'sid',entries:[
    {role:'user',text:'旧指令'},{role:'assistant',text:'OK'},
    {role:'user',ordinal:3,text:'打开浏览器'},{role:'assistant',text:message}
  ]}
  const button={},calls=[]
  const box={dataset:{stream:JSON.stringify(['p','n','local','sid',null])},history,contains:b=>b===button}
  const ui={inspectorOpen:true,inspectorNodeId:'n',busyNodes:new Set(),snap:{pages:[page],hubMode:'local',
    catalog:{models:[{value:'codex::real',label:'Codex · GPT-Real',efforts:['high']}]}}}
  const ctx=vm.createContext({activePage:()=>page,ui,byId:()=>box,stripLeadingEmoji:String,
    location:{hostname:'localhost',protocol:'http:'},esc:String,draftKey:id=>id,isOrcaFrame:false,showToast(){},getNodeOptimisticSends:()=>[],
    requestHub:async(name,p)=>calls.push([name,{...p}]),copyText:async text=>{calls.push(['copy',text]);return true}})
  vm.runInContext(source,ctx)
  return {ctx,node,ui,history,box,button,calls}
}

test('native model marks CLI, hides desktop placeholder and keeps model metadata',()=>{
  const {ctx}=fixture()
  for(const model of ['', 'desktop']) assert.equal(ctx.findModelMeta('codex-native',model).cleanLabel,'Codex CLI')
  assert.equal(ctx.findModelMeta('codex-native','real').cleanLabel,'Codex CLI · GPT-Real')
  assert.equal(ctx.findModelMeta('codex-native','real').efforts[0],'high')
  assert.equal(ctx.findModelMeta('codex-native','gpt-other').cleanLabel,'Codex CLI · gpt-other')
  assert.equal(ctx.findModelMeta('codex','real').cleanLabel,'Codex · GPT-Real')
})

for (const message of [unavailable,'browser access host unavailable','Computer Use was not approved']) {
  test('single CLI diagnostic offers explicit clean-text recovery: '+message,async()=>{
    const {ctx,box,history,button,calls}=fixture(message)
    history.entries[2].text=formatPromptWithAttachments(workerPrompt({title:'测试',id:'n',prompt:'打开浏览器',teamRoster:'【当前节点团队拓扑】\n内部记录\n\n'},false),
      [{name:'图.png',path:'/tmp/test.png'}],[{name:'文件.txt',path:'/tmp/test.txt'}])
    assert.match(ctx.desktopRecoveryHtml(box),/复制指令并打开原桌面会话/)
    assert.deepEqual(calls,[])
    await ctx.recoverInDesktop(button)
    assert.deepEqual(calls,[['copy','打开浏览器'],['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:'sid'}]])
  })
}

test('done assistant reply with both CLI diagnostics offers one recovery and pins the original thread',async()=>{
  const f=fixture('Chrome 无法连接。The browser access host is unavailable.\nComputer Use was not approved.')
  assert.equal(f.history.state,'done')
  assert.equal(f.history.entries.at(-1).role,'assistant')
  assert.equal(f.ctx.desktopRecoveryHtml(f.box).match(/data-cli-recover/g)?.length,1)
  const original=f.node.orcaSessionId
  await f.ctx.openDesktopNode('p','n')
  f.node.orcaSessionId='rebound'
  await f.ctx.openDesktopNode('p','n',original)
  await f.ctx.recoverInDesktop(f.button)
  assert.deepEqual(f.calls,[])
  f.node.orcaSessionId=original
  await f.ctx.recoverInDesktop(f.button)
  assert.deepEqual(f.calls,[['copy','打开浏览器'],['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:original}]])
})

test('no recovery on unrelated replies, earlier turns, user quotations, non-native or changed sessions',async()=>{
  for(const mutate of [f=>f.history.entries.push({role:'user',text:unavailable}),
    f=>f.node.agent='codex',f=>f.node.orcaSessionId='new',f=>f.ui.inspectorNodeId='other',
    f=>f.box.stepSid='plan',f=>f.node.liveState='working',f=>f.history.entries[3].text='ok']){
    const f=fixture()
    mutate(f)
    assert.equal(f.ctx.desktopRecoveryHtml(f.box),'')
    await f.ctx.recoverInDesktop(f.button)
    assert.deepEqual(f.calls,[])
  }
})

test('remote, stale and clipboard-failed actions cannot open a desktop thread',async()=>{
  for(const change of [f=>f.ui.snap.hubMode='standalone',f=>f.node.sessionHost='mini',
    f=>f.ctx.location.hostname='remote.invalid',f=>f.ui.snap.remoteUnavailable=true]){
    const f=fixture()
    change(f)
    assert.doesNotMatch(f.ctx.desktopRecoveryHtml(f.box),/data-cli-recover/)
    await f.ctx.recoverInDesktop(f.button)
    assert.deepEqual(f.calls,[])
  }
  for(const change of [f=>{f.node.orcaSessionId='new';return true},f=>{f.history.nativeTurn='next';return true},()=>false]){
    const f=fixture()
    f.ctx.copyText=async()=>change(f)
    await f.ctx.recoverInDesktop(f.button)
    await f.ctx.openDesktopNode('p','n','wrong')
    assert.deepEqual(f.calls,[])
  }
})

test('error detail on a local bridged worker never copies attachment-only or incomplete wrappers',async()=>{
  for (const text of ['请查看附件','【当前节点任务：半截】\n内部内容','请查看附图。','【附件文件】\n不完整']){
    const f=fixture()
    f.ui.snap.hubMode='remote-bridged'
    f.ui.snap.hubConfig={enabled:true,workerId:'mini'}
    f.node.sessionHost='mini'
    f.box.dataset.stream=JSON.stringify(['p','n','mini','sid',null])
    f.history.state=f.node.liveState='failed'
    f.history.entries[2].text=text
    f.history.entries[3]={kind:'error',detail:unavailable}
    assert.match(f.ctx.desktopRecoveryHtml(f.box),/打开原桌面会话/)
    await f.ctx.recoverInDesktop(f.button)
    assert.deepEqual(f.calls,[['mindflow.openDesktop',{pageId:'p',nodeId:'n',expectedSessionId:'sid'}]])
  }
})

test('current browser denial in Chinese and Markdown diagnostics survives a done reply, quotes and resolved incidents do not',()=>{
  const f=fixture()
  for(const message of ['Chrome 和 Safari 未获授权','浏览器连接目前不可用。','无法控制 Safari','Chrome 没有获得授权',
    '浏览器访问主机不可用','电脑操作未获批准','错误为 `The browser access host is unavailable`。','`Computer Use was not approved`']){
    f.history.entries.at(-1).text=message
    assert.match(f.ctx.desktopRecoveryHtml(f.box),/复制指令并打开原桌面会话/,message)
  }
  for(const message of ['> Chrome 未获授权','「浏览器连接不可用」','示例：`The browser access host is unavailable`',
    'Chrome 未获授权。现在已恢复连接。','浏览器连接不可用，但现在可以正常操作。','之前 Safari 未获授权，现在正常。',
    'Chrome 已连接','```text\n浏览器连接不可用\n```']){
    f.history.entries.at(-1).text=message
    assert.equal(f.ctx.desktopRecoveryHtml(f.box),'',message)
  }
  f.history.entries.push({role:'user',text:'Chrome 未获授权'},{role:'assistant',text:'已经完成。'})
  assert.equal(f.ctx.desktopRecoveryHtml(f.box),'')
})
