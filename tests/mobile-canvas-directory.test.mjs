import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'

const pc=vm.runInNewContext(fs.readFileSync(new URL('../mindflow-ui/projects.js',import.meta.url),'utf8')+'\nprojectGroups')
const page=(id,title,workDir,extra={})=>({id,title,workDir,nodes:[],...extra})
const key=(host,id)=>JSON.stringify([host,id])
const mac='private-mac',mini='private-mini'
const tab=id=>'project:'+key(mac,id)
const group=key(mac,'private-group')
function fixture(){
  const projects=[
    {hostId:mac,id:'private-id',title:'Matched',workDir:'/private/Café',groupName:'Research - details',groupId:'private-group',groupOrder:3},
    {hostId:mini,id:'private-other',title:'Shared',workDir:'/private/Café',groupName:'Archive',groupOrder:2},
    {hostId:mac,title:'Last',workDir:'/private/end',groupName:'Research - details',groupId:'private-group',projectOrder:1},
    {hostId:mac,id:'private-move',title:'Move',workDir:'/private/move',groupId:'private-group'},
    {hostId:mac,title:'private-unopened',groupName:'private-catalog',workDir:'/private/nopage'}
  ]
  return {pages:[
    page('extra','Extra','/private/Café',{projectHost:mac}),
    page('mini','Shared','/private/Café',{nodes:[{id:'private-task',host:mini}]}),
    page('match','Matched',"'"+'/private/Cafe\u0301/'+"'",{projectHost:mac}),
    page('last','Last','/private/end'),page('move','Move','/private/move'),
    page('manual','Manual','/private/end',{customPage:true}),
    page('assigned','Assigned','/private/move')],
    catalog:{projects},customGroups:[{id:'private-team',title:'Team'},{id:'unused',title:'private-empty'}],
    tabGroups:{[tab('private-move')]:'custom:private-team','page:assigned':'custom:private-team'},
    tabLabels:{'group:custom:private-team':'Saved',[tab('private-id')]:'Named','page:assigned':'Pinned'},
    tabOrders:{groups:['group:custom:private-team','group:'+group],
      ['items:'+group]:[tab('private-id')],'items:custom:private-team':['page:assigned']}}
}
const share={allPages:true,pageId:'match',device:{hash:'private-secret'}}
async function get(snap,input={},grant=share){
  let reads=0
  const result=await cloudAction(grant,{name:'mindflow.getSnapshot',input},(name,args)=>{
    assert.equal(name,'mindflow.getSnapshot')
    assert.deepEqual(args,{})
    reads++
    return snap
  })
  assert.equal(reads,1)
  return result
}
test('two-level mobile tabs follow PC grouping, assignment, ordering and label overrides on actual pages',async()=>{
  const snap=fixture(),original=structuredClone(snap)
  const first=await get(snap)
  assert.deepEqual(snap,original)
  const actual=first.canvasGroups.map(({id,...g})=>{
    assert.match(id,/^[a-f0-9]{64}$/)
    return g
  })
  const expected=Array.from(pc(snap),g=>({title:g.label,pageIds:Array.from(g.items.filter(i=>i.page),i=>i.page.id)}))
    .filter(g=>g.pageIds.length)
  assert.deepEqual(actual,expected)
  assert.deepEqual(first.canvasIndex.map(i=>i.id),actual.flatMap(g=>g.pageIds))
  assert.deepEqual(first.canvasIndex.map(i=>i.title),['Pinned','Move','Named','Last','Shared','Extra','Manual'])
  assert.deepEqual(first.pages,[{id:'match',title:'Named',nodes:[]}])
  assert.doesNotMatch(JSON.stringify(first),/private|tabGroups|workDir|items:|custom:|project:|group:/)
  const next=await get(snap,{pageId:'last'})
  assert.deepEqual(next.canvasGroups,first.canvasGroups)
  assert.deepEqual(next.pages.map(p=>p.id),['last'])
  assert.equal(next.activePageId,'last')
  snap.tabLabels['group:custom:private-team']='New name'
  snap.tabOrders.groups.reverse()
  const changed=await get(snap)
  assert.equal(changed.canvasGroups[1].id,first.canvasGroups[0].id)
  assert.equal(changed.canvasGroups[1].title,'New name')
  const other=await get(snap,{},{...share,device:{hash:'other-secret'}})
  assert.notEqual(other.canvasGroups[0].id,changed.canvasGroups[0].id)
})

test('no directory on single-page grants, no page expansion, no raw paths, duplicate or catalog-only rows',async()=>{
  const snap=fixture()
  snap.pages[2].title='/private/path'
  const single={...share,allPages:false}
  const one=await get(snap,{},single)
  assert.deepEqual(one,{activeOverview:{count:0,parts:[]},pages:[{id:'match',title:'',nodes:[]}],activePageId:'match'})
  await assert.rejects(get(snap,{pageId:'manual'},single))
  await assert.rejects(get(snap,{allPages:true},single))
  await assert.rejects(get(snap,{groupId:'custom:private-team'}))
  snap.pages.push(page('dup','private-dupe',''),page('dup','private-other',''),page('/private/id','private-bad',''))
  snap.pages.push(page('one','Same','/private/parent1/a'),page('two','Same','/private/parent2/b'))
  snap.tabLabels[tab('private-id')]='project:'+key(mac,'private-id')
  snap.tabLabels['group:'+group]='C:\\private\\group'
  snap.tabLabels['page:manual']='file:///private/file'
  const result=await get(snap)
  assert.doesNotMatch(JSON.stringify(result),/private|custom:|dup|parent1|parent2/)
  const titles=result.canvasIndex.filter(row=>['one','two'].includes(row.id)).map(row=>row.title)
  assert.equal(new Set(titles).size,2)
  await assert.rejects(get(snap,{pageId:'dup'}))
  await assert.rejects(get(snap,{pageId:'/private/id'}))
})

test('legacy plain pages preserve flat rows and tolerate missing catalog and stale assignments',async()=>{
  const snap={pages:[page('match','First',''),page('second','Second','')],tabGroups:{'page:second':'missing'}}
  const out=await get(snap)
  assert.deepEqual(out.canvasIndex,[{id:'match',title:'First'},{id:'second',title:'Second'}])
  assert.deepEqual(out.canvasGroups[0].pageIds,['match','second'])
  assert.equal(out.canvasGroups[0].title,'其他工作区')
  snap.pages.shift()
  const refreshed=await get(snap)
  assert.equal(refreshed.activePageId,'second')
  assert.deepEqual(refreshed.canvasGroups[0].pageIds,['second'])
})

test('ordinary slash titles survive group, project, page and single-share projection with opaque legacy IDs',async()=>{
  const old='page:team/one%2Ftwo'
  const snap={pages:[page('match','前端 / 后端','/private/app'),page(old,'UI/UX','/private/desk')],
    catalog:{projects:[{title:'UI/UX',groupName:'前端 / 后端',hostId:mac,workDir:'/private/app'}]},
    tabLabels:{['page:'+old]:'产品 / 设计'}}
  const view=await get(snap,{pageId:old})
  assert.equal(view.canvasGroups[0].title,'前端 / 后端')
  assert.deepEqual(view.canvasIndex,[{id:'match',title:'UI/UX'},{id:old,title:'产品 / 设计'}])
  assert.equal(view.activePageId,old)
  assert.deepEqual(view.canvasGroups[1].pageIds,[old])
  assert.equal(view.pages[0].title,'产品 / 设计')
  const single=await get(snap,{pageId:old},{...share,allPages:false,pageId:old})
  assert.deepEqual(single.pages,[{id:old,title:'UI/UX',nodes:[]}])
  assert.equal((await get(snap,{},{...share,allPages:false})).pages[0].title,'前端 / 后端')
})

test('slash labels never expose local paths, known relative directories or internal tab keys',async()=>{
  const p=page('match','',"'repo/Cafe\u0301/'",{displayWorkDir:'workspace/demo'})
  const snap={pages:[p],catalog:{projects:[{title:'Private',workDir:'other/hidden'}]},
    customGroups:[{id:'x',title:'UI/UX'}],tabGroups:{'page:match':'custom:x'},tabLabels:{}}
  for (const label of ['/home/private','~/private','../private','C:/private','C:\\private','\\\\server\\private',
      'file:///private','路径（/private/project）','日志 · /opt/private','%2Fprivate%2Frepo',
      'repo/Café','路径 workspace/demo','other/hidden','project:["host","repo"]','page:team/one',
      'group:custom:x','items:["host","id"]','custom:private','["host","group"]']) {
    p.title=label
    snap.tabLabels['group:custom:x']=label
    snap.tabLabels['page:match']=label
    const all=await get(snap)
    assert.equal(all.canvasGroups[0].title,'UI/UX')
    assert.equal(all.canvasIndex[0].title,'画布')
    assert.equal(all.pages[0].title,'画布')
    assert.equal((await get(snap,{},{...share,allPages:false})).pages[0].title,'')
  }
})
