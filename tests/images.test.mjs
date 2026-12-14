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
  for (const value of [null,{},Array(5).fill(png),[image('svg+xml','svg')],[image('png','GIF89a')],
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
