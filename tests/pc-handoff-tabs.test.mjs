import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const groups=vm.runInNewContext(fs.readFileSync(new URL('../mindflow-ui/projects.js',import.meta.url),'utf8')+'\nprojectGroups')
const tabs=snapshot=>Array.from(groups(snapshot)).flatMap(group=>Array.from(group.items))
const id='mf-'+'ab'.repeat(12)
const source={id,title:id,hostId:'source',workDir:'/sample/原项目'}
const target={id,title:id,hostId:'target',workDir:'/sample/MindFlow-Handoffs/'+id}
const key='project:'+JSON.stringify(['target',id])
const snapshot=(...projects)=>({catalog:{projects},pages:[]})

test('empty handoff tabs do not crowd the source or change the underlying catalog',()=>{
  for (const parent of ['MindFlow-Handoffs','专用接手目录']) {
    const dest={...target,workDir:'"/sample/'+parent+'/'+id+'/"'}
    const snap=snapshot(dest,source)
    const before=structuredClone(snap)
    const rows=tabs(snap)
    assert.deepEqual(rows.map(i=>i.label),['原项目'])
    assert.equal(rows[0].project,source)
    assert.deepEqual(snap,before)
  }
  assert.equal(tabs(snapshot(target)).length,0)
})

test('a page, explicit alias or session keeps the destination on its own host',()=>{
  const snap=snapshot(source,target)
  snap.pages=[{id:'existing',title:id,projectHost:'target',workDir:target.workDir,nodes:[]}]
  const destination=()=>tabs(snap).find(i=>i.editKey===key)
  assert.equal(destination().page,snap.pages[0])
  assert.equal(destination().title,'原项目')
  assert.equal(destination().project,target)
  snap.pages[0].title='已有画布'
  assert.equal(destination().title,'已有画布')
  snap.pages=[]
  snap.tabLabels={[key]:'我的别名'}
  assert.equal(destination().label,'我的别名')
  delete snap.tabLabels
  snap.orcaSessions=[{host:'target',workDir:target.workDir,orcaSessionId:'demo'}]
  assert.equal(destination().host,'target')
  snap.orcaSessions[0].host='source'
  assert.equal(destination(),undefined)
})

test('neither ID alone nor a similar directory is a handoff',()=>{
  for (const workDir of ['/sample/正常项目',target.workDir+'-copy',target.workDir+'/子目录','/sample/MindFlow-Handoffs/mf-'+'cd'.repeat(12)]) {
    assert.equal(tabs(snapshot(source,{...target,workDir})).length,2)
  }
  assert.equal(tabs(snapshot({...target,workDir:'/sample/normal/'+id})).length,1)
  assert.equal(tabs(snapshot({...target,id:id+'a',workDir:target.workDir+'a'})).length,1)
})

const restored={id:'tree',title:'子树',fullName:'子树原名',hostId:'source',workDir:'/sample/tree',desktopOnly:true}
test('desktop tabs and their editor use the display projection without mutating execution options',()=>{
  const snap=snapshot(source)
  snap.desktopProjects=[{...source,title:'原名'},restored]
  snap.catalog.hosts=[{id:'source',canRename:true}]
  const before=structuredClone(snap)
  const rows=tabs(snap)
  assert.deepEqual(rows.map(i=>i.label),['原名','子树'])
  let modal
  const ctx=vm.createContext({ui:{snap},openModal:html=>{modal=html},formHead:()=>'',formCancel:'',
    byId:()=>({select(){}}),esc:String})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/projects.js',import.meta.url),'utf8'),ctx)
  ctx.editTab(rows[1],'子项目','items')
  assert.match(modal,/value="子树原名"/)
  assert.doesNotMatch(modal,/id="sync-orca"/)
  assert.deepEqual(snap,before)
  assert.equal(tabs({...snap,desktopProjects:[]}).length,0)
  assert.deepEqual(tabs({...snap,desktopProjects:null}).map(i=>i.label),['原项目'])
})
