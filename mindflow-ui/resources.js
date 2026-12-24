  function resourceLayout(page,render=true) {
    const positions = new Map(), edges = [], resources = new Map();
    for (const n of page.nodes) if (n.kind==='resource') resources.set(n.id,n);
    const links = new Map();
    for (const task of page.nodes) {
      if (task.kind==='resource') continue;
      for (const direction of ['upstream','downstream']) for (const id of task[direction+'Ids'] || []) {
        const r = resources.get(id);
        if (!r) continue;
        const input = direction==='upstream';
        const edge = {task,r,direction,id:input?task.id:id,parentId:input?id:task.id,
          label:resourceEdgeLabel(r,input)};
        edges.push(edge);
        if (!links.has(id)) links.set(id,[]);
        links.get(id).push(edge);
      }
    }
    if (!render) return {edges};
    const free = [];
    for (const r of resources.values()) {
      const attached = links.get(r.id) || [];
      if (!attached.length || (r.freePosition && r.offset)) free.push(resourceCard(r,attached,true,page.id));
      else {
        const {task,direction} = attached.find(edge=>edge.task.id===r.anchorTaskId) || attached[0];
        if (!positions.has(task.id)) positions.set(task.id,{upstream:[],downstream:[]});
        positions.get(task.id)[direction].push(resourceCard(r,attached,false,page.id));
      }
    }
    return {edges,positions,free:free.join('')};
  }

  function resourceEdgeLabel(r,input) {
    if (r.resourceType==='web') return '网页 · 只读';
    if (r.resourceType==='hzpj') return input?'HZPJ 只读':'HZPJ 按指令更新';
    if (r.resourceType==='feishu-bot') return (input?'群聊 @ → ':'通知 → ')+r.title.slice(0,14);
    if (r.resourceType==='server') return (input?'服务器 · ':'部署 → ')+r.title.slice(0,14);
    if (r.repoSlug) return input?'资料 · GitHub':'交付 → GitHub';
    return input?(r.url?'资料 · 飞书':'资料 · 文件'):'交付 → 飞书';
  }

  function disconnectAttrs({task,r,direction},pageId) {
    return `data-action="disconnect-resource" data-page-id="${esc(pageId)}" data-task-id="${esc(task.id)}" data-resource-id="${esc(r.id)}" data-direction="${esc(direction)}"`;
  }

  function disconnectButton(edge,cls,pageId,label='') {
    return `<button type="button" class="${cls}" ${disconnectAttrs(edge,pageId)} aria-label="解除关联${label?'：'+esc(label):''}" title="解除关联">×</button>`;
  }

  function relationLabel(edge) {
    if (edge.r.resourceType==='feishu-bot') return (edge.direction==='upstream'?'群聊 @ → ':'下游通知 ← ')+edge.task.title;
    if (edge.r.resourceType==='web') return '上游 · 只读 → '+edge.task.title;
    if (edge.r.resourceType==='hzpj') return (edge.direction==='downstream'?'下游 · 按指令更新 ← ':'上游 · 只读 → ')+edge.task.title;
    return (edge.direction==='upstream'?'输入到 → ':'接收输出自 ← ')+edge.task.title;
  }

  function openResourceUnlinkMenu(anchor,pageId,resourceId) {
    const page=ui.snap.pages.find(p=>p.id===pageId);
    if (!page) return;
    const links=resourceLayout(page,false).edges.filter(e=>e.r.id===resourceId);
    if (!links.length) return;
    openPopMenuAt(anchor,'unlink-res:'+pageId+':'+resourceId,
      '<div class="pop-group-label">选择要解除的关联</div>'+links.map(edge=>
        `<button type="button" class="pop-item" ${disconnectAttrs(edge,pageId)}>${esc(relationLabel(edge))}</button>`).join(''));
  }

  function resourceCaption(r) {
    if (r.resourceType==='web') {
      const {hostname}=webLink(r.url);
      return {badge:'网页 · 只读',title:r.title,subtitle:r.title===hostname?'按需查阅 · 不同步正文':hostname};
    }
    if (r.resourceType==='hzpj') return {badge:'HZPJ 项目',title:r.projectId?r.title:'我的全部任务',subtitle:hzpjCaption(r.projectId)};
    if (r.resourceType==='feishu-bot') {
      const b=botById(r.botId);
      return {badge:'飞书机器人',title:b?.name || r.title,
        subtitle:b?[b.mode==='app'?'应用机器人':'Webhook',b.maskedToken,b.notifyOnQuestion?'含待确认提醒':''].filter(Boolean).join(' · '):'请重新配置机器人'};
    }
    if (r.resourceType==='server') return {badge:'服务器',title:r.title,
      subtitle:[r.sshTarget || r.deviceId,r.deployPath || '未指定目录'].join(' · ')};
    if (r.resourceType==='github') {
      const [owner,repo] = r.repoSlug.split('/');
      const alias = r.manualTitle && r.title!==r.repoSlug && r.title!==r.repoSlug+' ('+r.branch+')';
      return {badge:'GitHub',title:alias?r.title:repo,subtitle:alias?repo+' · '+owner:'@'+owner};
    }
    if (r.resourceType==='feishu') {
      const type = new URL(r.url).pathname.split('/')[1];
      const label = {wiki:'飞书 Wiki · 云文档',docx:'飞书 Docx · 云文档',sheets:'飞书表格',base:'飞书多维表格'}[type] || '飞书云文档';
      return {badge:'飞书文档',title:r.title,subtitle:label+(r.content?' · 已同步正文':'')};
    }
    const folder = r.filePath.split('/').slice(0,-1).filter(Boolean).slice(-2).join('/');
    return {badge:'本地文件',title:r.title,subtitle:[r.size && formatFileSize(r.size),!/(?:^|\/)(?:agent-session-attachments|attachments)\//.test(r.filePath) && '路径引用',folder || '/'].filter(Boolean).join(' · ')};
  }

  function resourceCard(r,links,free,pageId) {
    const id = esc(r.id), placed = free && r.freePosition && r.offset;
    const offset = (free || !r.freePosition) && r.offset;
    const style = offset ? `transform:translate(${Number(offset.x)}px,${Number(offset.y)}px)` : '';
    const {badge,title,subtitle} = resourceCaption(r);
    const hzpj=r.resourceType==='hzpj';
    const actionTitle=hzpj?'查看工作项':'编辑资料';
    const server=r.resourceType==='server';
    const bot=r.resourceType==='feishu-bot', config=bot && botById(r.botId);
    const logo=bot?ICONS.botBadge:server?ICONS.serverBadge:ICONS[r.resourceType];
    const status=server?serverStatus(ui.snap,r):'';
    const open = r.resourceType==='web'?'打开网页':r.repoSlug?'打开仓库':'打开文档';
    return `<div class="wf-node resource-node kind-${esc(r.resourceType)} ${placed?'free-resource':''}" id="wf-node-${id}" data-node-id="${id}" style="${style}">
      <span class="res-backdrop" aria-hidden="true">${bot?ICONS.botMark:server?ICONS.serverMark:logo}</span>
      ${links.length===1?disconnectButton(links[0],'unlink-port',pageId):links.length>1?
        `<button type="button" class="unlink-port" data-action="open-resource-unlink-menu" data-page-id="${esc(pageId)}" data-resource-id="${id}" title="解除关联（当前连接 ${links.length} 项）" aria-label="选择要解除的关联">×</button>`:''}
      <div class="res-head">
        <span class="resource-badge">${logo}${badge}</span>
        ${bot?`<span class="bot-status" data-state="${esc(config?.status || '')}">${botLabel(config)}</span>
          <small class="bot-policy">${!links.length?'未连接':links.some(e=>e.direction==='upstream')?'上游群聊':config?.notifyOnDone?'完成自动推送':config?.notifyOnQuestion?'待确认提醒':''}</small>`:''}
        ${server?`<span class="deploy-status">${deployDot(status)}${status} · ${r.sshTarget?'SSH':r.transport==='hub'?'Hub':r.deviceId==='local'?'本机':'设备'}</span>`:''}
        ${r.branch?`<span class="res-branch" title="${esc(r.branch)}">⎇ ${esc(r.branch)}</span>`:''}
        <div class="resource-tools">
          ${r.url?`<a${r.resourceType==='web'?' data-web-link':''} href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" title="${open}" aria-label="${open}">${ICONS.external}</a>`:''}
          <button class="mini-tool" data-action="resource-details" data-node-id="${id}" aria-label="${actionTitle}" title="${actionTitle}">${hzpj?ICONS.chevRight:ICONS.pencil}</button>
          <button class="mini-tool danger" data-action="remove-resource" data-node-id="${id}" aria-label="删除资料" title="删除资料">×</button>
        </div>
      </div>
      <button class="task-row" data-action="resource-details" data-node-id="${id}">
        <span class="res-title" title="${esc(title)}">${esc(title)}</span>
        <span class="res-sub"${hzpj?` data-hzpj-scope="${esc(r.projectId || '')}"`:''} title="${esc(r.url || r.filePath || subtitle)}">${esc(subtitle)}</span>
      </button>
      ${bot?`<button type="button" class="in-port" data-node-id="${id}" title="拖向任务卡片以绑定通知" aria-label="连接通知来源任务"></button>`:`<button class="link-port" data-node-id="${id}" aria-label="连向任务"></button>`}
    </div>`;
  }

  function resourceChips(page,node) {
    return ['upstream','downstream'].map(direction=>{
      const refs = page.nodes.filter(r=>r.kind==='resource' && node[direction+'Ids']?.includes(r.id));
      if (!refs.length) return '';
      return `<span class="ins-meta-key">${direction==='upstream'?(refs.some(r=>r.resourceType==='feishu-bot')?'上游输入':'提供资料'):'交付目标'} · ${refs.length}</span>
        <div class="ins-meta-vals ${direction}">${refs.map(r=>`<span class="resource-chip">
          ${r.url?`<a${r.resourceType==='web'?' data-web-link':''} href="${esc(r.url)}" title="${esc([r.repoSlug,r.url].filter(Boolean).join(' · '))}" target="_blank" rel="noopener noreferrer">${r.resourceType==='web'?'网页 · ':r.repoSlug?'GitHub · ':''}${esc(resourceCaption(r).title)} ↗</a>`:
            `<button data-action="resource-details" data-node-id="${esc(r.id)}">${r.resourceType==='hzpj'?esc(resourceEdgeLabel(r,direction==='upstream')+' · '+resourceCaption(r).title):esc(r.title)}</button>`}
          ${disconnectButton({task:node,r,direction},'chip-disconnect',page.id)}</span>`).join('')}</div>`;
    }).join('');
  }

  async function resourceMutation(pageId,op,params) {
    ui.snap = await callHub('mindflow.mutate',{pageId,op,...params});
    renderAll(true);
    return ui.snap.pages.find(p=>p.id===pageId);
  }

  async function changeResourceLink(task,r,direction) {
    if (isLegacyCodex(task)) throw Error('旧节点仅可查看历史或移除');
    if (task.kind==='resource') throw Error('请将资料节点连向 AI 任务节点');
    const remove = task[direction+'Ids']?.includes(r.id);
    if (!remove && r.resourceType==='web' && direction!=='upstream')
      return showToast('网页仅支持上游输入，请从任务左端连接网页');
    await resourceMutation(activePage().id,remove?'unlinkResource':'linkResource',{taskId:task.id,resourceId:r.id,direction});
    showToast(remove?'已断开资料连线':direction==='upstream'?'已关联输入资料':'已连接下游目标');
  }

  async function inspectResource(pageId,r,manual=false) {
    const {id:nodeId,url} = r;
    try {
      const result = await callHub('mindflow.inspectFeishuResource',{pageId,nodeId,url});
      if (result?.snapshot) {
        await reloadSnapshot();
        if (manual) showToast('飞书正文已同步');
        return result.snapshot.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
      }
    } catch {}
    if (manual) showToast('正文暂不可用，请检查飞书登录和访问权限');
  }

  function refreshResourceLinks(id) {
    const box=byId('res-links');
    if (!box || box.dataset.id!==id) return;
    const links=resourceLayout(activePage(),false).edges.filter(e=>e.r.id===id);
    const botId=activePage().nodes.find(n=>n.id===id)?.botId;
    const subtitle=byId('modal-panel')?.querySelector('.mf-head small');
    if (botId && subtitle && !byId('bot-inbox')) subtitle.textContent=botImpact(botId);
    box.hidden=!links.length;
    box.innerHTML=`<strong>流向关系 · ${links.length}</strong><div class="mf-chips">${links.map(edge=>
      `<span class="mf-relation ${edge.direction}">${edge.r.resourceType==='hzpj'?
        `<span class="hzpj-relation">${edge.direction==='downstream'?'下游关联 ← ':'上游输入 → '}${esc(edge.task.title)}<small>${hzpjUsage(edge.direction)}</small></span>`:
        `<span>${esc(relationLabel(edge))}</span>`}${disconnectButton(edge,'mf-remove',activePage().id)}</span>`
    ).join('')}</div>`;
  }

  function resourcePreview(content) {
    return content?`<details class="mf-disclosure"><summary>正文预览<small>已同步 · ${content.length.toLocaleString()} 字</small></summary>
      <pre class="res-preview">${esc(content)}</pre></details>`:'';
  }

  function resourceDetails(id) {
    const page=activePage(), r=page.nodes.find(n=>n.id===id);
    if (!r) return;
    if (r.resourceType==='hzpj') return openHzpj(page,{resource:r});
    if (r.resourceType==='feishu-bot') return botById(r.botId)?editBot(botById(r.botId),{nodeId:id}):showToast('机器人配置已移除');
    if (r.resourceType==='server') return editDeployTarget(r,true);
    const repo=r.resourceType==='github', doc=r.resourceType==='feishu';
    const web=r.resourceType==='web';
    const parse=repo?githubRepoLink:doc?documentLink:web?webLink:null;
    const sourceUrl=parse?parse(r.url || r.remoteUrl).url:'';
    openModal(`${formHead('资料节点详情',r.resourceType,resourceCaption(r).badge)}
      <div class="mf-body">
        <section class="mf-section">
          <label for="res-title">显示标题</label><input id="res-title" maxlength="160" value="${esc(r.title)}">
          <label for="res-source">${repo?'GitHub 仓库地址':doc?'飞书文档链接':web?'网页链接':'文件路径 · '+esc(r.host)}</label>
          <input id="res-source" value="${esc(sourceUrl || r.filePath)}">
          <div class="mf-chips">
            ${sourceUrl?`<a class="mf-action-pill"${web?' data-web-link':''} href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.external} 打开${repo?'仓库':web?'网页':'文档'}</a>`:
              `<button class="mf-action-pill" id="res-copy">${ICONS.copy} 复制路径</button>`}
            ${doc?'<button class="mf-action-pill" id="res-sync">⟳ 重新同步飞书正文</button>':''}
          </div>
          <div id="res-body">${resourcePreview(r.content)}</div>
        </section>
        <section class="mf-section" id="res-links" data-id="${esc(id)}"></section>
      </div>
      <footer class="mf-foot"><button class="mf-danger-btn" data-action="remove-resource" data-node-id="${esc(id)}">删除资料节点</button>
        ${formCancel}<button id="res-save" class="icon-pill-btn primary">保存</button></footer>`);
    refreshResourceLinks(id);
    const field=byId('res-source'), title=byId('res-title'), save=byId('res-save'), sync=byId('res-sync');
    let syncedTitle=r.title;
    if (sourceUrl) {
      const anchor=byId('modal-panel').querySelector('a.mf-action-pill');
      field.oninput=()=>{
        try { anchor.href=parse(field.value.trim()).url; }
        catch { anchor.removeAttribute('href'); }
        if (sync) sync.disabled=field.value.trim()!==sourceUrl;
      };
    } else byId('res-copy').onclick=()=>copyText(field.value,'路径已复制');
    if (sync) sync.onclick=async()=>{
      const label=sync.innerHTML;
      sync.disabled=true;
      sync.innerHTML=ICONS.spinner+' 同步中…';
      try {
        const updated=await inspectResource(page.id,r,true);
        if (updated && sync.isConnected) {
          byId('res-body').innerHTML=resourcePreview(updated.content);
          if (title.value===syncedTitle) title.value=updated.title;
          syncedTitle=updated.title;
        }
      } finally {sync.innerHTML=label;sync.disabled=field.value.trim()!==sourceUrl;}
    };
    save.onclick=()=>runUiTask(async()=>{
      const source=field.value.trim();
      const change=repo?{url:source}:parse?{url:parse(source).url}:{filePath:source};
      if (title.value.trim()!==syncedTitle) change.title=title.value.trim();
      save.disabled=true;
      try {
        const next=await resourceMutation(page.id,'updateResourceNode',{nodeId:id,...change});
        if (save.isConnected) closeModal();
        if (doc && change.url!==r.url) void inspectResource(page.id,next.nodes.find(n=>n.id===id));
      } finally {save.disabled=false;}
    });
  }

  // Preview and submission must agree. Keep dedicated integrations ahead of web links.
  function canvasSource(text) {
    const raw=text.trim();
    const link=raw.match(/(?:https?:\/\/|ssh:\/\/git@github\.com\/|git@github\.com:)[^\s<>"']+/i)?.[0].replace(/[，。；、）】),.]+$/,'');
    if (/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/i.test(link)) {
      const {repoSlug}=githubRepoLink(link);
      return {resourceType:'github',url:link,repoSlug};
    }
    const server=parseServerSource(raw);
    if (server) return {resourceType:'server',...server};
    if (link) {
      try { return {resourceType:'feishu',...documentLink(link)}; }
      catch { return {resourceType:'web',url:webLink(raw).url}; }
    }
    const filePath=raw.replace(/^(['"])(.*)\1$/,'$2');
    if (/^~?\//.test(filePath)) return {resourceType:'file',filePath};
    throw Error('请填写网页、飞书文档、GitHub 仓库、SSH 地址或完整文件路径');
  }

  async function addCanvasSource(page,text,params) {
    const hook=webhookSource(text);
    if (hook && params.connectDirection==='upstream') throw Error('Webhook 仅支持下游通知，群聊请使用上游应用机器人');
    if (hook) return editBot(null,{page,taskId:params.connectToTaskId,offset:params.offset,hook});
    const source=canvasSource(text);
    if (source.resourceType==='file') {
      if (params.connectDirection==='downstream') throw Error('文件仅支持上游输入');
      const {filePath}=source;
      const result = await callHub('mindflow.createCanvasFileNode',{pageId:page.id,filePath,...params});
      ui.snap = result.snapshot;
      renderAll(true);
      return;
    }
    if (source.resourceType==='web' && params.connectDirection==='downstream') {
      const task=page.nodes.find(n=>n.id===params.connectToTaskId);
      if (!task || page.id!==activePage()?.id) throw Error('请从任务左端添加网页');
      openResourceModal(task,true,params.offset,{url:text,title:params.title});
      return;
    }
    const connectDirection=params.connectDirection || (source.resourceType==='server'?'downstream':'upstream');
    const next=await resourceMutation(page.id,'addResourceNode',{...params,...source,connectDirection});
    if (source.resourceType!=='feishu') return;
    const r = next.nodes.find(n=>n.kind==='resource' && n.url===source.url);
    if (r) void inspectResource(page.id,r);
  }

  async function addCanvasFiles(page,files,params) {
    if (!files.length || files.length>5) throw Error('每次请选择 1 到 5 个文件');
    const target=attachmentTarget(page,page.nodes.find(n=>n.id===params.connectToTaskId));
    const batch=await resolveFileBatch(files,target);
    for (const [i,item] of batch.entries()) {
      const file=item.upload;
      const dataUrl = file && await new Promise((resolve,reject)=>{
        const reader = new FileReader();
        reader.onload = ()=>resolve(reader.result);
        reader.onerror = ()=>reject(reader.error);
        reader.readAsDataURL(file);
      });
      const offset = params.offset && {...params.offset,y:params.offset.y+i*116};
      const result = await callHub('mindflow.createCanvasFileNode',{pageId:page.id,...params,offset,
        ...(file?{file:{name:file.name,mimeType:file.type,size:file.size,dataUrl}}:item)});
      ui.snap = result.snapshot;
      renderAll(true);
    }
  }

  function describeSource(source,downstream) {
    switch (source.resourceType) {
      case 'github': return ICONS.github+' 已识别 GitHub 仓库 '+esc(source.repoSlug);
      case 'server': return ICONS.serverBadge+' 已识别 SSH 服务器 '+esc(source.sshTarget+' '+source.deployPath);
      case 'web': return ICONS.web+(downstream?' 网页仅支持上游输入，不能接收任务输出':' 网页 · 只读参考，仅提供链接，不同步正文');
      case 'file': return downstream?'文件仅支持上游输入':ICONS.file+' 已识别本地文件路径';
      case 'feishu': {
        const type=new URL(source.url).pathname.split('/')[1];
        return ICONS.feishu+' 已识别飞书 '+({wiki:'Wiki 云文档',docx:'Docx 云文档',docs:'云文档',base:'多维表格',sheets:'电子表格'})[type];
      }
    }
  }

  function openResourceModal(task=null,upstream=false,offset,draft) {
    const inputTask=upstream?task:null;
    const bindId=task?.id;
    if (upstream) task=null;
    const page=activePage();
    const targets=resolveDeployTargets(ui.snap);
    openModal(`${formHead(upstream?'添加上游输入资料':task?'连接下游资料':'添加资料 / 链接',task?'feishu':'paperclip')}
      <div class="mf-body">
        ${task?`<div class="mf-origin">${ICONS.branch}<span>接收输出自 · ${esc(task.title)}</span><button class="mini-tool" id="res-child">改建下游 Agent</button></div>`:''}
        ${inputTask?`<div class="mf-origin">输入到 · ${esc(inputTask.title)}</div>`:''}
        ${targets.length?`<section class="mf-section"><b>选择服务器</b><div class="mf-chips" id="deploy-choices">${targets.map(t=>deployChip(t,'quick-server')).join('')}</div></section>`:''}
        <button type="button" class="hzpj-entry" id="res-hzpj">${ICONS.hzpj} HZPJ 项目 <small>${hzpjUsage(task?'downstream':inputTask?'upstream':null)}</small>${ICONS.chevRight}</button>
        ${upstream?'':botChoices()}
        <section class="mf-section">
          <label for="res-source">SSH 服务器、飞书文档、GitHub 仓库${task?'':'、网页或文件路径'}</label>
          <input data-autofocus id="res-source" aria-describedby="res-detect" placeholder="${task?'粘贴输出目标链接或 SSH 地址':'粘贴网页、文档链接或路径'}">
          <small id="res-detect" aria-live="polite"></small>
          <label for="res-title">显示标题</label><input id="res-title" maxlength="160" placeholder="留空自动读取标题">
        </section>
        ${task?'':`<input type="file" id="res-files" multiple hidden>
          <button class="mf-dropzone" id="res-drop">${ICONS.paperclip}<span>拖拽本地文件到此处，或点击选择</span>
            <small>本机文件自动建立零拷贝路径引用（无大小限制）· 跨设备上传 ≤ 15 MB</small></button><div class="mf-chips" id="res-selected"></div>`}
      </div>
      <footer class="mf-foot">${formCancel}<button id="res-create" class="icon-pill-btn primary">${task?'连接输出资料':'添加到画布'}</button></footer>`);
    const submit=byId('res-create'), input=byId('res-source'), title=byId('res-title');
    const picker=byId('res-files'), drop=byId('res-drop'), list=byId('res-selected');
    const files=[];
    byId('res-hzpj').onclick=()=>{
      if (submit.disabled) return;
      if (files.length || input.value.trim() || title.value.trim()) return showToast('请先清空已填资料');
      openHzpj(page,{taskId:bindId,offset,direction:task?'downstream':'upstream'});
    };
    byId('modal-panel').querySelector('.bot-choices')?.addEventListener('click',e=>{
      const btn=e.target.closest('button');
      if (!btn || submit.disabled) return;
      if (files.length || input.value.trim() || title.value.trim()) return showToast('请先清空已填资料');
      if (!btn.dataset.botId) return editBot(null,{page,taskId:bindId,offset});
      submit.disabled=true;
      void runUiTask(async()=>{
        try { await placeBot(page,btn.dataset.botId,bindId,offset); if (submit.isConnected) closeModal(); }
        finally {submit.disabled=false;}
      });
    });
    byId('deploy-choices')?.addEventListener('click',ev=>{
      const chip=ev.target.closest('[data-target-id]');
      if (!chip || submit.disabled) return;
      if (files.length || input.value.trim() || title.value.trim()) return showToast('请先清空已填资料，再选择服务器');
      submit.disabled=true;
      void runUiTask(async()=>{
        try {
          await placeServer(page,targets.find(t=>t.id===chip.dataset.targetId),bindId,offset,upstream?'upstream':'downstream');
          if (submit.isConnected) closeModal();
        } finally {submit.disabled=false;}
      });
    });
    const initialLabel=submit.textContent;
    const intercept=value=>{
      const hook=webhookSource(value);
      if (!hook) return false;
      input.value='';
      if (upstream) {
        input.oninput();
        showToast('Webhook 仅支持下游通知，群聊请使用上游应用机器人');
      }
      else editBot(null,{page,taskId:bindId,offset,hook});
      return true;
    };
    if (task) input.onpaste=e=>{if (intercept(e.clipboardData.getData('text/plain'))) e.preventDefault();};
    input.oninput=()=>{
      if (intercept(input.value)) return;
      const hint=byId('res-detect');
      let source;
      try { source=canvasSource(input.value); }
      catch (error) { hint.textContent=/^https?:/i.test(input.value.trim())?error.message:input.value.trim()?'请检查链接或路径格式':''; }
      if (source) hint.innerHTML=describeSource(source,task);
      const web=source?.resourceType==='web';
      if (drop) drop.hidden=web;
      title.placeholder=web?'留空使用网站域名':'留空自动读取标题';
      submit.textContent=web?(task?'切换为上游输入':inputTask?'添加为上游输入':'添加网页'):
        source?.resourceType==='server'?(task?'绑定部署目标':'添加服务器'):initialLabel;
    };
    if (draft) {
      input.value=draft.url;
      title.value=draft.title;
      input.oninput();
    }
    if (task) byId('res-child').onclick=()=>spawnChildBranch(task.id);
    else {
      function paintFiles() {
        input.disabled=title.disabled=Boolean(files.length);
        list.innerHTML=files.map((file,i)=>`<span class="mf-relation"><span>${esc(file.name)} · ${formatFileSize(file.size)}</span>
          <button class="mf-remove" data-index="${i}" aria-label="移除 ${esc(file.name)}">×</button></span>`).join('');
      }
      const target=attachmentTarget(page,inputTask);
      function choose(batch) {
        if (input.value.trim()) return showToast('请先清空链接或路径，再添加本地文件');
        if (!batch.length || submit.disabled) return;
        if (batch.length+files.length>5) return showToast('最多 5 个文件');
        submit.disabled=drop.disabled=true;
        void runUiTask(async()=>{
          try {
            files.push(...await resolveFileBatch(batch,target));
            if (list.isConnected) paintFiles();
          } finally { submit.disabled=drop.disabled=false; }
        });
      }
      list.onclick=e=>{
        const remove=e.target.closest('[data-index]');
        if (remove) {files.splice(Number(remove.dataset.index),1);paintFiles();}
      };
      drop.onclick=()=>runUiTask(async()=>choose(await pickReferenceFiles(target,picker)));
      input.onpaste=e=>{
        const batch=transferFiles(e.clipboardData);
        if (batch.length) { e.preventDefault();choose(batch); }
        else if (intercept(e.clipboardData.getData('text/plain'))) e.preventDefault();
      };
      picker.onchange=()=>{choose([...picker.files]);picker.value='';};
      for (const type of ['dragover','dragleave','drop']) drop.addEventListener(type,e=>{
        e.preventDefault();e.stopPropagation();
        drop.classList.toggle('hover',type==='dragover');
        if (type==='drop') choose(transferFiles(e.dataTransfer));
      });
    }
    submit.onclick=()=>runUiTask(async()=>{
      if (submit.disabled) return;
      submit.disabled=true;
      try {
        if (files.length) await addCanvasFiles(page,files.slice(),{connectToTaskId:bindId,offset});
        else await addCanvasSource(page,input.value,{title:title.value.trim(),connectToTaskId:bindId,offset,connectDirection:task?'downstream':'upstream'});
        if (submit.isConnected) closeModal();
      } finally {submit.disabled=false;}
    });
    for (const el of [input,title]) el.onkeydown=e=>{if (e.key==='Enter' && !e.isComposing) submit.click();};
  }

  function bindResourceDrop(stage) {
    const external = ev=>ev.target.closest('#map-area') && !ev.dataTransfer.types.includes('application/x-mindflow-ctx');
    document.addEventListener('paste',ev=>{
      if (ev.defaultPrevented || ui.activeOverview || ui.inspectorOpen || modal.open || ev.target.closest('input,textarea,[contenteditable]')) return;
      const page=activePage(),files=transferFiles(ev.clipboardData);
      if (!page) return;
      if (files.length) {
        ev.preventDefault();
        return void runUiTask(()=>addCanvasFiles(page,files,{}));
      }
      const hintText=ev.clipboardData.getData('text/plain');
      const target=attachmentTarget(page);
      if (!target.native || !hintText || !hintText.split(/\r?\n/).every(s=>/^[^/]{1,200}\.\w{1,12}$/.test(s))) return;
      void runUiTask(async()=>{
        const {files:refs}=await callHub('clipboard.readFiles',{host:target.host,hintText,pathsOnly:true});
        if (refs?.length && activePage()?.id===page.id) await addCanvasFiles(page,refs,{});
      });
    });
    stage.addEventListener('dragover',ev=>{
      if (!external(ev)) return;
      ev.preventDefault();
      stage.classList.add('dropping-resource');
    });
    stage.addEventListener('dragleave',ev=>{
      if (!stage.contains(ev.relatedTarget)) stage.classList.remove('dropping-resource');
    });
    stage.addEventListener('drop',ev=>{
      stage.classList.remove('dropping-resource');
      if (!external(ev)) return;
      ev.preventDefault();
      const task = ev.target.closest('.wf-node:not(.resource-node)');
      if (ui.activeOverview && !task) return showToast('请将资料拖到目标任务卡片上');
      if (ui.activeOverview) useOverviewOwner(task.closest('.overview-partition').dataset.pageId);
      const page = activePage(), dt = ev.dataTransfer;
      const bounds = byId('trees-root').getBoundingClientRect();
      const params = task ? {connectToTaskId:task.dataset.nodeId} :
        {offset:{x:(ev.clientX-bounds.left)/ui.zoom-100,y:(ev.clientY-bounds.top)/ui.zoom-36}};
      const files = transferFiles(dt), text = dt.getData('text/uri-list') || dt.getData('text/plain');
      void runUiTask(()=>files.length ? addCanvasFiles(page,files,params) : addCanvasSource(page,text,params));
    });
  }
  bindResourceDrop(byId('stage'));
