  // Personal rows live only in this page. Never decorate the shared graph with them.
  let hzpjScopes=null, hzpjPending=null, hzpjCheckedAt=0;
  function localHzpj() {
    return !isOrcaFrame && location.protocol==='http:' && ['127.0.0.1','localhost'].includes(location.hostname)
      && ['local','remote-bridged'].includes(ui.snap?.hubMode);
  }

  function hzpjGroups(items,projects=[]) {
    const scopes=new Map([['',{title:'我的全部任务',items}]]);
    for (const {id,name} of projects) {
      if (id && name && !scopes.has(id)) scopes.set(id,{title:name,items:[]});
    }
    for (const item of items) {
      const {projectId,projectName}=item;
      if (!projectId || !projectName) continue;
      if (!scopes.has(projectId)) scopes.set(projectId,{title:projectName,items:[]});
      scopes.get(projectId).items.push(item);
    }
    return scopes;
  }

  function hzpjCaption(projectId) {
    if (!localHzpj()) return '请在本机打开';
    if (!hzpjScopes) return hzpjCheckedAt?'未连接 · 点击重试':'正在读取待办…';
    return (hzpjScopes.get(projectId || '')?.items.length || 0)+' 项待办 · 查看工作项';
  }

  function refreshHzpj(force=false) {
    if (!localHzpj()) {
      hzpjScopes=null;
      hzpjCheckedAt=0;
      return;
    }
    if (hzpjPending) return hzpjPending;
    if (!force && Date.now()-hzpjCheckedAt<30000) return;
    hzpjPending=callHub('mindflow.hzpjOverview').then(({items,projects})=>{
      hzpjScopes=localHzpj() && Array.isArray(items)?hzpjGroups(items,projects):null;
    }).catch(()=>{hzpjScopes=null;}).finally(()=>{
      hzpjPending=null;
      hzpjCheckedAt=Date.now();
      for (const el of document.querySelectorAll('[data-hzpj-scope]')) {
        el.title=el.textContent=hzpjCaption(el.dataset.hzpjScope);
      }
      if (modal.open) byId('hzpj-list')?.dispatchEvent(new Event('hzpj-refresh'));
    });
    return hzpjPending;
  }

  function hzpjRow({wiNumber,title,status,projectName}) {
    const code=encodeURIComponent(wiNumber);
    const content=`<span><strong>${esc(title)}</strong><small>${esc(projectName)} · ${esc(wiNumber)}</small></span><small>${esc(status)}</small>`;
    if (!code || code==='.' || code==='..') return `<div class="hzpj-row">${content}</div>`;
    return `<a class="hzpj-row" href="https://hzpj.sealoshzh.site/wi/${esc(code)}" target="_blank" rel="noopener noreferrer">${content}${ICONS.external}</a>`;
  }

  function hzpjUsage(direction) {
    if (direction==='downstream') return '可按指令更新事项、提交交付物';
    if (direction==='upstream') return '只读输入 · 查看项目工作项';
    return '我的全部任务或指定项目';
  }

  function openHzpj(page,{resource,taskId,offset,direction='upstream'}={}) {
    const local=localHzpj(), adding=!resource && local;
    const task=page.nodes.find(n=>n.id===taskId);
    const heading=resource?resourceCaption(resource).title:task?'连接 HZPJ 项目':'添加 HZPJ 项目';
    const origin=task?(direction==='downstream'?'下游关联':'上游输入')+' · '+task.title:'HZPJ 项目';
    const usage=task?hzpjUsage(direction):resource?'权限按各条连线区分':hzpjUsage();
    const subtitle=origin+' · '+usage+(task && direction==='upstream'?'':'。连线不会自动写入');
    openModal(`${formHead(heading,'hzpj',subtitle)}
      <div class="mf-body">
        ${adding?'<section class="mf-section"><label for="hzpj-project">项目范围</label><select id="hzpj-project" disabled></select><small>画布仅保存项目引用，待办明细仅在本机显示。</small></section>':''}
        <section class="mf-section">
          <div class="hzpj-bar"><strong id="hzpj-total" aria-live="polite">正在读取待办…</strong>
            ${local?'<button class="mf-action-pill" id="hzpj-refresh">刷新</button>':''}</div>
          <div id="hzpj-list"></div>
        </section>
        ${resource?`<section class="mf-section" id="res-links" data-id="${esc(resource.id)}" hidden></section>`:''}
      </div>
      <footer class="mf-foot">${adding?formCancel+`<button class="icon-pill-btn primary" id="hzpj-add" disabled>${task?'确认连接':'添加到画布'}</button>`:'<button class="icon-pill-btn" data-action="close-modal">关闭</button>'}</footer>`);
    if (resource) refreshResourceLinks(resource.id);
    const list=byId('hzpj-list'), total=byId('hzpj-total'), select=byId('hzpj-project');
    const submit=byId('hzpj-add'), refresh=byId('hzpj-refresh');
    let saving=false, selectedId=resource?.projectId || '';
    function paint() {
      const scopes=localHzpj()?hzpjScopes:null;
      const id=selectedId;
      if (select) {
        select.replaceChildren();
        if (scopes) for (const [key,scope] of scopes) select.add(new Option(scope.title+' · '+scope.items.length,key));
        select.value=id;
        select.disabled=!scopes || saving;
        submit.disabled=saving || !scopes?.has(select.value) || select.selectedIndex<0;
      }
      if (!scopes) {
        total.textContent=localHzpj()?'HZPJ 未连接':'请在本机打开';
        list.textContent=localHzpj()?'请检查本机 HZPJ 个人助手配置和网络连接后刷新。':'请使用本机 Dashboard 查看个人待办。';
        return;
      }
      if (select && !scopes.has(id)) {
        total.textContent='该项目已不在可选范围内';
        list.textContent='请重新选择项目范围。';
        return;
      }
      const items=scopes.get(id)?.items || [];
      total.textContent=items.length+' 项待办';
      list.innerHTML=items.length?items.map(hzpjRow).join(''):'当前范围暂无待办';
    }
    if (!local) return paint();
    list.addEventListener('hzpj-refresh',paint);
    refresh.onclick=async()=>{
      refresh.disabled=true;
      refresh.textContent='刷新中…';
      if (submit) submit.disabled=true;
      if (select) select.disabled=true;
      await refreshHzpj(true);
      refresh.disabled=false;
      refresh.textContent='刷新';
    };
    if (select) {
      select.onchange=()=>{selectedId=select.value; paint();};
      submit.onclick=()=>runUiTask(async()=>{
        const projectId=select.value, scope=hzpjScopes?.get(projectId);
        if (!scope || submit.disabled || !localHzpj() || activePage()?.id!==page.id) return;
        saving=submit.disabled=select.disabled=refresh.disabled=true;
        try {
          await resourceMutation(page.id,'addResourceNode',{resourceType:'hzpj',projectId,title:scope.title,
            connectToTaskId:taskId,connectDirection:direction,offset});
          if (submit.isConnected) closeModal();
        } finally {
          saving=refresh.disabled=false;
          if (submit.isConnected) paint();
        }
      });
    }
    void refresh.onclick();
  }
