  const uploadFileLimit=15*1024*1024;
  const uploadLimitHint='未定位到本机路径，跨设备上传单文件上限 15 MB；本机大文件请直接粘贴路径或从 Finder 拖入';

  function attachmentTarget(page,node) {
    const host=[node?.host,node?.sessionHost,page?.projectHost].find(h=>h && h!=='auto') || 'auto';
    const nativeHost=ui.snap.hubMode==='remote-bridged'?ui.snap.hubConfig?.workerId:'local';
    const native=ui.snap.hubMode!=='standalone' && (isOrcaFrame || ['127.0.0.1','localhost','[::1]'].includes(location.hostname))
      && (host==='auto' || host==='local' || host===nativeHost);
    return {workDir:node?.workDir || page?.workDir || '',host:native?nativeHost:host,native};
  }

  // Capture DataTransfer synchronously: browser access expires when the listener returns.
  function transferFiles(dt,files=[...dt.files],keepUpload) {
    const paths=[];
    for (const type of ['text/uri-list','text/plain']) {
      for (const line of dt.getData(type).split(/\r?\n/)) {
        if (!/^file:\/\/\/(?!\/)/i.test(line)) continue;
        try { paths.push(decodeURIComponent(line.slice(7).split(/[?#]/)[0]).replace(/\/$/,'')); } catch {}
      }
      if (paths.length) break;
    }
    if (!files.length) return paths.map(filePath=>({filePath,name:filePath.split('/').pop()}));
    return files.map((file,i)=>{
      if (keepUpload?.(file)) return file;
      const path=file.path || paths[i];
      return path?.startsWith('/') && path.split('/').pop().normalize('NFC')===file.name.normalize('NFC')
        ? {filePath:path,name:file.name,size:file.size} : file;
    });
  }

  async function resolveFileBatch(files,target) {
    const unresolved=files.filter(f=>!f.filePath && !f.path && !f.upload);
    let result;
    if (unresolved.length) {
      const items=unresolved.map(({name,size,lastModified})=>({name,size,lastModified}));
      try {
        result=await callHub('clipboard.resolveDroppedFiles',{items,workDir:target.workDir,host:target.host});
      } catch { /* Older workers can still receive uploads. */ }
    }
    return files.map(file=>{
      if (file.upload) return file;
      if (/^(?:\.mindflow-)?bot-secrets\.json$/i.test(file.name)) throw Error('机器人凭据不能作为附件');
      const hit=result?.matches?.[unresolved.indexOf(file)];
      const filePath=file.filePath || file.path || hit?.filePath;
      if (filePath) return {filePath,name:file.name,size:hit?.size ?? file.size,
        host:file.host || hit?.host || (hit && result.host) || target.host};
      if (file.size>uploadFileLimit) throw Error(uploadLimitHint);
      return {upload:file,name:file.name,size:file.size};
    });
  }

  async function pickReferenceFiles(target,picker,chat=false) {
    if (!target.native) { picker.click(); return []; }
    try {
      const result=await callHub('vault.pickFiles',{defaultDir:target.workDir,chat});
      return result.cancelled?[]:result.files.map(f=>({...f,host:target.host}));
    } catch (err) {
      if (!/not supported|无法打开本机文件选择器/i.test(err.message)) throw err;
      picker.click();
      return [];
    }
  }
