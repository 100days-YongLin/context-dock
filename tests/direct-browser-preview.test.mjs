import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {browserConfig} from '../mindflow-hub/direct-browser.mjs'
import {imageViewEntry} from '../mindflow-hub/direct-image-view.mjs'
import {readChatImageDataUrl} from '../mindflow-hub/images.mjs'
import {version} from '../scripts/browser-mcp.mjs'

const read=file=>fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
function temp(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-view-')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

function dashboard() {
  const node={agent:'codex',runtime:'direct',host:'local',id:'t'}
  const page={id:'p',nodes:[node]}
  const snap={hubMode:'local',catalog:{hosts:[{id:'local',online:true}]}}
  const ops=[]
  const ctx=vm.createContext({node,page,ui:{snap,inspectorOpen:true,inspectorNodeId:'t'},
    isDirectTask:n=>n?.runtime==='direct',isLegacyCodex:()=>false,relayTargetHost:n=>n.host,
    isOrcaFrame:false,clientLocal:()=>true,esc:s=>s,activePage:()=>page,
    composer:{dataset:{key:'chat'}},draftKey:()=> 'chat',byId:()=>null,clearTimeout,
    updateSendAvailability(){},AbortSignal,fetch:async(url,request)=>{
      const {name,input}=JSON.parse(request.body)
      assert.equal(url,'/api/request')
      assert.equal(name,'mindflow.browser')
      ops.push(input.op)
      return {ok:true,json:async()=>({ok:true,output:{state:'ready',directOnly:true}})}
    }})
  const runtime=read('mindflow-ui/runtime.js')
  vm.runInContext(runtime.slice(runtime.indexOf('  async function requestHub'),runtime.indexOf('  /* ================= 全局状态')),ctx)
  vm.runInContext(read('mindflow-ui/browser-draft.js')+'\nthis.prefix=browserPrefix',ctx)
  return {node,page,snap,ops,ctx}
}

test('only the local Dashboard for the owning Codex can prepare a direct browser',async()=>{
  const {node,page,snap,ops,ctx}=dashboard()
  const button=()=>ctx.browserDraftButton(page,node)
  assert.match(button(),/后台浏览器/)
  assert.equal(await ctx.browserRequest('ensure'),true)
  assert.deepEqual(ops,['ensureDirect'])
  for (const patch of [{agent:'antigravity'},{host:'remote'},{orcaSessionId:'s',sessionHost:'remote'},{planId:'plan'}])
    assert.equal(ctx.browserTarget(page,{...node,...patch}),'')
  ctx.isOrcaFrame=true
  assert.equal(button(),'')
  ctx.isOrcaFrame=false
  snap.hubMode='remote'
  assert.equal(button(),'')
  snap.hubMode='remote-bridged'
  snap.hubConfig={enabled:true,workerId:'mac'}
  node.host=snap.catalog.hosts[0].id='mac'
  assert.match(button(),/后台浏览器/)
  snap.catalog.hosts[0].online=false
  assert.equal(button(),'')
})

test('only an explicit current turn may start the verified, unlocked stdio launcher',t=>{
  const home=temp(t), prev=process.env.HOME
  process.env.HOME=home
  t.after(()=>{if(prev===undefined) delete process.env.HOME;else process.env.HOME=prev})
  const {prefix}=dashboard().ctx, prompt=prefix+'查看网页'
  const config=text=>browserConfig(text).mindflow_browser
  for(const raw of [undefined,'',prefix,prefix+'> 引用','历史\n'+prompt,'【后台浏览器 · 仅本轮】\n查看网页'])
    assert.equal(config(raw).enabled,false)
  assert.throws(()=>config(prompt),/未就绪/)
  const base=path.join(home,'.local/share/mindflow-browser/v'+version)
  const launcher=path.join(base,'browser-mcp.mjs'), lock=path.join(base,'session/profile/SingletonLock')
  fs.mkdirSync(path.dirname(lock),{recursive:true,mode:0o700})
  fs.writeFileSync(launcher,read('scripts/browser-mcp.mjs'),{mode:0o600})
  fs.writeFileSync(path.join(base,'verified.sha256'),'a'.repeat(64),{mode:0o600})
  assert.deepEqual(config(prompt),{command:process.execPath,args:[launcher,'--serve'],required:true,enabled:true})
  assert.equal(config('继续').enabled,false)
  fs.symlinkSync('active',lock)
  assert.throws(()=>config(prompt),/占用/)
  fs.unlinkSync(lock)
  fs.appendFileSync(launcher,'// changed')
  assert.throws(()=>config(prompt),/未就绪/)
})

test('direct views use distinct snapshots even with a reused source filename',async t=>{
  const root=temp(t), cwd=path.join(root,'work'), vaultDir=path.join(root,'vault')
  fs.mkdirSync(cwd)
  const file=path.join(cwd,'示例.png')
  const view=name=>imageViewEntry({type:'imageView',path:name},{cwd,vaultDir})
  const png=n=>Buffer.from('89504e470d0a1a0a0'+n,'hex')
  fs.writeFileSync(file,png(1))
  const first=view(file)
  fs.writeFileSync(file,png(2))
  const second=view('示例.png')
  fs.unlinkSync(file)
  assert.notEqual(first.images[0].path,second.images[0].path)
  for(const [i,entry] of [first,second].entries()) {
    assert.equal(entry.imageOperation,'view')
    assert.equal(entry.kind,'imageView') // Never count a viewed file as a final delivery.
    const [img]=entry.images
    assert.equal(img.name,'示例.png')
    const dir=path.join(vaultDir,'attachments')
    assert.equal(path.dirname(img.path),dir)
    const result=await readChatImageDataUrl(img.path,{allowedDirs:[dir],dbPath:''})
    assert.equal(result.dataUrl,'data:image/png;base64,'+png(i+1).toString('base64'))
  }
})

test('untrusted paths, aliases and unsupported content produce no file capability',t=>{
  const root=temp(t),cwd=path.join(root,'work'),vaultDir=path.join(root,'vault')
  fs.mkdirSync(cwd)
  const outside=path.join(root,'private.png')
  fs.writeFileSync(outside,Buffer.from('89504e470d0a1a0a','hex'))
  fs.symlinkSync(outside,path.join(cwd,'link.png'))
  fs.symlinkSync(root,path.join(cwd,'redirect'))
  fs.linkSync(outside,path.join(cwd,'hard.png'))
  fs.copyFileSync(outside,path.join(cwd,'.secret.png'))
  fs.writeFileSync(path.join(cwd,'fake.png'),'not an image')
  fs.copyFileSync(outside,path.join(cwd,'large.png'))
  fs.truncateSync(path.join(cwd,'large.png'),5*1024*1024+1)
  for(const file of [outside,'../private.png','link.png','redirect/private.png','hard.png','.secret.png',
    'fake.png','large.png','missing.png','file:///private.png','image.svg',null]) {
    const result=imageViewEntry({type:'imageView',path:file},{cwd,vaultDir})
    assert.deepEqual(result,{kind:'imageView',role:'assistant',text:'Viewed image',imageOperation:'view',imageUnavailable:true})
  }
  assert.equal(fs.existsSync(vaultDir),false)
})

test('direct Worker preview cannot fall back to another runtime’s attachments',async t=>{
  const home=temp(t), old={...process.env}
  t.after(()=>{process.env=old})
  process.env.ORCA_USER_DATA_PATH=home
  delete process.env.ORCA_PLUGIN_CHECK
  delete process.env.CONTEXT_DOCK_DISABLE_ORCA_DB
  const native=path.join(home,'agent-session-attachments')
  fs.mkdirSync(native)
  const image=path.join(native,'native.png')
  fs.writeFileSync(image,Buffer.from('89504e470d0a1a0a','hex'))
  const vaultDir=path.join(home,'vault')
  assert.equal((await readChatImageDataUrl(image,{vaultDir})).mimeType,'image/png')
  await assert.rejects(readChatImageDataUrl(image,{vaultDir,dbPath:'',archiveHost:'local'}),/无权读取/)
})
