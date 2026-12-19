  // The selected project includes every mapped workspace, even those outside
  // the recent activity overview. Opening the list performs no file requests.
  ;(()=>{
    const trigger=document.createElement('button');
    trigger.className='icon-pill-btn';
    trigger.id='project-deliveries';
    trigger.title='项目交付中心';
    trigger.setAttribute('aria-label',trigger.title);
    trigger.setAttribute('aria-haspopup','dialog');
    trigger.innerHTML=ICONS.file+'<span class="hide-mobile-text">交付</span>';
    byId('mf-guide').before(trigger);

    const dialog=document.createElement('dialog');
    dialog.id='delivery-center';
    dialog.setAttribute('aria-labelledby','delivery-heading');
    dialog.innerHTML=`
      <header><div><small>项目交付中心</small><h2 id="delivery-heading"></h2></div>
        <button type="button" aria-label="关闭交付中心" autofocus>${ICONS.close}</button></header>
      <nav aria-label="交付范围"></nav>
      <input type="search" placeholder="搜索任务、文件、类型或网址" aria-label="搜索项目交付">
      <div class="delivery-results"></div>`;
    document.body.append(dialog);
    const results=dialog.querySelector('.delivery-results'),search=dialog.querySelector('input');
    const nav=dialog.querySelector('nav');
    dialog.querySelector('button').onclick=()=>dialog.close();
    dialog.addEventListener('keydown',event=>event.stopPropagation());
    let rows=[],scope=0,revision=0;
    dialog.onclose=()=>{ revision++; rows=[]; results.onclick=null; results.replaceChildren(); search.value=''; };

    trigger.onclick=()=>{
      const page=activePage();
      if (!page || pendingProject || ui.activeOverview) return showToast('请先选择一个项目下的子项目');
      const group=projectGroups(ui.snap).find(g=>g.items.some(i=>i.page===page));
      if (!group) return showToast('项目尚未加载');
      byId('delivery-heading').textContent=group.label;
      rows=[];
      for (const {page,label} of group.items) {
        if (!page) continue;
        for (const node of page.nodes) {
          if (isLegacyCodex(node)) continue;
          const items=taskDeliveries(page,node,turnFiles.items(page,node));
          for (const item of items) rows.push({item,page,node,label});
        }
      }
      rows.sort((a,b)=>Number(a.item.history)-Number(b.item.history));
      scope=0;
      render();
      dialog.showModal();
    };
    nav.onclick=event=>{
      const button=event.target.closest('button');
      if (!button) return;
      scope=Number(button.dataset.scope);
      render();
      nav.children[scope].focus();
    };
    search.oninput=render;

    function render() {
      revision++;
      const query=search.value.trim().toLowerCase();
      const matches=rows.filter(({item,node,label})=>
        [item.title,item.type,item.target,node.title,label].some(s=>s?.toLowerCase().includes(query)));
      const current=matches.filter(r=>!r.item.history).length;
      const counts=[matches.length,current,matches.length-current];
      nav.innerHTML=['全部','本轮','历史归档'].map((label,i)=>
        `<button data-scope="${i}" aria-pressed="${scope===i}">${label} ${counts[i]}</button>`).join('');
      const selected=matches.filter(r=>!scope || r.item.history===(scope===2));
      const tasks=new Set(selected.map(r=>r.node)).size;
      results.innerHTML=`<small role="status">${tasks} 个任务 · ${selected.length} 项${scope===1?' · 各任务最近完成的一轮':' · 同路径仅列当前文件'}</small>`+
        (selected.map(({item,node,label},i)=>{
          const web=item.kind==='url';
          return `<article>
            <small>${item.history?'历史归档':'本轮'} · ${esc(label)} / ${esc(node.title || '未命名任务')}</small>
            <div class="delivery-name"><b>${esc(item.type)}</b><strong>${esc(item.title)}</strong></div>
            <small dir="ltr">${esc(web?item.target:item.key)}</small>
            <div class="delivery-actions" data-index="${i}">${web?
              `<button value="web">打开网站 · ${esc(new URL(item.target).hostname)} ${ICONS.external}</button>`:
              '<button value="preview">只读预览</button><button value="save">下载</button>'}</div>
            <div class="delivery-content" role="status"></div>
          </article>`;
        }).join('') || '<p>暂无匹配的交付</p>');
      results.scrollTop=0;
      results.onclick=event=>{
        const button=event.target.closest('button');
        if (!button) return;
        const bar=button.parentElement;
        const row=selected[Number(bar.dataset.index)];
        if (button.value==='web') return openExternalUrl(row.item.target);
        void access(row,button.value,bar,revision);
      };
    }

    async function access({page,node,item},action,bar,version) {
      const content=bar.nextElementSibling;
      if (action==='preview' && content.querySelector('pre,img')) {
        content.replaceChildren();
        bar.firstElementChild.textContent='只读预览';
        return;
      }
      const fresh=()=>dialog.open && version===revision && bar.isConnected;
      const check=()=>{
        if (ui.snap.remoteUnavailable) throw Error('Hub 连接中断，请恢复后重试');
        const owner=ui.snap.pages.find(p=>p.id===page.id);
        const task=owner?.nodes.find(n=>n.id===node.id);
        if (!fresh() || !task || task.orcaSessionId!==node.orcaSessionId ||
          (task.workDir || owner.workDir)!==(node.workDir || page.workDir) ||
          !taskDeliveries(owner,task,turnFiles.items(owner,task)).some(f=>f.key===item.key && f.history===item.history))
          throw Error('交付已变化，请重新打开交付中心');
      };
      for (const b of bar.children) b.disabled=true;
      bar.firstElementChild.textContent='只读预览';
      content.textContent='正在核对文件…';
      try {
        check();
        const host=node.sessionHost || node.launchedHost || (node.host!=='auto' && node.host) || page.projectHost || 'local';
        const input={host,pageId:page.id,nodeId:node.id,expectedSessionId:node.orcaSessionId,
          workDir:node.workDir || page.workDir || '',filePath:item.link.path};
        if (!item.history) {
          const chat=await callHub('mindflow.readChat',{pageId:page.id,nodeId:node.id,sessionHost:host,expectedSessionId:node.orcaSessionId});
          const confirmed=chat.state==='done' && !chat.pendingQuestion &&
            (!chat.orcaSessionId || chat.orcaSessionId===node.orcaSessionId) &&
            collectTurnDeliverables({...chat,page,node}).find(f=>f.target===item.target);
          if (!confirmed) throw Error('当前会话无法确认该交付，请打开任务核对');
          if (chat.epoch && Number.isSafeInteger(confirmed.ordinal)) input.cursor={epoch:chat.epoch,before:confirmed.ordinal+1};
          check();
        }
        const image=/^(PNG|JPEG|JPG|GIF|WEBP)$/.test(item.type);
        const binary=/^(PDF|DOCX?|XLS[XM]?|PPTX?|ZIP|7Z|RAR|TAR|T?GZ|BZ2|XZ|MP[34]|MOV|M4[AV]|WAV|FLAC|AAC|OGG|WEBM|AVI|MKV|KEY|PAGES|NUMBERS|OD[STP]|EPUB|PSD|HEIC|TIFF?|BMP|ICO|AVIF)$/.test(item.type);
        if (binary && action==='preview') throw Error('此格式不支持在线预览，请下载后查看');
        if (action==='preview') {
          if (image) {
            const {dataUrl}=await callHub('mindflow.readImage',{...input,path:chatFilePath(item.link,input.workDir) || input.filePath});
            check();
            if (!/^data:image\/(png|jpeg|webp|gif);base64,[a-zA-Z0-9+/]+=*$/.test(dataUrl)) throw Error('无法确认图片格式');
            const img=document.createElement('img');
            img.alt=item.title;
            img.src=dataUrl;
            content.replaceChildren(img);
          } else {
            const {text,truncated,directory}=await callHub('mindflow.readTaskFile',input);
            check();
            if (directory || typeof text!=='string') throw Error('未获取到文件内容');
            const pre=document.createElement('pre');
            pre.textContent=text || '空文件';
            content.replaceChildren(pre);
            if (truncated) content.append('仅显示前 64 KB');
          }
          bar.firstElementChild.textContent='收起预览';
          return;
        }
        // Preview text may be truncated or re-encoded. Always download original bytes.
        const result=await callHub('mindflow.downloadTaskFile',{pageId:page.id,nodeId:node.id,
          expectedSessionId:node.orcaSessionId,filePath:item.link.filePath,cursor:input.cursor});
        check();
        if (!result || result.name!==item.title || !Number.isSafeInteger(result.size) ||
            result.size<0 || result.size>16*1024*1024 || result.directory || result.truncated ||
            result.base64?.length!==4*Math.ceil(result.size/3))
          throw Error('无法下载完整文件，请检查设备版本和归档权限');
        const blob=decode(result.base64);
        if (blob.size!==result.size) throw Error('文件不完整，请重试');
        const a=document.createElement('a');
        a.download=item.title;
        a.href=URL.createObjectURL(blob);
        a.click();
        setTimeout(()=>URL.revokeObjectURL(a.href),60000);
        content.textContent='已请求下载';
      } catch(error) {
        if (fresh()) content.textContent=error.message || '文件不可用';
      } finally {
        for (const b of bar.children) b.disabled=false;
      }
    }
    function decode(base64) {
      if (typeof base64!=='string') throw Error('原文件不可用');
      return new Blob([Uint8Array.from(atob(base64),c=>c.charCodeAt(0))],{type:'application/octet-stream'});
    }
  })();
