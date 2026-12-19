import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {execFileSync} from 'node:child_process'

function build(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mindflow-qr-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const src=new URL('../',import.meta.url)
  const copy=name=>fs.cpSync(new URL(name,src),path.join(dir,name),{recursive:true})
  copy('scripts/build-mindflow.mjs')
  copy('mindflow-ui')
  for (const file of fs.readdirSync(new URL('mindflow-hub/',src))) {
    if (file.endsWith('.mjs')) copy('mindflow-hub/'+file)
  }
  for (const sub of ['mindflow-hub/public','context-dock-plugin/src']) fs.mkdirSync(path.join(dir,sub),{recursive:true})
  const run=(...args)=>execFileSync(process.execPath,['scripts/build-mindflow.mjs',...args],{cwd:dir,env:{HOME:dir}})
  for (const name of ['mobile','commands']) fs.rmSync(path.join(dir,'mindflow-ui/'+name+'.js'),{force:true})
  run()
  for (const name of ['mobile','commands']) fs.writeFileSync(path.join(dir,'mindflow-ui/'+name+'.js'),'/* fixture-'+name+' */')
  run()
  run('--check')
  const html=fs.readFileSync(path.join(dir,'mindflow-hub/public/index.html'),'utf8')
  assert.equal(html,fs.readFileSync(path.join(dir,'context-dock-plugin/src/editor.html'),'utf8'))
  for (const name of ['mobile','commands']) assert.equal(html.split('/* fixture-'+name+' */').length,2)
  assert.match(html,/Copyright \(c\) 2009 Kazuhiko Arase/)
  const script=html.match(/globalThis\.mobileQrSvg = [\s\S]*?\n\}\)\(\);/)[0]
  const ctx={}
  vm.runInNewContext('"use strict";'+script,ctx)
  return ctx.mobileQrSvg
}

test('offline pairing bundle exposes a QR function and embeds no untrusted markup',t=>{
  const qr=build(t)
  const svg=qr('http://192.168.0.5:41234/#dummy"><script>alert(1)</script>')
  assert.doesNotMatch(svg,/dummy|script|href|192\.168|100%|onload/i)
  assert.match(svg,/^<svg .*shape-rendering="crispEdges"/)
  const size=svg.match(/viewBox="0 0 (\d+) \d+"/)[1]
  assert.ok(svg.includes('<rect width="'+size+'" height="'+size+'" fill="white"'))
  assert.match(svg,/<path d="M20,20/)
  for (const bad of [null,'javascript:alert(1)','http://example.invalid/#'+'x'.repeat(513)]) assert.throws(()=>qr(bad))
})

test('macOS Core Image reads the rendered pairing SVG including every fragment byte',
  {skip:process.platform!=='darwin',timeout:90000},t=>{
    const qr=build(t)
    const dir=fs.mkdtempSync('/tmp/mindflow-qr-swift-')
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
    const urls=[24,32,43,64,100].map(n=>'http://192.168.100.101:54321/#'+'aBc_-123'.repeat(16).slice(0,n))
    const files=urls.map((url,i)=>{
      const file=path.join(dir,i+'.svg')
      fs.writeFileSync(file,qr(url))
      return file
    })
    fs.writeFileSync(path.join(dir,'decode.swift'),`
      import AppKit
      import CoreImage
      let detector = CIDetector(ofType: CIDetectorTypeQRCode,
        context: CIContext(options: [.useSoftwareRenderer:true]),
        options: [CIDetectorAccuracy:CIDetectorAccuracyHigh])!
      for file in CommandLine.arguments.dropFirst() {
        guard let image = NSImage(contentsOfFile:file), let data = image.tiffRepresentation,
          let ci = CIImage(data:data), let qr = detector.features(in:ci).first as? CIQRCodeFeature,
          let text = qr.messageString else { exit(2) }
        print(text)
      }
    `)
    const decoded=execFileSync('/usr/bin/xcrun',['swift','-module-cache-path',dir+'/cache','decode.swift',...files],
      {cwd:dir,env:{HOME:dir,TMPDIR:dir,PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:80000})
    assert.deepEqual(decoded.trim().split('\n'),urls)
  })
