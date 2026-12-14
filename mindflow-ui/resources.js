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
          label:r.repoSlug?(input?'GitHub 仓库':'输出 → GitHub 仓库'):input?(r.url?'飞书输入':'文件输入'):'输出 → 飞书文档'};
        edges.push(edge);
        if (!links.has(id)) links.set(id,[]);
        links.get(id).push(edge);
      }
    }
    if (!render) return {edges};
    const free = [];
    for (const r of resources.values()) {
      const attached = links.get(r.id) || [];
      if (attached.length!==1) free.push(resourceCard(r,attached,true));
      else {
        const {task,direction} = attached[0];
        if (!positions.has(task.id)) positions.set(task.id,{upstream:[],downstream:[]});
        positions.get(task.id)[direction].push(resourceCard(r,attached,false));
      }
    }
    return {edges,positions,free:free.join('')};
  }

  function disconnectButton({task,r,direction},cls='mini-tool') {
    return `<button class="${cls}" data-action="disconnect-resource" data-task-id="${esc(task.id)}" data-resource-id="${esc(r.id)}" data-direction="${direction}" aria-label="断开连线" title="断开连线">×</button>`;
  }

  function resourceCaption(r) {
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
    return {badge:'本地文件',title:r.title,subtitle:[r.size && formatFileSize(r.size),folder || '/'].filter(Boolean).join(' · ')};
  }

  function resourceCard(r,links,free) {
    const id = esc(r.id), placed = free && r.freePosition && r.offset;
    const offset = (free || !r.freePosition) && r.offset;
    const style = offset ? `transform:translate(${Number(offset.x)}px,${Number(offset.y)}px)` : '';
    const {badge,title,subtitle} = resourceCaption(r);
    const logo = ICONS[r.resourceType];
    const open = r.repoSlug?'打开仓库':'打开文档';
    return `<div class="wf-node resource-node kind-${esc(r.resourceType)} ${placed?'free-resource':''}" id="wf-node-${id}" data-node-id="${id}" style="${style}">
      <span class="res-backdrop" aria-hidden="true">${logo}</span>
      ${links.length===1?disconnectButton(links[0],'unlink-port'):''}
      <div class="res-head">
        <span class="resource-badge">${logo}${badge}</span>
        ${r.branch?`<span class="res-branch" title="${esc(r.branch)}">⎇ ${esc(r.branch)}</span>`:''}
        <div class="resource-tools">
          ${r.url?`<a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" title="${open}" aria-label="${open}">${ICONS.external}</a>`:''}
          <button class="mini-tool" data-action="resource-details" data-node-id="${id}" aria-label="编辑资料" title="编辑资料">${ICONS.pencil}</button>
          <button class="mini-tool danger" data-action="remove-resource" data-node-id="${id}" aria-label="删除资料" title="删除资料">×</button>
        </div>
      </div>
      <button class="task-row" data-action="resource-details" data-node-id="${id}">
        <span class="res-title" title="${esc(title)}">${esc(title)}</span>
        <span class="res-sub" title="${esc(r.url || r.filePath)}">${esc(subtitle)}</span>
      </button>
      <button class="link-port" data-node-id="${id}" aria-label="连向任务"></button>
    </div>`;
  }

  function resourceChips(page,node) {
    return ['upstream','downstream'].map(direction=>{
      const refs = page.nodes.filter(r=>r.kind==='resource' && node[direction+'Ids']?.includes(r.id));
      if (!refs.length) return '';
      return `<span class="ins-meta-key">${direction==='upstream'?'输入':'输出'} · ${refs.length}</span>
        <div class="ins-meta-vals ${direction}">${refs.map(r=>`<span class="resource-chip">
          ${r.url?`<a href="${esc(r.url)}" title="${esc([r.repoSlug,r.url].filter(Boolean).join(' · '))}" target="_blank" rel="noopener noreferrer">${r.repoSlug?'GitHub · ':''}${esc(resourceCaption(r).title)} ↗</a>`:
            `<button data-action="resource-details" data-node-id="${esc(r.id)}">${esc(r.title)}</button>`}
          ${disconnectButton({task:node,r,direction},'chip-disconnect')}</span>`).join('')}</div>`;
    }).join('');
  }

  async function resourceMutation(pageId,op,params) {
    ui.snap = await callHub('mindflow.mutate',{pageId,op,...params});
    renderAll(true);
    return ui.snap.pages.find(p=>p.id===pageId);
  }

  async function changeResourceLink(task,r,direction) {
    if (task.kind==='resource') throw Error('请将资料节点连向 AI 任务节点');
    const remove = task[direction+'Ids']?.includes(r.id);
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
        return;
      }
    } catch {}
    if (manual) showToast('正文暂不可用，请检查飞书登录和访问权限');
  }

  function resourceDetails(id) {
    const page = activePage(), r = page.nodes.find(n=>n.id===id);
    if (!r) return;
    const links = resourceLayout(page,false).edges.filter(e=>e.r===r);
    openModal(`<div class="picker-head"><strong>资料节点详情</strong><button class="mini-tool" data-action="close-modal">${ICONS.close}</button></div>
      <label for="res-title">显示标题</label><input class="finder" id="res-title" maxlength="160" value="${esc(r.title)}">
      <label for="res-source">${r.repoSlug?'GitHub 仓库地址':r.url?'飞书文档链接':'文件路径 · '+esc(r.host)}</label><input class="finder" id="res-source" value="${esc(r.url || r.filePath)}">
      ${r.url?`<div class="tab-controls"><a href="${esc(r.url)}" target="_blank" rel="noopener noreferrer">↗ 打开${r.repoSlug?'仓库':'文档'}</a>
        ${r.repoSlug?'':'<button class="mini-tool" id="res-sync">重新同步飞书正文</button>'}</div>`:''}
      ${r.content?`<details><summary>正文预览</summary><pre class="res-preview">${esc(r.content)}</pre></details>`:''}
      ${links.map(edge=>`<div class="picker-head"><span>${edge.direction==='upstream'?'输入到':'接收输出自'} · ${esc(edge.task.title)}</span>${disconnectButton(edge)}</div>`).join('')}
      <div class="tab-controls"><button class="mini-tool danger" data-action="remove-resource" data-node-id="${esc(id)}">删除资料节点</button>
      <button id="res-save" class="icon-pill-btn primary">保存</button></div>`);
    if (r.resourceType==='feishu') byId('res-sync').onclick = ()=>inspectResource(page.id,r,true);
    byId('res-save').onclick = ()=>runUiTask(async()=>{
      const source = byId('res-source').value.trim(), title = byId('res-title').value.trim();
      const change = r.repoSlug ? {url:source} : r.url ? {url:documentLink(source).url} : {filePath:source};
      if (title!==r.title) change.title=title;
      const next = await resourceMutation(page.id,'updateResourceNode',{nodeId:id,...change});
      closeModal();
      if (r.resourceType==='feishu' && change.url!==r.url) void inspectResource(page.id,next.nodes.find(n=>n.id===id));
    });
  }

  async function addCanvasSource(page,text,params) {
    const link = text.match(/(?:https?:\/\/|ssh:\/\/git@github\.com\/|git@github\.com:)[^\s<>"']+/i)?.[0].replace(/[，。；、）】),.]+$/,'');
    if (/^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)/i.test(link)) {
      githubRepoLink(link);
      return resourceMutation(page.id,'addResourceNode',{resourceType:'github',url:link,...params});
    }
    if (!link) {
      const filePath = text.trim().replace(/^(['"])(.*)\1$/,'$2');
      if (params.connectDirection==='downstream' || !/^~?\//.test(filePath)) throw Error('请粘贴飞书链接、GitHub 仓库地址或完整文件路径');
      const result = await callHub('mindflow.createCanvasFileNode',{pageId:page.id,filePath,...params});
      ui.snap = result.snapshot;
      renderAll(true);
      return;
    }
    const doc = documentLink(link);
    const next = await resourceMutation(page.id,'addResourceNode',{resourceType:'feishu',...doc,...params});
    const r = next.nodes.find(n=>n.kind==='resource' && n.url===doc.url);
    if (r) void inspectResource(page.id,r);
  }

  async function addCanvasFiles(page,files,params) {
    if (!files.length || files.length>5) throw Error('每次请选择 1 到 5 个文件');
    if (files.some(f=>f.size>15*1024*1024)) throw Error('单个文件不能超过 15 MB');
    for (const [i,file] of files.entries()) {
      const dataUrl = await new Promise((resolve,reject)=>{
        const reader = new FileReader();
        reader.onload = ()=>resolve(reader.result);
        reader.onerror = ()=>reject(reader.error);
        reader.readAsDataURL(file);
      });
      const offset = params.offset && {...params.offset,y:params.offset.y+i*116};
      const result = await callHub('mindflow.createCanvasFileNode',{pageId:page.id,...params,offset,
        file:{name:file.name,mimeType:file.type,size:file.size,dataUrl}});
      ui.snap = result.snapshot;
      renderAll(true);
    }
  }

  function openResourceModal(task=null) {
    const page = activePage();
    openModal(`<div class="picker-head"><strong>${task?'为「'+esc(task.title)+'」连接下游节点':'添加资料 / 链接'}</strong>
      <button class="mini-tool" data-action="close-modal">${ICONS.close}</button></div>
      <label for="res-source">${task?'下游飞书文档链接或 GitHub 仓库（输出目标）':'飞书云文档链接、GitHub 仓库地址或本地文件'}</label>
      <input class="finder" id="res-source" placeholder="飞书 / Wiki、https://github.com/owner/repo 或 git@github.com:owner/repo.git">
      <label for="res-title">显示标题</label><input class="finder" id="res-title" maxlength="160" placeholder="留空自动读取标题">
      <button id="res-create" class="icon-pill-btn primary">${task?'连接下游飞书文档或仓库':'添加到画布'}</button>
      ${task?'<button class="mini-tool" id="res-child">或直接新建下游 AI 子任务 →</button>':
        '<label for="res-files">或选择本地文件（最多 5 个，每个 15 MB）</label><input type="file" id="res-files" multiple>'}`);
    const submit=byId('res-create'), input=byId('res-source');
    input.focus();
    submit.onclick=()=>runUiTask(async()=>{
      if (submit.disabled) return;
      submit.disabled=true;
      try {
        const files = byId('res-files')?.files;
        if (files?.length) await addCanvasFiles(page,[...files],{});
        else await addCanvasSource(page,input.value,{title:byId('res-title').value.trim(),connectToTaskId:task?.id,connectDirection:task?'downstream':'upstream'});
        if (submit.isConnected) closeModal();
      } finally { submit.disabled=false; }
    });
    for (const el of [input,byId('res-title')]) el.onkeydown=e=>{if (e.key==='Enter' && !e.isComposing) submit.click();};
    if (task) byId('res-child').onclick=()=>{closeModal();void runUiTask(()=>spawnChildBranch(task.id));};
  }

  function bindResourceDrop(stage) {
    const external = ev=>ev.target.closest('#map-area') && !ev.dataTransfer.types.includes('application/x-mindflow-ctx');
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
      const page = activePage(), dt = ev.dataTransfer;
      const task = ev.target.closest('.wf-node:not(.resource-node)');
      const bounds = byId('trees-root').getBoundingClientRect();
      const params = task ? {connectToTaskId:task.dataset.nodeId} :
        {offset:{x:(ev.clientX-bounds.left)/ui.zoom-100,y:(ev.clientY-bounds.top)/ui.zoom-36}};
      const files = [...dt.files], text = dt.getData('text/uri-list') || dt.getData('text/plain');
      void runUiTask(()=>files.length ? addCanvasFiles(page,files,params) : addCanvasSource(page,text,params));
    });
  }
  bindResourceDrop(byId('stage'));
