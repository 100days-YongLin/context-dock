import {execFile} from 'node:child_process'
import {createHash,X509Certificate} from 'node:crypto'
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises'
import {isIPv4} from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {promisify} from 'node:util'

const run=promisify(execFile)

// Use the Mac's system LibreSSL, never a PATH lookup or the web gateway's
// long-lived certificate. mkdtemp creates a private directory (0700).
export async function androidTLS(address) {
  if (!isIPv4(address)) throw Error('无效的手机连接地址')
  const dir=await mkdtemp(path.join(os.tmpdir(),'mindflow-tls-'))
  try {
    await writeFile(path.join(dir,'req.cnf'),[
      '[req]','distinguished_name=dn','x509_extensions=ext','[dn]','[ext]',
      'basicConstraints=critical,CA:FALSE','keyUsage=critical,digitalSignature,keyEncipherment',
      'extendedKeyUsage=serverAuth','subjectAltName=IP:'+address,''
    ].join('\n'),{mode:0o600})
    const file=path.join(dir,'key.pem')
    await writeFile(file,'',{flag:'wx',mode:0o600})
    const {stdout:cert}=await run('/usr/bin/openssl',[
      'req','-newkey','rsa:2048','-x509','-nodes','-sha256','-days','1',
      '-config','req.cnf','-subj','/CN=MindFlow Mac','-keyout','key.pem'
    ],{cwd:dir,timeout:10000,env:{OPENSSL_CONF:path.join(dir,'req.cnf'),HOME:dir}})
    const leaf=new X509Certificate(cert)
    if (!leaf.checkIP(address) || !leaf.verify(leaf.publicKey)) throw Error('临时证书校验失败')
    return {fp:createHash('sha256').update(leaf.raw).digest('hex'),
      config:{cert,key:await readFile(file),minVersion:'TLSv1.2'}}
  } finally {
    await rm(dir,{recursive:true,force:true})
  }
}
