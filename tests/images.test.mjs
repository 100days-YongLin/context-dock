import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {validateIncomingImages,saveIncomingImages,formatPromptWithImages,validateIncomingFiles,saveIncomingFiles,formatPromptWithAttachments,readChatImageDataUrl} from '../mindflow-hub/images.mjs'

const image=(type,magic,size=0)=>{
  const data=Buffer.concat([Buffer.from(magic,'latin1'),Buffer.alloc(size)])
  return {name:'../../file.png',dataUrl:'data:image/'+type+';base64,'+data.toString('base64')}
}
const png=image('png','\x89PNG\r\n\x1a\n')
const mb=1024*1024

test('image validation checks types, base64, signatures and decoded message limits',()=>{
  assert.equal(validateIncomingImages([png,image('jpeg','\xff\xd8\xff'),image('webp','RIFF1234WEBP'),image('gif','GIF89a')]).length,4)
  assert.equal(validateIncomingImages(Array(10).fill(png)).length,10)
  assert.throws(()=>validateIncomingImages(Array(11).fill(png)),/10 张图片/)
  for (const value of [null,{},[image('svg+xml','svg')],[image('png','GIF89a')],
    [{...png,type:'image/jpeg'}],[{dataUrl:png.dataUrl+'?'}],[image('jpeg','text')]]) {
    assert.throws(()=>validateIncomingImages(value))
  }
  assert.throws(()=>validateIncomingImages([image('gif','GIF89a',5*mb)]),/5MB/)
  const large=image('jpeg','\xff\xd8\xff',4*mb)
  assert.throws(()=>validateIncomingImages([large,large]),/8MB/)
})

test('atomic attachment writes and preview boundaries include symlinks, traversal, type and size',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mf-images-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  const attachmentDir=path.join(root,'attachments')
  const [file]=saveIncomingImages([png],{attachmentDir})
  const read=p=>readChatImageDataUrl(p,{allowedDirs:[attachmentDir],dbPath:''})
  assert.equal(path.dirname(file.path),attachmentDir)
  assert.match(path.basename(file.path),/^mindflow-paste-\d+-[a-f0-9]{8}\.png$/)
  assert.equal((await read(file.path)).dataUrl,png.dataUrl)
  const outside=path.join(root,'outside.png')
  fs.copyFileSync(file.path,outside)
  fs.symlinkSync(outside,path.join(attachmentDir,'link'))
  await assert.rejects(read(attachmentDir+'/../outside.png'))
  await assert.rejects(read(path.join(attachmentDir,'link')))
  fs.writeFileSync(file.path,'text')
  await assert.rejects(read(file.path))
  fs.copyFileSync(outside,file.path)
  fs.truncateSync(file.path,8*mb+1)
  await assert.rejects(read(file.path))
})

test('attachments unpack without leaking paths from launch or steer messages',()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/messages.js',import.meta.url),'utf8')
  const context=vm.createContext({})
  vm.runInContext(source.split('  const markdown =')[0],context)
  const images=[{name:'图 1.png',path:'/Library/Application Support/orca/test.png'}]
  const raw='诊断\n第二行'
  const envelope='【当前节点任务：任务】\n'+raw+'\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
  for (const base of [raw,envelope]) {
    const text=formatPromptWithImages(base,images)
    assert.equal(context.unpackPrompt(text),raw)
    assert.equal(context.extractMessageImages(text).images[0].path,images[0].path)
  }
  assert.equal(context.unpackPrompt(formatPromptWithImages('',images)),'请查看附图。')
  assert.equal(context.unpackPrompt('说明\n\n【附图】\n示例'),'说明\n\n【附图】\n示例')
})

test('arbitrary file attachments (PDF, Markdown, code) save atomically and unpack cleanly alongside images', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-files-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const attachmentDir = path.join(root, 'attachments')
  const pdfBytes = Buffer.from('%PDF-1.7 sample proposal content', 'utf8')
  const mdBytes = Buffer.from('# 研究方案\n- 第一步\n- 第二步', 'utf8')
  const incoming = [
    { name: '../../博士开题报告.pdf', mimeType: 'application/pdf', dataUrl: 'data:application/pdf;base64,' + pdfBytes.toString('base64') },
    { name: 'notes.md', mimeType: '', dataUrl: 'data:;base64,' + mdBytes.toString('base64') }
  ]
  assert.equal(validateIncomingFiles(incoming).length, 2)
  const savedFiles = saveIncomingFiles(incoming, { attachmentDir })
  assert.equal(savedFiles.length, 2)
  assert.equal(savedFiles[0].name, '博士开题报告.pdf')
  assert.equal(fs.readFileSync(savedFiles[0].path, 'utf8'), '%PDF-1.7 sample proposal content')
  assert.equal(fs.readFileSync(savedFiles[1].path, 'utf8'), '# 研究方案\n- 第一步\n- 第二步')

  const savedImages = saveIncomingImages([png], { attachmentDir })
  const source = fs.readFileSync(new URL('../mindflow-ui/messages.js', import.meta.url), 'utf8')
  const context = vm.createContext({})
  vm.runInContext(source.split('  const markdown =')[0], context)

  const body = '请结合这份 PDF 与笔记给出修订意见'
  const envelope = '【当前节点任务：文献审读】\n' + body + '\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
  const full = formatPromptWithAttachments(envelope, savedImages, savedFiles)
  assert.equal(context.unpackPrompt(full), body)
  const unpacked = context.extractMessageImages(full)
  assert.equal(unpacked.images.length, 1)
  assert.equal(unpacked.files.length, 2)
  assert.equal(unpacked.files[0].name, '博士开题报告.pdf')
})

test('chat image gallery cleans paste hashes and builds bento gallery markup safely', () => {
  const runtimeSrc = fs.readFileSync(new URL('../mindflow-ui/runtime.js', import.meta.url), 'utf8')
  const chatImgSrc = fs.readFileSync(new URL('../mindflow-ui/chat-images.js', import.meta.url), 'utf8')
  const escFn = runtimeSrc.match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0]
  const cleanFn = chatImgSrc.match(/function cleanImageDisplayName\([\s\S]*?\n  \}/)[0]
  const markupFn = chatImgSrc.match(/function imageMarkup\([\s\S]*?\n  \}/)[0]
  const ctx = vm.createContext({ ICONS: { image: '<svg class="ico"></svg>' } })
  const api = vm.runInContext(`${escFn}\n${cleanFn}\n${markupFn}\n;({ cleanImageDisplayName, imageMarkup })`, ctx)

  assert.equal(api.cleanImageDisplayName('mindflow-paste-1797219699513-1272ff57.png', 0), '附图 1')
  assert.equal(api.cleanImageDisplayName('orca-paste-1796905577226-70b932af-f23b.png', 1), '附图 2')
  assert.equal(api.cleanImageDisplayName('image.png', 2), '附图 3')
  assert.equal(api.cleanImageDisplayName('韩系组件规范图.png', 0), '韩系组件规范图.png')

  assert.equal(api.imageMarkup([]), '')
  const single = api.imageMarkup([{ name: 'image.png', path: '/tmp/mindflow-paste-1797219699513-1272ff57.png' }])
  assert.match(single, /class="msg-gallery" data-count="1"/)
  assert.match(single, /附图 1/)
  assert.doesNotMatch(single, /［附图/)

  const multi = api.imageMarkup([
    { name: 'a.png', path: '/tmp/a.png' },
    { name: 'b.png', path: '/tmp/b.png' },
    { name: 'c.png', path: '/tmp/c.png' }
  ])
  assert.match(multi, /class="msg-gallery" data-count="3"/)
})

test('view runs respect journal boundaries, shell status and explicit preparation identity',()=>{
  const src=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  const scan=vm.runInNewContext(src.slice(src.indexOf('  function imageViewRuns'),src.indexOf('  // History is a read-only excerpt'))+';imageViewRuns')
  const view={role:'assistant',text:'Viewed image',imageOperation:'view',images:[{path:'/demo/input.png'}]}
  const shell={kind:'tool',name:'shell',state:'completed',ordinal:2}
  const next={...view,ordinal:3,imagePreparationOrdinal:2}
  assert.equal(scan([view,shell,next]).runs.get(0).count,2)
  for (const other of [{...shell,state:'failed'},{...shell,state:'running'},{...shell,exitCode:1},
    {...shell,name:'search'},{...shell,ordinal:1},{...view,role:'user'},{...view,text:'正文'},
    {...view,imageOperation:'generate'},{kind:'error',text:'失败'}]) {
    assert.equal(scan([view,other,next]).runs.size,0)
  }
  assert.equal(scan([view,shell,view]).runs.size,0)
  assert.equal(scan([view,shell,{...next,imagePreparationOrdinal:1}]).runs.size,0)
  assert.equal(scan([shell,{...shell,ordinal:2},next,view]).runs.get(1).count,2)
})
