  function resolveDeployTargets(snap) {
    const saved=snap.deployTargets || [], targets=[], used=new Set();
    const add=(base,match)=>{
      const override=saved.find(t=>!used.has(t.id) && match(t));
      if (override) used.add(override.id);
      targets.push({...base,...override,automatic:true});
    };
    for (const h of deviceHosts(snap)) {
      add({id:'device:'+h.id,deviceId:h.id,name:stripLeadingEmoji(h.label || h.id),transport:'device'},
        t=>t.transport==='device' && t.deviceId===h.id);
    }
    let host=snap.hubHostname || (typeof location!=='undefined' && location.hostname);
    const configured=snap.hubConfig?.enabled!==false && snap.hubConfig?.hubUrl;
    if (configured) {
      try { host=new URL(snap.hubConfig.hubUrl).hostname; } catch {}
    }
    if ((snap.hubMode==='standalone' || configured) && host) {
      add({id:'hub:'+host,name:'Hub 主机',deviceId:host,transport:'hub'},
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

  function deviceHosts(snap) {
    const devices=new Map();
    for (const h of snap.catalog?.hosts || []) {
      if (!h.id || h.id==='auto' || ['placeholder','auto'].includes(h.kind)) continue;
      devices.set(h.id,h);
    }
    return [...devices.values()];
  }

  function deviceSummary(snap,cfg={}) {
    const standalone=snap.hubMode==='standalone' || cfg.mode==='standalone';
    const remote=!standalone && (snap.hubMode==='remote-bridged' || cfg.enabled);
    // cfg.connected tracks the embedded Worker heartbeat, not the Dashboard read path.
    const retrying=ui.hasLiveSnapshot ? ui.outageVisible :
      ui.hubDisconnected || snap.remoteUnavailable || (remote && (cfg.connected===false || cfg.lastError));
    const hosts=deviceHosts(snap);
    const label=standalone?'独立 Hub':remote?(retrying?'远程 Hub':'已连接 Hub'):'本机直连';
    // An Orca environment can share the same machine and has no device heartbeat.
    const online=hosts.filter(h=>h.kind!=='environment' && h.online===true).length;
    const count=retrying?'正在重连':online+' 台在线';
    return {hosts,standalone,remote,retrying,label,count,online};
  }

  function displayHubUrl(value) {
    try {
      const url=new URL(value);
      if (/^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return value;
    } catch {}
    return '';
  }

  function setupExamples() {
    const example=(title,note,command)=>`<section class="mf-section">
      <div class="deploy-line"><b>${title}</b><button class="mf-action-pill" data-action="copy-setup">${ICONS.copy} 复制命令</button></div>
      <small>${note}</small><pre>${esc(command)}</pre></section>`;
    return example('Ubuntu · 部署独立 Hub','在项目根目录运行。已有 Hub 可跳过。',
      'bash mindflow-hub/deploy/install-ubuntu-hub.sh --port 18960')+
      example('macOS · 常驻运行设备','在另一台设备的项目根目录运行。先设置 MINDFLOW_HUB_URL 和对应的 MINDFLOW_TOKEN。已通过此面板接入的设备无需重复安装。',
      'bash mindflow-hub/deploy/install-mac-worker.sh --hub "$MINDFLOW_HUB_URL"');
  }

  function showDeviceManager(cfg) {
    const snap=ui.snap || {};
    const {hosts,standalone,remote,retrying,label,count}=deviceSummary(snap,cfg);
    const localId=remote?cfg.workerId:'local';
    const rows=hosts.map(h=>{
      const local=!standalone && h.id===localId;
      const state=retrying || h.online==null?'待确认':h.kind==='environment'?(h.online?'运行环境':'离线'):h.online?'在线':'离线';
      const cli=h.directEngines && h.online && !retrying?['codex','antigravity'].map(key=>
        directAgentName(key)+' CLI '+(h.directEngines[key]===true?'已检测':'未检测到')).join(' · '):'';
      return `<li>${deployDot(state)}<span>${esc(h.label || h.id)}${cli?`<small class="device-engines">${cli}</small>`:''}</span>${local?'<small>本机</small>':''}<small>${state}</small></li>`;
    }).join('');
    const hint=retrying?'连接恢复前，设备状态暂时无法确认。':
      standalone?'浏览器直接访问独立 Hub，任务由在线设备运行。':
      remote?'本机已接入 Hub，可为任务选择运行设备。':'本机即可运行任务。需要跨设备协作时再连接 Hub。';
    openModal(`${formHead('运行设备','server',label+' · '+count)}
      <div class="mf-body device-manager">
        <section class="mf-section">
          ${rows?`<ul class="device-list">${rows}</ul>`:'<small>暂无运行设备，接入后会显示在这里。</small>'}
          <div class="device-connection"><small>${hint}</small>
            ${standalone?'':`<button id="configure-hub" class="icon-pill-btn">${remote?'连接设置':'连接 Hub'}</button>`}</div>
        </section>
        ${ui.snap?`<div class="device-options">
          ${ui.access?.settings() || ''}
          <details><summary>部署目标<small>${resolveDeployTargets(ui.snap).length} 个</small></summary>${deployManager()}</details>
          <details><summary>飞书通知机器人<small>${ui.snap.botTargets?.length || 0} 个</small></summary>${botManager()}</details>
          <details><summary>部署与接入命令<small>按平台查看</small></summary>${setupExamples()}</details>
        </div>`:''}
      </div>`);
    ui.access?.bind();
    if (!standalone) byId('configure-hub').onclick=()=>editHubConnection(cfg);
  }

  function editHubConnection(cfg) {
    const saved=displayHubUrl(cfg.hubUrl);
    openModal(`${formHead('连接 Hub','server','连接后，本机可与其他设备共享画布并接收任务。')}
      <div class="mf-body device-settings"><section class="mf-section">
        <label for="hub-url-inp">Hub 地址</label>
        <input id="hub-url-inp" type="url" placeholder="https://hub.example.org" value="${esc(saved)}" data-autofocus>
        <label for="hub-token-inp">访问密钥</label>
        <input id="hub-token-inp" type="password" autocomplete="new-password" placeholder="${cfg.tokenConfigured?'地址不变时留空保留原密钥':'填写此 Hub 的访问密钥'}">
        <label for="hub-wname-inp">本机显示名称</label>
        <input id="hub-wname-inp" value="${esc(cfg.workerName || '')}" placeholder="默认使用本机名称">
        <small id="hub-error" role="alert"></small>
      </section>
      ${cfg.enabled?'<section class="mf-section"><small>切回后仅显示本机画布，已保存的连接会保留。</small><button class="mf-danger-btn" data-action="disconnect-remote-hub">切回本机</button></section>':''}
      </div>
      <footer class="mf-foot">${formCancel}<button class="icon-pill-btn primary" data-action="save-remote-hub">保存并连接</button></footer>`);
    const panel=byId('modal-panel'),password=byId('hub-token-inp'),error=byId('hub-error');
    const save=panel.querySelector('[data-action="save-remote-hub"]');
    const disconnect=panel.querySelector('[data-action="disconnect-remote-hub"]');
    const address=byId('hub-url-inp');
    const clear=()=>{password.value='';};
    address.oninput=()=>{
      clear();
      password.placeholder=cfg.tokenConfigured && address.value.trim().replace(/\/+$/,'')===saved?
        '地址不变时留空保留原密钥':'填写此 Hub 的访问密钥';
    };
    modal.addEventListener('close',clear,{once:true});
    async function apply(input) {
      if (panel.inert) return;
      panel.inert=true;
      error.textContent='';
      save.textContent='正在保存…';
      const block=e=>e.preventDefault();
      modal.addEventListener('cancel',block);
      try {
        await callHub('mindflow.setHubConfig',input);
        // A response already in flight belongs to the previous connection.
        navigationVersion++;
        clearTimeout(ui.outageTimer);
        ui.hasLiveSnapshot=false;
        ui.hubDisconnected=true;
        clear();
        closeModal();
        syncConnectionOverlay();
        await reloadSnapshot(true);
        showToast(input.enabled?'连接设置已保存':'已切回本机');
      } catch (err) {
        error.textContent=/401|密钥/.test(err.message)?'访问密钥验证失败，请重新填写。':'未能保存，请检查 Hub 地址、网络和服务状态。';
        error.scrollIntoView({block:'nearest'});
      } finally {
        panel.inert=false;
        modal.removeEventListener('cancel',block);
        save.textContent='保存并连接';
      }
    }
    save.onclick=()=>{
      let hubUrl=byId('hub-url-inp').value.trim().replace(/\/+$/,'');
      if (hubUrl && !hubUrl.includes('://')) hubUrl='http://'+hubUrl;
      if (!displayHubUrl(hubUrl)) {
        error.textContent='请填写有效的 Hub 地址，不要包含账号、密码或查询参数。';
        return byId('hub-url-inp').focus();
      }
      const token=password.value.trim();
      const workerName=byId('hub-wname-inp').value.trim();
      void apply({enabled:true,hubUrl,workerName,...(token || hubUrl!==saved?{token}:{})});
    };
    if (disconnect) disconnect.onclick=()=>apply({enabled:false});
  }

  // Quotas never enter snapshots or browser storage. The engine owns the short cache.
  function bindQuotaPanel() {
    const button=byId('quota-button'),panel=byId('quota-panel'),hostSelect=byId('quota-host');
    const refresh=byId('quota-refresh'),results=byId('quota-results'),close=byId('quota-close');
    close.innerHTML=ICONS.close;
    let revision=0,scope='';
    const times=new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit'});
    const dates=new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
    const stamp=n=>Number.isSafeInteger(n) && n>=1e12 && n<1e13;
    const notices=new Map([['pending','正在查询…'],['unsupported','暂不支持查询'],['missing','未安装'],['signed-out','未登录'],['error','查询失败，请刷新重试']]);
    function engine(name,data) {
      const rows=[];
      if (data?.status==='ready' && Array.isArray(data.windows)) {
        for (const w of data.windows.slice(0,32)) {
          const pct=w?.remainingPercent,n=w?.remainingCount;
          const percent=Number.isFinite(pct) && pct>=0 && pct<=100;
          if (!percent && !(Number.isSafeInteger(n) && n>=0)) continue;
          const label=typeof w.label==='string' && w.label.trim()?w.label.slice(0,80):'窗口 '+(rows.length+1);
          const value=percent?pct+'%':n.toLocaleString('zh-CN')+' 次';
          rows.push(`<div class="quota-window"><div><span>${esc(label)}</span><b>剩余 ${value}</b></div>
            ${percent?`<meter min="0" max="100" value="${pct}" aria-label="${esc(label)}剩余百分比"></meter>`:''}
            ${stamp(w.resetsAt)?`<small>${dates.format(w.resetsAt)} 重置</small>`:''}</div>`);
        }
      }
      return `<section><h3>${name}${stamp(data?.checkedAt)?`<small>${times.format(data.checkedAt)} 查询</small>`:''}</h3>
        ${rows.join('') || '<p>'+(notices.get(data?.status) || '暂无可用额度信息')+'</p>'}</section>`;
    }
    function devices() {
      const snap=ui.snap;
      if (!snap || snap.remoteUnavailable || ui.hubDisconnected) return [];
      const remote=snap.hubMode==='standalone' || snap.hubMode==='remote-bridged' || snap.hubConfig?.enabled;
      return deviceHosts(snap).filter(h=>remote ? h.id!=='local' && (!h.kind || h.kind==='worker') : h.id==='local');
    }
    function signature() {
      return JSON.stringify([ui.snap?.hubMode,ui.snap?.hubConfig?.hubUrl,ui.snap?.hubConfig?.workerId,devices().map(h=>[h.id,h.online,h.label])]);
    }
    function dismiss(focus=true) {
      revision++;
      panel.close();
      results.replaceChildren();
      button.setAttribute('aria-expanded','false');
      if (focus) button.focus({preventScroll:true});
    }
    ui.syncQuota=()=>{ if (panel.open && scope!==signature()) dismiss(false); };
    async function query(event) {
      const host=hostSelect.value,seq=++revision;
      const selected=devices().find(h=>h.id===host);
      if (document.activeElement===refresh) hostSelect.focus({preventScroll:true});
      refresh.disabled=true;
      results.scrollTop=0;
      if (!selected?.online) {
        results.textContent=selected?'执行机离线，连接后再查询。':'暂无可查询的执行机。';
        return;
      }
      const current=()=>seq===revision && panel.open && scope===signature() && hostSelect.value===host;
      const pending={status:'pending'};
      const names={codex:'Codex',antigravity:'Antigravity'};
      if (event?.currentTarget===refresh && results.dataset.host===host && results.children.length===2) {
        for (const section of results.children) {
          if (!section.querySelector('.quota-window')) section.querySelector('p').textContent='正在查询…';
          else section.querySelector('h3').append(' · 刷新中');
        }
      } else {
        results.innerHTML=engine('Codex',pending)+engine('Antigravity',pending);
        results.dataset.host=host;
      }
      if (canOpenDirectLogin(host)) {
        await Promise.all(Object.keys(names).map(async (agent,index)=>{
          let reply;
          try { reply=await callHub('mindflow.getLocalQuota',{host,agent}); } catch {}
          if (!current()) return;
          const item=reply?.host===host && reply[agent] || {status:'error'};
          results.children[index].outerHTML=engine(names[agent],item);
        }));
        if (current()) refresh.disabled=false;
        return;
      }
      let data;
      try { data=await callHub('mindflow.getQuota',{host}); } catch {}
      if (seq!==revision || !panel.open) return;
      if (scope!==signature()) return dismiss(false);
      refresh.disabled=false;
      if (data?.host!==host) {
        results.textContent='无法确认该设备的额度，请刷新重试。';
        return;
      }
      results.innerHTML=engine('Codex',data.codex)+engine('Antigravity',data.antigravity);
    }
    button.addEventListener('click',()=>{
      if (panel.open) return dismiss();
      const hosts=devices(),page=activePage(),node=resolveSelectedNodeInPage(page);
      const preferred=node?.executionWorkerId || node?.sessionHost || node?.launchedHost || node?.host;
      const target=[preferred,page?.projectHost,ui.snap?.defaultWorker,ui.snap?.hubConfig?.workerId]
        .map(id=>hosts.find(h=>h.id===id)).find(Boolean) || hosts.find(h=>h.online) || hosts[0];
      hostSelect.replaceChildren(...hosts.map(h=>new Option((h.label || h.id)+(h.online?'':' · 离线'),h.id)));
      hostSelect.disabled=!hosts.length;
      if (target) hostSelect.value=target.id;
      scope=signature();
      button.setAttribute('aria-expanded','true');
      panel.show();
      (target?hostSelect:close).focus({preventScroll:true});
      query();
    });
    hostSelect.onchange=query;
    refresh.onclick=query;
    close.onclick=()=>dismiss();
    panel.addEventListener('keydown',e=>{
      if (e.isComposing || e.keyCode===229) return;
      if (e.key==='Escape') { e.preventDefault();dismiss(); }
      e.stopPropagation();
    });
    document.addEventListener('pointerdown',e=>{
      if (panel.open && !panel.contains(e.target) && !button.contains(e.target)) dismiss(false);
    },true);
    document.addEventListener('focusin',e=>{
      if (panel.open && !panel.contains(e.target) && e.target!==button) dismiss(false);
    });
  }
