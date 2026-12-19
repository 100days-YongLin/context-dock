  // CLI catalog entries belong to one device. An Orca key can have the same spelling.
  function directStatusLabel(host,agent) {
    if (!host?.online) return '设备离线';
    const status=host.directStatus?.[agent];
    if (status==='missing' || host.directEngines?.[agent]===false) return '未检测到';
    if (!host.directEngines?.[agent]) return '未提供信息';
    return ({ready:'目录就绪', 'signed-out':'未登录',error:'探测失败',unknown:'登录未确认'})[status] || '已检测';
  }

  function directLoginHint(host,agent) {
    const command=agent==='codex'?'codex login':'agy';
    return '请在「'+host.label+'」的终端运行 '+command+'，按提示登录后刷新模型。';
  }

  function directChoices(host,agent) {
    // A usable CLI catalog and a verified login are independent observations.
    const models=host?.directModels?.[agent];
    const rows=['ready','unknown'].includes(host?.directStatus?.[agent]) && Array.isArray(models)?models:[];
    const current=rows.find(m=>m.isDefault);
    return [{...current,id:'default',label:'CLI 默认'+(current?' · '+current.label:'')},...rows];
  }

  function directMeta(host,agent,id='default') {
    const row=directChoices(host,agent).find(m=>m.id===(id || 'default'));
    return {...row,direct:true,cleanLabel:directAgentName(agent)+' 直连 · '+(row?.label || id)};
  }

  function directMismatch(host,agent,id,effort) {
    const row=directChoices(host,agent).find(m=>m.id===(id || 'default'));
    if (!row) return '此设备未列出模型 '+id+'，请刷新或重新选择。';
    if (effort && !row.efforts?.includes(effort)) return '此设备不支持已选强度 '+effort+'，请重新选择。';
    return '';
  }

  const effortName=value=>Object.hasOwn(effortLabels,value)?effortLabels[value]:value;
  function directMenu(host,node) {
    const bound=!!(node.orcaSessionId || node.handoffFrom);
    if (bound && !isDirectTask(node) || !host.directEngines && !bound) return '';
    const agents=bound?[node.agent]:['codex','antigravity'];
    const rows=agents.map(agent=>{
      const enabled=host.online && host.directEngines?.[agent] && !['signed-out','missing'].includes(host.directStatus?.[agent]);
      const title=directAgentName(agent)+' 直连 · '+directStatusLabel(host,agent);
      const hint=host.directStatus?.[agent]==='signed-out'?directLoginHint(host,agent):'';
      return '<div class="pop-group-label">'+esc(title)+'</div>'+
        (hint?'<div class="direct-login-hint">'+esc(hint)+'</div>':'')+directChoices(host,agent).map(m=>{
        const selected=isDirectTask(node) && node.agent===agent && (node.model || 'default')===m.id;
        const info=m.efforts?.map(effortName).join(' / ');
        return `<button class="pop-item direct-choice ${selected?'active':''}" data-action="pick-node-model" data-runtime="direct"
          data-node-id="${esc(node.id)}" data-agent="${esc(agent)}" data-model="${esc(m.id)}" ${enabled?'':'disabled'}>
          <span>${esc(m.label)}${info?'<small>'+esc(info)+'</small>':''}</span>${selected?ICONS.check:''}</button>`;
      }).join('');
    }).join('');
    const id=esc(node.id);
    return '<button class="pop-item" data-action="refresh-models" data-host="'+esc(host.id)+'" data-node-id="'+id+'">刷新直连模型</button>'+rows+
      (bound?'<button class="pop-item" data-action="new-handoff" data-node-id="'+id+'">换引擎或设备 · 新建接力任务</button>':
        host.orcaAvailable!==false && ui.snap.catalog.models?.length?'<div class="pop-group-label">Orca 模型</div>':'');
  }

  async function refreshModelCatalog(host) {
    // Merge only the requested device. Never replace in-flight edits with a refresh snapshot.
    const result=await callHub('mindflow.getSnapshot',{forceCatalog:true,host});
    const fresh=result.catalog?.hosts?.find(h=>h.id===host);
    const current=ui.snap.catalog.hosts.find(h=>h.id===host);
    if (result.remoteUnavailable || !fresh || !current) throw Error('无法刷新模型，请检查设备连接');
    for (const key of ['directModels','directStatus','directEngines','online']) current[key]=fresh[key];
  }

  // React to the first asynchronous catalog and later worker heartbeats while a picker is open.
  function watchDirectCatalog(el,devices,update) {
    const signature=()=>JSON.stringify(devices().map(h=>[h.id,h.online,h.directEngines,h.directStatus,h.directModels]));
    let previous=signature();
    const initial=previous;
    el.syncDirectCatalog=()=>{
      const next=signature();
      if (next===previous) return;
      previous=next;
      update();
    };
    if (devices().some(h=>h.online && directAgentsOn(h).some(a=>h.directStatus?.[a]==='unknown'))) {
      setTimeout(()=>{
        if (el.isConnected && el.getClientRects().length && !document.hidden && signature()===initial)
          void reloadSnapshot();
      },1800);
    }
  }

  function syncDirectCatalogs() {
    for (const el of document.querySelectorAll('#modal-backdrop[open] #task-model,#plan-dialog[open],#pop-menu.open [data-action=refresh-models]'))
      el.syncDirectCatalog?.();
  }

  function reopenModelMenu(id) {
    if (!ui.menuOpen || ui.menuKey!=='model:'+id) return;
    const anchor=menuAnchor;
    closePopMenu();
    const node=activePage()?.nodes.find(n=>n.id===id);
    if (node && ui.inspectorNodeId===id) showTaskDetails(activePage(),node);
    const trigger=anchor?.isConnected?anchor:byId('ins-meta').querySelector('[data-action=open-model-popover]');
    if (trigger?.dataset.nodeId===id) openModelPopover(trigger,id);
  }

  function refreshDirectModelLabel(node,chat) {
    const target=byId('direct-actual');
    if (!target || target.dataset.nodeId!==node.id || target.dataset.sid!==node.orcaSessionId ||
        chat?.orcaSessionId && chat.orcaSessionId!==node.orcaSessionId) return;
    const actual=typeof chat?.actualModel==='string'?chat.actualModel:'';
    target.textContent=actual?'实际模型 · '+actual:'';
    target.hidden=!actual;
  }

  function confirmedDirectSelection(saved,patch) {
    return isDirectTask(saved) && (!patch.agent || saved.agent===patch.agent) &&
      (patch.model===undefined || (saved.model || 'default')===patch.model) &&
      (patch.effort===undefined || (saved.effort || '')===patch.effort);
  }
