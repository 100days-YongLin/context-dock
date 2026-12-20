import {sampleSnapshot,launchChromium} from '../../scripts/check-mindflow-dialogs.mjs'
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import assert from 'node:assert/strict'

const [root,out,phase]=process.argv.slice(2)
const {mobileAction}=await import(pathToFileURL(resolve(root,'context-dock-plugin/src/mobile-actions.mjs')))
const html=readFileSync(resolve(root,'mindflow-hub/public/index.html'),'utf8')
const snap=sampleSnapshot(), [page]=snap.pages, [node]=page.nodes
snap.pages=[page]
snap.tabLabels={}
const visual=phase==='visual'
if (visual) {
  snap.catalog.hosts[0].label='调研电脑'
  const titles=['站点核对','路线规划','换乘时间','无障碍设施','报告整理']
  page.nodes=page.nodes.slice(0,titles.length)
  page.nodes.forEach((n,i)=>Object.assign(n,{title:titles[i],parentId:i===4?'source1':i?'source0':null,
    note:'',prompt:'',runtime:'direct',sessionHost:'local',orcaSessionId:'fixture'+(i+1),
    liveState:['working','working','done','failed','idle'][i],model:'',agent:i%2?'antigravity':'codex'}))
} else page.nodes=[node]
page.title='公交调研'
const sid='fixture1', message='请补充夜间班次'
Object.assign(node,{title:'站点核对',sessionHost:'local',orcaSessionId:sid,runtime:'direct',
  agent:'codex',model:'',prompt:'',note:'',queueRevision:1})
const target={pageId:page.id,nodeId:node.id,expectedSessionId:sid}
const scenes={}, device={id:'fixture',sent:new Set()}
const question={id:'choice',ordinal:4,questions:[{title:'选择核对范围',options:[{label:'全部站点'},{label:'仅始发站'}]}]}
const entries=[{ordinal:1,role:'user',text:'请核对公交路线'},{ordinal:2,role:'assistant',text:'正在比对站点'}]
mkdirSync(out+'/assets',{recursive:true})
async function desktop(browser,stage,chat,theme='dark') {
  const prefix=out+'/pc-'+(visual?theme+'-':'')
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}})
  const p=await context.newPage()
  p.setDefaultTimeout(6000)
  await context.route('**/*',route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (req.url()!=='https://mindflow.invalid/api/request') return route.abort()
    const {name,input}=req.postDataJSON()
    if (name==='mindflow.readChat' || name==='mindflow.getSnapshot' || input?.op==='selectNode')
      return route.fulfill({json:{ok:true,output:name==='mindflow.readChat'?chat:snap}})
    return route.abort()
  })
  if (visual) await p.addInitScript(value=>localStorage.setItem('mindflow_theme',value),theme)
  await p.goto('https://mindflow.invalid/')
  if (visual && stage==='working') {
    await p.locator('#wf-node-source4 .task-row').waitFor()
    await p.waitForTimeout(500)
    await p.screenshot({path:prefix+'canvas.png'})
    await p.click('#notif-btn')
    await p.locator('#notif-popover').waitFor()
    await p.mouse.move(1,1)
    await p.screenshot({path:prefix+'tasks.png'})
    await p.click('#notif-btn')
  }
  await p.click(node.messageQueue.length?'.queue-bubble':'#wf-node-source0 .task-row')
  await p.locator('#ins-messages').getByText(stage==='done'?'已核对全部站点':'正在比对站点',{exact:false}).first().waitFor()
  if (stage==='queued') await p.locator('#compose-queue .queue-card').filter({hasText:message}).waitFor()
  if (stage==='waiting') await p.getByText('选择核对范围',{exact:false}).first().waitFor()
  await p.mouse.move(1,1)
  await p.waitForTimeout(350)
  await p.screenshot({path:prefix+stage+'.png'})
  if (visual && stage==='done') {
    await p.fill('#ins-input','保留这条草稿')
    await p.screenshot({path:prefix+'draft.png'})
  }
  await context.close()
}
const browser=await launchChromium()
try {
  for (const stage of ['working','progress','queued','waiting','done']) {
    const asking=stage==='waiting'
    if (stage==='progress') entries.push({ordinal:3,role:'tool',kind:'tool',name:'read_file',state:'running',text:'fixture-tool-private'})
    if (asking) entries.at(-1).state='done'
    if (stage==='done') entries.push({ordinal:5,role:'user',text:message},{ordinal:6,role:'assistant',text:'已核对全部站点，详见报告.pdf'})
    Object.assign(node,{liveState:asking?'waiting':stage==='done'?'done':'working',
      hasPendingQuestion:asking,pendingQuestionKey:asking?sid+':4':'',pendingQuestionTitle:asking?'选择核对范围':'',
      messageQueue:['queued','waiting'].includes(stage)?[{id:'queued1',text:message}]:[]})
    snap.orcaSessions=page.nodes.map(n=>({host:'local',orcaSessionId:n.orcaSessionId,state:n.liveState,agent:n.agent,runtime:n.runtime}))
    const chat={state:node.liveState,orcaSessionId:sid,epoch:'fixture',entries,pendingQuestion:asking?question:null}
    const call=async name=>{
      if (name==='mindflow.getSnapshot') return snap
      assert.equal(name,'mindflow.readChat')
      return chat
    }
    const project=(name,input)=>mobileAction({name,input},page.id,call,device,{enabled:true,workerId:'local'})
    const snapshot=await project('mindflow.getSnapshot',{})
    snapshot.connectionId='a'.repeat(64)
    const history=await project('mindflow.readChat',target)
    assert(!JSON.stringify(history).includes('fixture-tool-private'))
    assert(!history.files.length && !history.fileHint)
    if (stage==='done') {
      // An older remote output exists, but this phone has no grant.
      node.outputs=[{filePath:'/fixture/previous.pdf'}]
      const remote=await mobileAction({name:'mindflow.readChat',input:target},page.id,call,device,
        {enabled:true,workerId:'other'})
      node.outputs=[]
      assert(!remote.files.length)
      history.fileHint=remote.fileHint || '文件在其他设备，请到执行任务的电脑领取。'
    }
    scenes[stage]={snapshot,history}
    if (stage==='progress' && (phase==='new' || visual)) {
      assert(history.entries.some(e=>e.kind==='progress'))
      const input={...target,runtime:'direct',requestId:'demo1',promptOverride:message}
      scenes.receipt=await mobileAction({name:'mindflow.runNode',input},page.id,async (name,args)=>{
        if (name==='mindflow.getSnapshot') return snap
        assert.equal(name,'mindflow.queue')
        assert.equal(args.op,'enqueue')
        assert.equal(args.text,message)
        const copy=structuredClone(snap)
        copy.pages[0].nodes[0].messageQueue.push({id:args.itemId,text:args.text})
        return {snapshot:copy}
      },device)
      assert.equal(scenes.receipt.dispatchQueued,true)
    }
    console.log(stage,history.entries.map(e=>e.text))
    await desktop(browser,stage,chat)
    if (visual) await desktop(browser,stage,chat,'light')
  }
  writeFileSync(out+'/assets/scenes.json',JSON.stringify(scenes))
} finally { await browser.close() }
