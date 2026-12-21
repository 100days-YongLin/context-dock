// Compute the expected membership with PC code, not the Android parser.
import fs from 'node:fs'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import {cloudAction} from '../../context-dock-plugin/src/mobile-cloud.mjs'

const read=name=>fs.readFileSync(new URL('../../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const nav=read('navigation')
const pc=vm.createContext({})
for(const source of [read('projects'),nav.slice(nav.indexOf('  const stateLabels'),nav.indexOf('  function locateTask')),
  read('desk'),read('overview')]) vm.runInContext(source,pc)

const now=Date.now(),hour=3600000
const session={allPages:true,pageId:'A',device:{id:'fixture',hash:'a'.repeat(64),sent:new Set()}}
const rows=[]
for(const version of ['base','refresh','empty','rebound','paused','expired','pruned','long','shifted','reverse']){
  const expired=version==='expired',pruned=version==='pruned'
  const long=version==='long'||version==='shifted',reverse=version==='reverse'
  const base=version==='base'||expired||pruned||long||reverse,empty=version==='empty'
  const task=(id,title,state,props={})=>({id,title,agent:'codex',runtime:'direct',createdAt:now-3*hour,
    liveState:empty?'done':state,...(empty?{}:props)})
  const pages=[
    {id:'A',title:'调研',nodes:[
      task('root','春季调研','idle'),
      task('shared','汇总访谈','working',{parentId:'root'}),
      task('old','过期独立任务','done',{updatedAt:now-hour-1})]},
    {id:'B',title:'发布',nodes:[
      task('shared',base?'核对发布清单':'更新发布清单',base?'waiting':'working',{hasPendingQuestion:base}),
      task('recent','回归报告','done',{updatedAt:now-hour+(expired?-60000:60000)}),
      task('queue','整理附件','idle',{queuePaused:true,messageQueue:[{id:'q1',text:'等待确认'}]})]},
    {id:'C',title:'归档',nodes:[task('old','过期画布任务','done')]}
  ]
  if(long){
    for(let i=0;i<12;i++){
      const row=task('sample-'+i,'核验项 '+i,'waiting',{hasPendingQuestion:true})
      if(i<6) pages[1].nodes.unshift(row)
      else pages[1].nodes.push(row)
    }
    if(version==='shifted') pages[1].nodes.unshift(task('new','新增核验项','waiting',{hasPendingQuestion:true}))
  }
  if(pruned) pages.shift()
  const paused=version==='paused'
  if(paused) for(const page of pages) page.nodes=page.nodes.filter(n=>n.id==='queue')
  const snap={pages,activePageId:pages[0].id,customGroups:[],tabGroups:{},tabOrders:{groups:[]}}
  for(const page of pages){
    page.customPage=true
    for(const n of page.nodes) n.orcaSessionId='sid-'+page.id+'-'+n.id
    if(version==='rebound' && page.id==='B'){
      page.nodes[0].orcaSessionId='replacement'
      page.nodes[0].title='换绑后的任务'
    }
    const id=page.id,key='custom:'+id
    snap.customGroups.push({id,title:{A:'研发',B:'交付',C:'历史'}[id]})
    snap.tabOrders.groups.push('group:'+key)
    snap.tabGroups['page:'+id]=key
  }
  if(reverse) snap.tabOrders.groups.reverse()
  const parts=pc.collectActiveOverviewPartitions(snap,now)
  if(long) assert.equal(parts[1].activeNodesSet.size,version==='shifted'?16:15)
  else if(reverse) assert.deepEqual(Array.from(parts,p=>p.page.id),['B','A'])
  else assert.deepEqual(Array.from(parts,p=>[p.page.id,...p.activeNodesSet]),empty?[]:paused?[['B','queue']]:
    pruned?[['B','shared','recent','queue']]:expired?[['A','root','shared'],['B','shared','queue']]:
    [['A','root','shared'],['B','shared','recent','queue']])
  const count=parts.reduce((n,p)=>n+p.roots.length,0)
  assert.equal(count,long?(version==="shifted"?17:16):empty?0:paused?1:expired||pruned?3:4)
  if(paused) assert.equal(parts[0].hasLive,false)
  for(const pageId of pruned?['B']:['A','B']){
    const view=await cloudAction(session,{name:'mindflow.getSnapshot',input:{pageId}},async name=>{
      assert.equal(name,'mindflow.getSnapshot')
      return snap
    })
    assert.deepEqual(view.pages.map(p=>p.id),[pageId])
    if(pruned) assert.deepEqual(view.canvasIndex.map(p=>p.id),['B','C'])
    if(expired && pageId==='B')
      assert.equal(view.pages[0].nodes.find(n=>n.id==='recent').orcaSessionId,'sid-B-recent')
    const overview=view.activeOverview
    assert.equal(overview.count,count)
    assert.deepEqual(overview.parts.map(p=>[p.pageId,...p.nodes.map(n=>n.id)]),
      Array.from(parts,p=>[p.page.id,...p.activeNodesSet]))
    for(const part of overview.parts) for(const row of part.nodes){
      const n=pages.find(p=>p.id===part.pageId).nodes.find(n=>n.id===row.id)
      assert.equal(row.title,n.title)
      assert.equal(row.liveState,n.liveState)
      assert.equal(row.queueCount,n.messageQueue?.length ?? 0)
      assert.equal(row.hasPendingQuestion,!!n.hasPendingQuestion)
      assert.equal(row.lastActivityAt,n.updatedAt ?? n.createdAt)
      assert.equal(row.orcaSessionId,n.orcaSessionId)
      assert.equal(row.parentId,n.parentId ?? null)
      assert.deepEqual(row.extraParentIds,[])
    }
    rows.push('case "'+version+pageId+'":return '+JSON.stringify(JSON.stringify(view))+';')
  }
}
console.log('package app.mindflow.mobile; final class Scenario { static String data(String key){ switch(key){')
console.log(rows.join('\n'))
console.log('default:throw new AssertionError(key);}}}')
