import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const source=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const chat=source('chat')
const queue=chat.slice(chat.indexOf('  const queueTray ='),chat.indexOf('  async function dispatchOptimisticSend'))
const draft={value:'单独的草稿',selectionStart:2,selectionEnd:4,dataset:{key:'draft',images:'draft-files'}}
const items=[
  {id:'z',accessLimit:'default',text:'先看图',imageMeta:[{name:'z.png'}]},
  {id:'a',text:'再看文档',fileMeta:[{name:'a.pdf'}]},
  {id:'b',text:'最后核对',imageMeta:[{name:'b.png'}]}
]
const merged={id:'z',accessLimit:'default',text:'先看图\n\n再看文档\n\n最后核对',
  imageMeta:[{name:'z.png'},{name:'b.png'}],fileMeta:[{name:'a.pdf'}]}

// Exercise the tray's delegated click handler, write ledger and repaint together.
function fixture(patch={}) {
  const node={id:'task',orcaSessionId:'original',queueRevision:7,queuePaused:true,
    messageQueue:structuredClone(items),...patch}
  const page={id:'page',nodes:[node]}
  const requests=[],notes=[],refreshes=[],composer=structuredClone(draft)
  let handler,button
  const tray={
    dataset:{},classList:{contains:()=>false},contains:el=>!!el && el===button,
    addEventListener(type,fn){if(type==='click')handler=fn},
    querySelectorAll:()=>button?[button]:[],
    set innerHTML(html){
      this.html=html
      const match=html.match(/<button\b[^>]*data-queue-op="merge"[^>]*>([^<]*)<\/button>/)
      button=match && {dataset:{queueOp:'merge'},disabled:/\bdisabled\b/.test(match[0]),text:match[1]}
    }
  }
  const c=vm.createContext({
    ui:{snap:{pages:[page]},inspectorNodeId:node.id},composer,document:{},ICONS:{},esc:String,
    byId:id=>id==='compose-queue'?tray:null,activePage:()=>page,sessionRelay:()=>'',deliveryIssue:()=>'',
    renderWorkflowTrees(){},showToast:text=>notes.push(text),reloadSnapshot:force=>refreshes.push(force),
    callHub:(name,input)=>new Promise((resolve,reject)=>requests.push({name,input:structuredClone(input),resolve,reject}))
  })
  vm.runInContext(source('browser-draft')+'\n'+queue,c)
  const cache=vm.runInContext('localQueuedAttachments',c)
  for(const q of node.messageQueue)cache.set(q.id,{local:q.id})
  c.renderQueueTray(page,node)
  const click=(target=button)=>handler({target:{closest:selector=>selector==='[data-queue-op]'?target:null}})
  const receipt=(changes={})=>({snapshot:{pages:[{id:page.id,nodes:[{...node,
    queueRevision:8,messageQueue:[structuredClone(merged)],...changes}]}]}})
  return {node,tray,composer,requests,cache,notes,refreshes,click,receipt,get button(){return button}}
}

test('PC merge follows all cards, sends one revision-bound operation and waits for the Hub',async()=>{
  const f=fixture()
  assert.equal(f.button.text,'合并待发')
  assert.equal(f.button.disabled,false)
  assert.deepEqual([...f.tray.html.matchAll(/class="queue-card[^"]*" data-qid="([^"]+)"/g)].map(m=>m[1]),['z','a','b'])
  assert.ok(f.tray.html.indexOf('data-queue-op="merge"')>f.tray.html.lastIndexOf('data-queue-op="remove"'))
  const original=f.button
  const pending=f.click()
  assert.ok(f.button.disabled)
  await f.click(original)
  await f.click()
  assert.equal(f.requests.length,1)
  const [req]=f.requests
  assert.equal(req.name,'mindflow.queue')
  assert.deepEqual(req.input,{pageId:'page',nodeId:'task',op:'merge',expectedQueueRevision:7,expectedSessionId:'original'})
  assert.deepEqual(structuredClone(f.node.messageQueue),items)
  assert.deepEqual(f.composer,draft)
  req.resolve(f.receipt())
  await pending
  assert.equal(f.requests.length,1)
  assert.deepEqual(structuredClone(f.node.messageQueue),[merged])
  assert.equal(f.tray.html.match(/class="queue-card/g)?.length,1)
  assert.ok(f.tray.html.includes(merged.text))
  assert.match(f.tray.html,/z\.png、b\.png、a\.pdf/)
  assert.equal(f.cache.size,0)
  assert.equal(f.node.queuePaused,true)
  assert.match(f.tray.html,/已暂停自动发送/)
  assert.ok(!f.button)
  assert.deepEqual(f.composer,draft)
  assert.deepEqual(f.notes,[])
})

test('PC merge omits absent SID and keeps numeric revision zero',async()=>{
  const f=fixture({orcaSessionId:undefined,queueRevision:0,queuePaused:false})
  const pending=f.click()
  assert.deepEqual(f.requests[0].input,{pageId:'page',nodeId:'task',op:'merge',expectedQueueRevision:0})
  f.requests[0].resolve(f.receipt())
  await pending
  assert.equal(f.node.queuePaused,false)
  assert.deepEqual(structuredClone(f.node.messageQueue),[merged])
})

for(const [label,patch] of [['offline',null],['stale revision',{queueRevision:7}],
  ['wrong SID',{orcaSessionId:'other'}],['empty result',{messageQueue:[]}],
  ['pause lost',{queuePaused:false}],['attachment lost',{messageQueue:[{...merged,fileMeta:[]}]}],
  ['wrong order',{messageQueue:[{...merged,text:'再看文档\n\n先看图\n\n最后核对'}]}],
  ['single newline',{messageQueue:[{...merged,text:items.map(q=>q.text).join('\n')}]}]]){
  test('PC merge keeps queued items and draft without retry on '+label,async()=>{
    const f=fixture()
    const pending=f.click()
    const [req]=f.requests
    if(patch)req.resolve(f.receipt(patch))
    else req.reject(Error('offline'))
    await pending
    assert.deepEqual(f.refreshes,[true])
    assert.match(f.notes[0],/合并待发未确认/)
    assert.equal(f.requests.length,1)
    assert.equal(f.button.disabled,false)
    assert.deepEqual(structuredClone(f.node.messageQueue),items)
    assert.deepEqual([...f.cache.keys()],['z','a','b'])
    assert.equal(f.node.queuePaused,true)
    assert.deepEqual(f.composer,draft)
  })
}

test('PC merge rejects a changed binding or revision between display and click',async()=>{
  for(const update of [{orcaSessionId:'other'},{queueRevision:9}]){
    const f=fixture()
    Object.assign(f.node,update,{messageQueue:structuredClone(items)})
    await f.click()
    assert.deepEqual(f.requests,[])
    assert.match(f.notes[0],/已变化/)
    assert.deepEqual(f.composer,draft)
  }
})

test('PC merge is unavailable for a single item or a delegated message',async()=>{
  assert.ok(!fixture({messageQueue:[items[0]]}).button)
  const f=fixture({messageQueue:[items[0],{...items[1],dispatchedBy:'parent'}]})
  assert.ok(f.button.disabled)
  await f.click()
  assert.deepEqual(f.requests,[])
})
