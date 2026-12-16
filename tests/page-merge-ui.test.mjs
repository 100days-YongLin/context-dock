import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

function fixture() {
  const read=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  const pages=['A','B','C'].map(id=>({id,title:id,workDir:'/demo/'+id,projectHost:'local',
    nodes:Array.from({length:id==='A'?7:1},(_,i)=>({id:id+i,offset:{x:20,y:30},freePosition:true}))}))
  const catalog={projects:pages.map(p=>({...p,hostId:'local',groupId:p.id==='C'?'other':'same',groupName:'同名'}))}
  const ui={snap:{pages,catalog,hubConfig:{workerId:'desk'}},activeOverview:true,viewPageId:'C',overviewPages:[{...pages[0],nodes:pages[0].nodes.slice(0,4)}]}
  const fields={},requests=[],saved=new Map()
  const noop=()=>{}
  const c=vm.createContext({ui,esc:x=>x,formHead:()=>'',formCancel:'',byId:id=>fields[id]??={disabled:false},
    localStorage:{getItem:k=>saved.get(k),setItem:(k,v)=>saved.set(k,v),removeItem:k=>saved.delete(k)},
    imageDrafts:new Map(),pendingNodeEdits:new Map(),pendingNodeCreates:new Map(),resolvingAttachments:new Map(),
    modal:{addEventListener:noop,removeEventListener:noop},openModal:html=>{fields.html=html},closeModal:noop,
    askAction:async()=>true,showToast:noop,closeInspector:noop,closePopMenu:noop,cancelLinkMode:noop,
    closeDropCreate:noop,resetViewport:noop,renderAll:noop,acceptChatSnapshot:s=>{ui.snap=s},
    callHub:async(name,input)=>{requests.push([name,{...input}]);return {...ui.snap,pages:[{...pages[1],nodes:[...pages[1].nodes,...pages[0].nodes]},pages[2]]}}
  })
  const nav=read('navigation')
  vm.runInContext(read('projects')+read('browser-draft')+nav.slice(nav.indexOf('  const drafts ='),nav.indexOf('  function resizeComposer')),c)
  c.openPageMerge('A')
  const select=fields['merge-target'],review=fields['merge-review']
  select.value='B'
  select.onchange()
  return {c,ui,fields,requests,saved,review,pages}
}

test('only materialized siblings by group key qualify and totals include idle manual nodes',()=>{
  const {c,fields}=fixture()
  assert.match(fields.html,/7 个节点/)
  assert.match(fields.html,/value="B"/)
  assert.doesNotMatch(fields.html,/value="[AC]"/)
  assert.match(fields['merge-total'].textContent,/8 个节点/)
  c.openPageMerge('C')
  assert.match(fields.html,/同一分组/)
  assert.doesNotMatch(fields.html,/merge-review/)
})

test('double click sends once and moves drafts and this worker preference without rewriting layout',async()=>{
  const {c,ui,requests,saved,review,pages}=fixture()
  const key=(page,kind='chat')=>c.draftKey('A6',kind,page)
  c.storeDraft(key('A'),'idle draft')
  c.storeDraft('mf-browser-turn:'+key('A'),'on')
  c.imageDrafts.set(key('A','images'),['image'])
  const other=JSON.stringify(['mf-browser-v1',key('A'),'other'])
  saved.set(other,'1')
  saved.set(c.browserPreferenceKey(key('A')),'1')
  await Promise.all([review.onclick(),review.onclick()])
  assert.deepEqual(requests,[['mindflow.mutate',{op:'mergePage',pageId:'A',targetPageId:'B'}]])
  assert.equal(ui.viewPageId,'B')
  assert.equal(ui.activeOverview,false)
  assert.equal(ui.snap.pages[0].nodes.length,8)
  assert.equal(ui.snap.pages[0].nodes.at(-1),pages[0].nodes[6])
  assert.equal(c.readDraft(key('B')),'idle draft')
  assert.equal(c.readDraft('mf-browser-turn:'+key('B')),'on')
  assert.equal(c.readDraft(key('A')),null)
  assert.deepEqual(c.imageDrafts.get(key('B','images')),['image'])
  assert.equal(saved.get(other),'1')
  assert.equal(saved.get(c.browserPreferenceKey(key('B'))),'1')
  assert.equal(saved.has(c.browserPreferenceKey(key('A'))),false)
})

test('cancel, pending target attachment, failure and stale scope leave source drafts intact',async()=>{
  const {c,fields,review,requests,ui}=fixture()
  const key=c.draftKey('A1','chat','A')
  c.storeDraft(key,'text')
  c.askAction=async()=>false
  await review.onclick()
  c.askAction=async()=>true
  c.resolvingAttachments.set(c.draftKey('B0','images','B'),1)
  await review.onclick()
  assert.match(fields['merge-error'].textContent,/附件/)
  assert.equal(requests.length,0)
  c.resolvingAttachments.clear()
  c.callHub=async()=>{throw Error('服务忙')}
  await review.onclick()
  assert.match(fields['merge-error'].textContent,/服务忙/)
  assert.equal(review.disabled,false)
  ui.snap.pages[0].nodes.pop()
  await review.onclick()
  assert.match(fields['merge-error'].textContent,/变化/)
  assert.equal(c.readDraft(key),'text')
  assert.equal(ui.activeOverview,true)
})

test('merge review keeps full names and directories distinct and restores focus on cancel',async()=>{
  const {c,fields,requests,pages,review}=fixture()
  pages[1].title='跨部门协作项目'.repeat(6)+' · 保留'
  pages[1].workDir='/demo/'+ 'long-directory/'.repeat(8)
  Object.assign(c.ui.snap.catalog.projects[1],pages[1])
  c.openPageMerge('A')
  fields['merge-target'].onchange()
  assert.equal(fields['merge-name'].textContent,pages[1].title)
  assert.match(fields['merge-directory'].textContent,/long-directory\/$/)
  assert.equal(fields['merge-count'].textContent,'1 个节点')
  let confirmation,focused=false
  c.modal.open=true
  review.focus=()=>{focused=true}
  c.askAction=async(_,render)=>{confirmation=render();return false}
  await review.onclick()
  assert.match(confirmation,/移除画布[\s\S]*7 个节点[\s\S]*保留画布[\s\S]*1 个节点[\s\S]*8 个节点/)
  assert.ok(confirmation.includes(pages[1].title))
  assert.ok(confirmation.includes(pages[1].workDir))
  assert.equal(focused,true)
  assert.equal(requests.length,0)
})
