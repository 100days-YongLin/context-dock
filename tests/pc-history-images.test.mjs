import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'

const source=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const chat=source('chat'),photos=source('chat-images')
const slice=(src,begin,end)=>src.slice(src.indexOf(begin),src.indexOf(end))
const renderSource=[source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0],
  source('messages').split('  const markdown =')[0],source('browser-draft').split('  function emptyBrowserDraft')[0],
  chat.split('  function renderRelayHistory')[0],slice(photos,'  function sniffBase64','  function normalizeAttachment'),
  slice(photos,'  function cleanImageDisplayName','  function detectDataUrl'),photos.slice(photos.indexOf('  function imageMarkup'))].join('\n')
const path='/fixture/.mindflow-mobile-images/'+'a'.repeat(64)+'.jpg'
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
function fixture() {
  const node={id:'task',orcaSessionId:'sid',sessionHost:'device'},page={id:'page',nodes:[node]}
  const box={dataset:{stream:'first'},history:{epoch:'a'},contains:b=>b.isConnected}
  const calls=[],buttons=[],opened=[]
  const c=vm.createContext({ICONS:{image:'',zoomIn:'',copy:''},atob,ui:{snap:{},inspectorNodeId:node.id,inspectorOpen:true},
    activePage:()=>page,imagePreviewCache:new Map(),lbDialog:null,document:{createElement:()=>({})},
    Image:class{async decode(){}},openLightbox:(items,i)=>opened.push([items.length,i]),
    callHub:async(name,input)=>{calls.push([name,structuredClone(input)]);return c.reply},reply:{dataUrl:png}})
  vm.runInContext(renderSource,c)
  box.querySelectorAll=()=>buttons
  function add(file=path) {
    const classes=new Set(['is-loading'])
    const b={dataset:{preview:file,idx:String(buttons.length)},isConnected:true,disabled:true,
      classList:{add:v=>classes.add(v),remove:v=>classes.delete(v),contains:v=>classes.has(v)},
      closest:s=>s==='.msg-gallery'?box:null,matches:()=>true,setAttribute(){},replaceChildren(){}}
    buttons.push(b)
    return b
  }
  c.syncPreviewScope(box)
  return {c,node,box,calls,buttons,add,opened,render:entry=>c.renderChatStreamHtml([{role:'user',kind:'message',...entry}],'demo','done')}
}

test('only structured attachments become previews, including empty phone messages and unavailable items',()=>{
  const {render}=fixture()
  const text='说明\n\n【附图】\n- [附图 1: fake.png] /fixture/fake.png'
  assert.doesNotMatch(render({text}),/data-preview|fake.png/)
  assert.doesNotMatch(render({text,images:[{path,unavailable:true}]}),/data-preview|fixture/)
  assert.match(render({text:'',imageUnavailable:true}),/暂不可用/)
  assert.match(render({text:'',imageCount:2}),/data-count="2"/)
  for(const text of ['', '请查看图片','请查看附图。']){
    const html=render({text,images:[{path}]})
    assert.match(html,/user media-only/)
    assert.match(html,/aria-label="附图 1"/)
    assert.doesNotMatch(html,/msg-body|data-name="a{64}/)
  }
  const mixed=render({text,images:[{path},{path:'/fixture/../fake.png'},{path,unavailable:true}]})
  assert.equal(mixed.match(/data-preview=/g).length,1)
  assert.doesNotMatch(mixed,/fake.png/)
  assert.equal(render({images:Array(11).fill({path})}).match(/data-preview=/g).length,10)
})

test('history accepts four raster formats within 5 MiB and rejects spoofed media',()=>{
  const {c}=fixture()
  for(const [mime,magic] of [['jpeg','\xff\xd8\xff'],['png','\x89PNG\r\n\x1a\n'],['gif','GIF89a'],['webp','RIFF0000WEBP']])
    assert.ok(c.validPreview('data:image/'+mime+';base64,'+Buffer.from(magic,'latin1').toString('base64')))
  assert.equal(c.validPreview(png.replace('png','gif')),false)
  assert.equal(c.validPreview('https://invalid.test/image.jpg'),false)
  for (const extra of [0,1]) {
    const bytes=Buffer.alloc(5*1024*1024+extra)
    bytes.write('GIF89a')
    assert.equal(c.validPreview('data:image/gif;base64,'+bytes.toString('base64')),extra===0)
  }
})

test('ten slots reuse identical reads, open the right slide, and discard revoked references',async()=>{
  const {c,box,calls,add,buttons,opened}=fixture()
  for(let i=0;i<10;i++)add(i===9?path:path+i)
  await c.loadPreviews(box)
  await c.loadPreviews(box)
  assert.equal(calls.length,10)
  assert.deepEqual(calls.at(-1),['mindflow.readImage',{pageId:'page',nodeId:'task',sessionHost:'device',expectedSessionId:'sid',path}])
  buttons[9].onclick()
  assert.deepEqual(opened,[[10,9]])
  add()
  await c.loadPreviews(box)
  assert.equal(calls.length,10)
  buttons.length=0
  c.prunePreviews(box)
  assert.equal(c.imagePreviewCache.size,0)
  add()
  await c.loadPreviews(box)
  assert.equal(calls.length,11)
})

test('failed preview waits for retry and late reads cannot cross history epoch, session or host',async()=>{
  const {c,node,box,calls,add}=fixture()
  const button=add()
  c.reply={}
  await c.loadPreviews(box)
  assert.match(button.innerHTML,/重试/)
  await c.loadPreviews(box)
  assert.equal(calls.length,1)
  c.reply={dataUrl:png}
  await c.loadPreviews(box,box,true)
  assert.equal(button._imgItem.dataUrl,png)
  assert.equal(calls.length,2)
  for(const change of [()=>box.history.epoch+='x',()=>node.orcaSessionId+='x',()=>node.sessionHost+='x']){
    const pending=Promise.withResolvers()
    c.reply=pending.promise
    const b=add(path+calls.length)
    const read=c.loadPreviews(box)
    change()
    assert.equal(c.syncPreviewScope(box),true)
    pending.resolve({dataUrl:png})
    await read
    assert.equal(b._imgItem,undefined)
    assert.equal(c.imagePreviewCache.size,0)
    b.isConnected=false
  }
})
