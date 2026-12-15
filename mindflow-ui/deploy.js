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

  function deployChip(t,action='quick-server') {
    return `<button type="button" class="server-chip" data-action="${action}" data-target-id="${esc(t.id)}"
      title="${esc([t.name,t.status,t.sshTarget || t.deviceId,t.deployPath,'右键编辑'].filter(Boolean).join(' · '))}">
      ${ICONS.serverBadge}${deployDot(t.status)}<span>${esc(t.name)}</span></button>`;
  }

  function deployManager() {
    return `<section class="mf-section"><div class="deploy-line"><b>部署目标</b>
      <button class="mf-action-pill" data-action="add-target">＋ 新增服务器</button></div>
      ${resolveDeployTargets(ui.snap).map(t=>`<button class="deploy-line" data-action="edit-target" data-target-id="${esc(t.id)}">
        ${ICONS.serverBadge}<span>${esc(t.name)}<small>${esc([t.sshTarget || t.deviceId,t.deployPath].filter(Boolean).join(' · '))}</small></span>
        ${deployDot(t.status)}${t.status} ${ICONS.pencil}</button>`).join('')}</section>`;
  }

  function editDeployTarget(target={},node=false,bind=null) {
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
        else {
          const targetId=id || newTargetId('target');
          await resourceMutation(page.id,'upsertDeployTarget',{...fields,name:title,targetId});
          if (bind) await placeServer(page,{...fields,id:targetId,name:title},bind.id,null,bind.direction);
        }
        if (save.isConnected) closeModal();
      } finally { save.disabled=false; }
    });
  }

  async function placeServer(page,t,taskId,offset,direction='downstream') {
    if (activePage()?.id!==page.id) return;
    const params={...serverFields(t),resourceType:'server',title:t.name,targetId:t.id,offset,
      connectToTaskId:taskId,connectDirection:direction};
    await resourceMutation(page.id,'addResourceNode',params);
    showToast(direction==='upstream'?'已连接上游环境服务器':(taskId?'已将「'+t.name+'」设为下游部署目标':'已放置「'+t.name+'」')+(t.status==='离线'?' · 当前离线':''));
  }
