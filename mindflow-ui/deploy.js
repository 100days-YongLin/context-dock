  function resolveDeployTargets(snap) {
    const saved=snap.deployTargets || [], targets=[], used=new Set();
    const add=(base,match)=>{
      const override=saved.find(t=>!used.has(t.id) && match(t));
      if (override) used.add(override.id);
      targets.push({...base,...override,automatic:true});
    };
    for (const h of snap.catalog?.hosts || []) {
      if (!h.id || h.id==='auto' || ['placeholder','auto'].includes(h.kind)) continue;
      add({id:'device:'+h.id,deviceId:h.id,name:stripLeadingEmoji(h.label || h.id),transport:'device'},
        t=>t.transport==='device' && t.deviceId===h.id);
    }
    let host=snap.hubHostname || (typeof location!=='undefined' && location.hostname);
    if (snap.hubConfig?.hubUrl) {
      try { host=new URL(snap.hubConfig.hubUrl).hostname; } catch {}
    }
    if ((snap.hubMode==='standalone' || snap.hubConfig?.hubUrl) && host) {
      add({id:'hub:'+host,name:'Ubuntu',deviceId:host,transport:'hub'},
        t=>(t.transport==='hub' && t.deviceId===host) || t.sshTarget?.split('@')[1]?.replace(/:\d+$/,'')===host);
    }
    targets.push(...saved.filter(t=>!used.has(t.id)));
    return targets.map(t=>({...t,status:serverStatus(snap,t)}));
  }

  function deployDot(status) {
    const state=status==='在线'?'online':status==='离线'?'offline':'configured';
    return `<i class="deploy-dot ${state}" title="${status}"></i>`;
  }

  function deployChip(t,action='pick-target') {
    const drag=action==='pick-target';
    return `<button type="button" class="server-chip" data-action="${action}" data-target-id="${esc(t.id)}"
      title="${esc([t.name,t.status,t.sshTarget || t.deviceId,t.deployPath,drag?'拖到任务绑定或点击选择':''].filter(Boolean).join(' · '))}">
      ${drag?'<span class="grip" aria-hidden="true"></span>':ICONS.serverBadge}${deployDot(t.status)}<span>${esc(t.name)}</span></button>`;
  }

  function deployManager() {
    return `<section class="mf-section"><div class="deploy-line"><b>部署目标</b>
      <button class="mf-action-pill" data-action="add-target">＋ 新增服务器</button></div>
      ${resolveDeployTargets(ui.snap).map(t=>`<button class="deploy-line" data-action="edit-target" data-target-id="${esc(t.id)}">
        ${ICONS.serverBadge}<span>${esc(t.name)}<small>${esc([t.sshTarget || t.deviceId,t.deployPath].filter(Boolean).join(' · '))}</small></span>
        ${deployDot(t.status)}${t.status} ${ICONS.pencil}</button>`).join('')}</section>`;
  }

  function editDeployTarget(target={},node=false) {
    const page=activePage(), id=target.id;
    const devices=resolveDeployTargets(ui.snap).filter(t=>t.transport==='device');
    if (target.transport==='device' && !devices.some(d=>d.deviceId===target.deviceId)) devices.push(target);
    const choices=new Map(devices.map(t=>[t.deviceId,t.name || t.deviceId]));
    const stored=!node && ui.snap.deployTargets?.some(t=>t.id===id);
    openModal(`${formHead(node?'服务器节点详情':id?'编辑部署目标':'新增服务器','serverBadge',
      node?'仅修改当前画布中的绑定':'已有画布节点保留原地址和目录')}
      <div class="mf-body"><section class="mf-section">
      <label for="deploy-name">显示名称</label><input id="deploy-name" maxlength="80" value="${esc(target.name || target.title || '')}" ${id?'':'data-autofocus'}>
      <label for="deploy-mode">接入方式</label><select id="deploy-mode">
        <option value="ssh">SSH 服务器</option>
        ${target.transport==='hub'?`<option value="hub">Hub 主机 · ${esc(target.deviceId)}</option>`:''}
        ${[...choices].map(([key,name])=>`<option value="device:${esc(key)}">算力设备 · ${esc(name)}</option>`).join('')}</select>
      <label for="deploy-ssh">SSH 地址 · 设备可选填</label><input id="deploy-ssh" value="${esc(target.sshTarget || '')}" placeholder="user@host:2222">
      <label for="deploy-path">部署目录</label><input id="deploy-path" value="${esc(target.deployPath || '')}" placeholder="/srv/apps 或 ~/apps，留空按项目约定">
      <label for="deploy-note">备注 · 不发送给 AI</label><input id="deploy-note" maxlength="500" value="${esc(target.note || '')}">
      <small>请勿填写密码或私钥。连接画布不会执行部署。</small></section>
      ${node?`<section class="mf-section" id="res-links" data-id="${esc(id)}"></section>`:''}</div>
      <footer class="mf-foot">${node?`<button class="mf-danger-btn" data-action="remove-resource" data-node-id="${esc(id)}">删除节点</button>`:
        stored?`<button class="mf-danger-btn" id="deploy-remove">${target.automatic && target.transport!=='ssh'?'恢复默认':'移出列表'}</button>`:''}
      ${formCancel}<button id="deploy-save" class="icon-pill-btn primary">保存</button></footer>`);
    if (node) refreshResourceLinks(id);
    const mode=byId('deploy-mode'), addr=byId('deploy-ssh'), save=byId('deploy-save');
    mode.value=target.transport==='device'?'device:'+target.deviceId:target.transport || 'ssh';
    mode.disabled=Boolean(target.automatic && target.transport!=='ssh');
    mode.onchange=()=>{addr.value='';};
    if (stored) byId('deploy-remove').onclick=()=>runUiTask(async()=>{
      await resourceMutation(page.id,'removeDeployTarget',{targetId:id});
      closeModal();
    });
    save.onclick=()=>runUiTask(async()=>{
      const title=byId('deploy-name').value.trim();
      if (!title) throw Error('请填写显示名称');
      const transport=mode.value.split(':')[0];
      const fields=serverFields({transport,deviceId:transport==='hub'?target.deviceId:mode.value.slice(7),
        sshTarget:addr.value,deployPath:byId('deploy-path').value,note:byId('deploy-note').value});
      save.disabled=true;
      try {
        if (node) await resourceMutation(page.id,'updateResourceNode',{...fields,title,nodeId:id});
        else await resourceMutation(page.id,'upsertDeployTarget',{...fields,name:title,targetId:id});
        if (save.isConnected) closeModal();
      } finally { save.disabled=false; }
    });
  }

  async function placeServer(page,t,taskId,offset) {
    if (activePage()?.id!==page.id) return;
    const params={...serverFields(t),resourceType:'server',title:t.name,targetId:t.id,offset,
      connectToTaskId:taskId,connectDirection:'downstream'};
    await resourceMutation(page.id,'addResourceNode',params);
    showToast((taskId?'已将「'+t.name+'」设为下游部署目标':'已放置「'+t.name+'」')+(t.status==='离线'?' · 当前离线':''));
  }

  let dockWidth=0,dockSignature='',dockDrag;
  function paintServerDock() {
    if (!ui.snap || ui.activeOverview || dockDrag) return;
    const dock=byId('server-dock'),targets=resolveDeployTargets(ui.snap);
    const sig=JSON.stringify([dockWidth,targets]);
    if (sig===dockSignature) return;
    dockSignature=sig;
    const compact=dockWidth<520;
    const more='<button class="server-more" data-action="more-targets"></button>';
    dock.innerHTML=compact?more:`<span class="dock-label">部署到</span>${targets.map(t=>deployChip(t)).join('')}${more}
      <button data-action="add-target" title="新增服务器" aria-label="新增服务器">＋</button>`;
    const button=dock.querySelector('.server-more');
    const chips=[...dock.querySelectorAll('.server-chip')];
    let visible=chips.length;
    if (!compact) {
      const tools=dock.parentElement;
      const available=dockWidth-36;
      button.hidden=true;
      const widths=chips.map(c=>c.offsetWidth+6);
      let need=tools.scrollWidth;
      if (need>available) {
        need+=88;
        while (visible && need>available) need-=widths[--visible];
        for (const c of chips.slice(visible)) c.hidden=true;
      }
    }
    button.hidden=!compact && visible===targets.length;
    button.dataset.from=visible;
    button.textContent=compact?'部署 ▾':'另 '+(targets.length-visible)+' 台 ▾';
  }

  function deployAction(el) {
    const {action,targetId,from}=el.dataset;
    const targets=resolveDeployTargets(ui.snap),t=targets.find(t=>t.id===targetId);
    if (action==='more-targets') return openPopMenuAt(el,'deploy-list',
      targets.slice(Number(from)).map(t=>deployChip(t)).join('')+'<button class="pop-item" data-action="add-target">＋ 新增服务器</button>');
    if (action==='add-target') return editDeployTarget();
    if (!t) return;
    if (action==='edit-target') return editDeployTarget(t);
    const page=activePage(),node=resolveSelectedNodeInPage(page);
    if (action==='pick-target') {
      const anchor=el.closest('#pop-menu')?byId('server-dock').querySelector('.server-more'):el;
      const item=(key,label)=>`<button class="pop-item" data-action="${key}" data-target-id="${esc(t.id)}">${esc(label)}</button>`;
      return openPopMenuAt(anchor,'deploy:'+t.id,(node && node.kind!=='resource'?item('bind-target','设为「'+node.title+'」的下游部署目标'):'')+
        item('place-target','放置到当前画布')+item('edit-target','编辑服务器配置…'));
    }
    closePopMenu();
    return placeServer(page,t,action==='bind-target'?node?.id:null);
  }

  function startDeployDrag(e) {
    const chip=e.target.closest('.server-chip[data-action="pick-target"]');
    if (!chip || dockDrag || e.button!==0 || !e.isPrimary || ui.activeOverview) return;
    const t=resolveDeployTargets(ui.snap).find(t=>t.id===chip.dataset.targetId),page=activePage();
    if (!t) return;
    const dock=byId('server-dock');
    let ghost,frame,point,hit,task,allowed;
    const paint=()=>{
      frame=0;
      ghost.style.transform=`translate3d(${point.clientX+12}px,${point.clientY+12}px,0)`;
      hit=document.elementFromPoint(point.clientX,point.clientY);
      const next=hit?.closest('.wf-node:not(.resource-node)');
      if (next!==task) {
        task?.classList.remove('deploy-hit');
        task=next;
        task?.classList.add('deploy-hit');
      }
      allowed=hit?.closest('#map-area') && !hit.closest('.resource-node,.work-tools,.zoom-hud,.partition-jump');
      const label=!allowed?'移到画布或任务卡':task?'松手绑定为下游部署目标':'松手放置服务器节点';
      if (ghost.lastElementChild.textContent!==label) ghost.lastElementChild.textContent=label;
    };
    const move=ev=>{
      if (e.pointerId!==ev.pointerId) return;
      if (!ghost) {
        if (Math.hypot(ev.clientX-e.clientX,ev.clientY-e.clientY)<5) return;
        dock.setPointerCapture(e.pointerId);
        chip.classList.add('in-flight');
        closePopMenu();
        ghost=document.createElement('div');
        ghost.className='deploy-ghost';
        ghost.innerHTML=ICONS.serverBadge+deployDot(t.status)+esc(t.name)+'<small></small>';
        document.body.append(ghost);
      }
      point=ev;
      if (!frame) frame=requestAnimationFrame(paint);
    };
    const escape=ev=>{if (ev.key==='Escape') {ev.stopPropagation();end();}};
    function end(ev) {
      if (ev && ev.pointerId!==e.pointerId) return;
      window.removeEventListener('pointermove',move);
      window.removeEventListener('pointerup',end);
      window.removeEventListener('pointercancel',end);
      window.removeEventListener('keydown',escape,true);
      dock.removeEventListener('lostpointercapture',end);
      dockDrag=null;
      if (!ghost) return;
      cancelAnimationFrame(frame);
      if (ev?.type==='pointerup') {point=ev;paint();}
      ghost.remove();
      task?.classList.remove('deploy-hit');
      chip.classList.remove('in-flight');
      if (dock.hasPointerCapture(e.pointerId)) dock.releasePointerCapture(e.pointerId);
      paintServerDock();
      if (!allowed || ev?.type!=='pointerup' || ui.activeOverview || page.id!==activePage()?.id) return;
      const rect=byId('trees-root').getBoundingClientRect();
      const offset=task?null:{x:(ev.clientX-rect.left)/ui.zoom-138,y:(ev.clientY-rect.top)/ui.zoom-48};
      void runUiTask(()=>placeServer(page,t,task?.dataset.nodeId,offset));
    }
    dockDrag=end;
    window.addEventListener('pointermove',move);
    window.addEventListener('pointerup',end);
    window.addEventListener('pointercancel',end);
    window.addEventListener('keydown',escape,true);
    dock.addEventListener('lostpointercapture',end);
  }

  document.addEventListener('pointerdown',startDeployDrag);
  if (typeof ResizeObserver!=='undefined') new ResizeObserver(([entry])=>{
    dockWidth=entry.contentRect.width;
    paintServerDock();
  }).observe(byId('map-area'));
