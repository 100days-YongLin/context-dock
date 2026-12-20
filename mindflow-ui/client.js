  // Client references are private to this Dashboard. Never append them to a shared snapshot.
  function clientLocal(snap) {
    return !isOrcaFrame && location.protocol==='http:' && ['localhost','127.0.0.1'].includes(location.hostname) &&
      ['local','remote-bridged'].includes(snap?.hubMode) && !snap.remoteUnavailable;
  }

  function clientTimeout(op) {
    return ['start','verify','apply','update','undo'].includes(op)?600000:60000;
  }

  function clientLogin(login) {
    return login==='signed-in'?'已登录':login==='signed-out'?'未登录':'登录状态未知';
  }

  // Only use the local Dashboard's catalog, even when viewing a remote Hub.
  function clientChoices(host) {
    const choices=(host.agents || []).map(a=>({...a,runtime:'orca'}));
    for (const agent of ['codex','antigravity']) {
      const status=host.directStatus?.[agent];
      if (!host.directEngines?.[agent] || status==='missing') continue;
      const models=status==='ready'?host.directModels?.[agent] || []:[];
      const login=status==='ready'?'signed-in':status==='signed-out'?'signed-out':'unknown';
      choices.push({runtime:'direct',agent,model:'default',label:'引擎默认',login,
        efforts:models.find(m=>m.isDefault)?.efforts || []});
      for (const row of models) choices.push({runtime:'direct',agent,model:row.id,label:row.label,login,efforts:row.efforts});
    }
    return choices;
  }

  function clientState(binding) {
    if (binding?.question) return '待确认';
    if (!binding?.id && !binding?.state) return '已连接';
    return ({working:'定制中',done:'已完成',failed:'定制失败'})[binding.state] || '状态未知';
  }

  const clientUI=(()=>{
    let status=null,probe=null,checked=0,busy=false;
    const drafts=new Map();
    const local=()=>clientLocal(ui.snap);
    const request=(op,data={})=>{
      if (!local()) throw Error('请在本机 Dashboard 操作');
      return callHub('mindflow.client',{op,...data});
    };
    function read(force=false) {
      if (!local()) return Promise.resolve(null);
      if (probe) return probe;
      if (!force && status && Date.now()-checked<60000) return Promise.resolve(status);
      probe=request('status').then(result=>{
        if (!local()) return null;
        const changed=status?.version!==result.version || JSON.stringify(status?.bindings)!==JSON.stringify(result.bindings) ||
          JSON.stringify(status?.agents)!==JSON.stringify(result.agents);
        status=result;
        checked=Date.now();
        if (changed || ui.inspectorOpen) renderWorkflowTrees(false);
        return result;
      }).finally(()=>{probe=null;});
      return probe;
    }
    const find=(pageId,nodeId)=>local() && status?.bindings?.find(b=>b.pageId===pageId && b.nodeId===nodeId);
    const owner=(pageId,nodeId)=>ui.snap.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId && n.kind!=='resource');
    function signature(page) {
      return local() && status?.bindings?.filter(b=>b.pageId===page.id).map(b=>({...b,version:status.version}));
    }
    function edges(page) {
      if (!local() || !status?.bindings?.length) return [];
      return status.bindings.filter(b=>b.pageId===page.id && page.nodes.some(n=>n.id===b.nodeId)).map(b=>({
        client:b,id:'mf-client:'+b.nodeId,parentId:b.nodeId,direction:'downstream',label:'定制 → 客户端'
      }));
    }
    function attrs(pageId,nodeId) {
      return `data-action="customize-client" data-page-id="${esc(pageId)}" data-source-id="${esc(nodeId)}"`;
    }
    function cards(page) {
      return edges(page).map(({id,client:b})=>`<div class="wf-node resource-node free-resource kind-client"
        data-client-card data-node-id="${esc(id)}" ${attrs(page.id,b.nodeId)}
        style="transform:translate(${Number(b.x)||0}px,${Number(b.y)||0}px)">
        <span class="res-backdrop" aria-hidden="true">${ICONS.flow}</span>
        <div class="res-head"><span class="resource-badge">${ICONS.flow} 本机客户端</span><small>${clientState(b)}</small></div>
        <button class="task-row" type="button"><span class="res-title">MindFlow 客户端</span>
          <span class="res-sub">${esc(status.version?.slice(0,12) || '本机源码')} · 定制与查看变更 ↗</span></button>
      </div>`).join('');
    }
    function button(page,node) {
      const b=find(page.id,node.id);
      return b?`<button type="button" class="mini-tool mf-client-entry" ${attrs(page.id,node.id)}>${ICONS.flow} 定制客户端 · ${clientState(b)}</button>`:'';
    }
    async function bind(page,src,offset) {
      if (!local() || busy || !owner(page.id,src.id)) return;
      busy=true;
      try {
        await read();
        if (!owner(page.id,src.id) || activePage()?.id!==page.id) return;
        await request('bind',{pageId:page.id,nodeId:src.id,x:Math.round(offset.x),y:Math.round(offset.y)});
        await read(true);
      } finally { busy=false; }
      if (activePage()?.id===page.id) open(page.id,src.id);
    }

    function open(pageId,nodeId) {
      if (!local()) return showToast('请在本机 Dashboard 打开客户端');
      const scoped=Boolean(nodeId);
      const node=scoped && owner(pageId,nodeId);
      if (scoped && !node) return showToast('原任务已移除');
      const key=JSON.stringify([pageId,nodeId]);
      const scope={pageId,nodeId};
      const title=scoped?'定制 MindFlow 客户端':'MindFlow 客户端';
      openModal(`${formHead(title,'flow',scoped?'来自「'+node.title+'」 · 本机源码 · 独立定制会话':'本机版本与更新')}
        <div class="mf-body" id="client-body"></div>
        <footer class="mf-foot"><small id="client-feedback" role="status"></small>
          <button type="button" class="icon-pill-btn" data-action="close-modal">关闭</button></footer>`);
      const body=byId('client-body'),feedback=byId('client-feedback');
      const live=()=>body.isConnected && modal.open && local();
      let change=null,verification=null,upgrade=null,selected='',effort='',started=null;
      let choices=[],question;
      const choiceKey=a=>JSON.stringify([a.runtime,a.agent,a.model]);
      const action=(op,label,disabled=false,primary=false)=>`<button type="button" class="icon-pill-btn${primary?' primary':''}" data-client-op="${op}" ${disabled?'disabled':''}>${label}</button>`;
      function render() {
        if (!live()) return;
        const s=status || {};
        const b=find(pageId,nodeId);
        choices=clientChoices(s);
        const agents=choices;
        const job=started || b;
        const ready=!!job?.id && job.state!=='working';
        question=job?.question;
        const current=agents.find(a=>a.runtime===(node.runtime || 'orca') && a.agent===node.agent &&
          a.model===(node.model || 'default') && a.login!=='signed-out');
        if (!selected && agents.length) selected=choiceKey(current || agents.find(a=>a.runtime===node.runtime && a.agent===node.agent && a.login!=='signed-out') || agents.find(a=>a.login==='signed-in') || agents.find(a=>a.login!=='signed-out') || agents[0]);
        const selectedIndex=agents.findIndex(a=>choiceKey(a)===selected);
        const files=change?.files || [];
        body.innerHTML=`<div class="client-bar"><strong>${esc(s.version?.slice(0,12) || '版本未知')} · ${esc(s.branch || '分支未知')}</strong>
          <span>${b?clientState(job):s.ready?'已就绪':'未就绪'}</span>${action('refresh','刷新')}</div>
          ${s.reason?`<small>${esc(s.reason)}</small>`:''}
          ${scoped && !b?'<small>本机未找到此绑定，请从任务右侧重新连接。</small>':''}
          ${scoped && b?`<section class="mf-section">
            <label for="client-prompt">定制指令</label>
            <textarea class="mf-textarea" id="client-prompt" maxlength="32000" rows="3" placeholder="例如，将画布任务卡片的圆角调小，保留深浅主题"></textarea>
            <label for="client-model">本机 Agent 与模型</label>
            <select class="mf-select" id="client-model">${agents.length && selectedIndex<0?'<option value="" selected disabled>请重新选择模型</option>':''}${agents.map((a,i)=>`<option value="${i}" ${i===selectedIndex?'selected':''} ${a.login==='signed-out'?'disabled':''}>${esc([a.runtime==='direct'?'直连':'Orca',a.agent,a.label || a.model,a.runtime==='direct' && a.login==='signed-in'?'可用':clientLogin(a.login)].join(' · '))}</option>`).join('') || '<option>暂无可用模型</option>'}</select>
            <label id="client-effort-label" for="client-effort" hidden>思考强度</label>
            <select class="mf-select" id="client-effort" hidden></select>
            ${question?`<pre class="client-diff">${esc(question.title)}</pre><div class="client-bar">${question.options.map((label,i)=>action('answer-'+i,esc(label))).join('')}</div>`:''}
            ${job?.runtime==='direct' && job.state==='working'?action('stop','停止定制'):''}
            <small>仅发送上方指令，不附带普通聊天或附件。先生成变更，确认后才应用。</small>
            <div class="client-bar">${action('unbind','解除连接',job?.state==='working')}${action('start','开始定制',true,true)}</div>
          </section>
          <section class="mf-section"><div class="client-bar"><strong>本机变更</strong>
            ${action('diff','查看变更',!ready)}${action('verify','验证',!files.length || !ready)}${action('apply','应用',verification?.passed!==true || !files.length || !ready || job.state!=='done' || s.canApply===false,true)}</div>
            ${job?.id && !['working','done'].includes(job.state)?'<small>仅已完成的定制可应用，请核对任务状态并刷新。</small>':''}
            ${s.canApply===false?'<small>当前分支或环境仅支持预览和验证，不能应用。</small>':''}
            ${change?`<small>${esc(files.join('、') || '暂无文件变更')}</small><pre class="client-diff">${esc(change.diff || '暂无差异')}</pre>`:''}
            ${verification?`<div class="client-result" data-ok="${verification.passed===true}">${verification.passed?'验证通过':'验证未通过'} · ${esc(verification.summary || '')}</div>`:''}
          </section>`:''}
          <section class="mf-section"><div class="client-bar"><strong>版本管理</strong>${action('checkUpdate','检查更新')}
          ${upgrade?.available?action('update','升级',s.canUpdate===false):''}${action('undo','撤销 / 回滚',!s.canUndo)}</div>
          ${upgrade?`<small>${upgrade.available?'可升级至 '+esc(upgrade.version?.slice(0,12)):'未发现新版本'}</small>`:''}
          <small>${s.canUpdate===false?'当前分支或环境不支持升级。':''}撤销影响整个客户端最近一次应用或升级，变更后可能需要重载。</small></section>`;
        const input=byId('client-prompt'),model=byId('client-model');
        if (input) {
          input.value=drafts.get(key) || '';
          const strength=byId('client-effort');
          model.onchange=()=>{
            const a=agents[model.value];
            if (a && selected!==choiceKey(a)) {selected=choiceKey(a);effort='';}
            const levels=a?.efforts || [];
            if (!levels.includes(effort)) effort='';
            strength.hidden=byId('client-effort-label').hidden=!levels.length;
            strength.innerHTML='<option value="">引擎默认</option>'+levels.map(v=>`<option value="${esc(v)}">${esc(v)}</option>`).join('');
            strength.value=effort;
            strength.onchange=()=>{effort=strength.value;};
            input.oninput();
          };
          input.oninput=()=>{
            if (input.value) drafts.set(key,input.value); else drafts.delete(key);
            const a=agents[model.value];
            body.querySelector('[data-client-op=start]').disabled=!s.ready || !a || a.login==='signed-out' ||
              job?.state==='working' || !input.value.trim();
          };
          model.onchange();
        }
      }
      async function execute(op) {
        if (!live()) return;
        const b=find(pageId,nodeId);
        const job=started || b;
        const target={...scope,id:job?.id};
        const global=['checkUpdate','update','undo','refresh'].includes(op);
        if (!global && (!b || !owner(pageId,nodeId))) throw Error('绑定已变化，请刷新');
        if (op==='refresh') {
          await read(true);
          started=null;
          change=verification=upgrade=null;
          return;
        }
        if (op.startsWith('answer-') || op==='stop') {
          if (op==='stop') {
            if (!await askAction('停止本次定制？','已写入隔离工作区的改动会保留。','停止定制',true) || !live()) return;
            await request('stop',target);
          } else if (question) {
            await request('answer',{...target,questionId:question.id,index:Number(op.slice(7))});
          }
          started=null;
        } else if (op==='start') {
          const a=choices.find(item=>choiceKey(item)===selected),prompt=drafts.get(key)?.trim();
          if (!a || a.login==='signed-out' || !prompt || !status.ready || job?.state==='working') return;
          const next=await request(op,{...scope,prompt,agent:a.agent,model:a.model,
            ...(a.runtime==='direct' && {runtime:'direct',effort})});
          if (!next?.id) throw Error('未收到定制任务标识，请刷新');
          started={...next,state:next.state || 'working'};
          drafts.delete(key);
          change=verification=null;
          feedback.textContent='已提交定制，请刷新查看进度';
        } else if (op==='diff') {
          verification=null;
          change=await request(op,target);
          change.id=target.id;
          return;
        } else if (op==='verify') {
          verification=null;
          if (change?.id!==target.id) throw Error('请重新查看变更');
          const result=await request(op,target);
          const fresh=await request('diff',target);
          change={...fresh,id:target.id};
          verification=result.passed && fresh.verified===false
            ? {passed:false,summary:'变更已更新，请重新验证'} : result;
          return;
        } else if (op==='checkUpdate') {
          upgrade=null;
          upgrade=await request(op);
          return;
        } else {
          if (op==='apply' && (status.canApply===false || job?.state!=='done' || verification?.passed!==true || change?.id!==target.id)) return;
          if (op==='update' && (status.canUpdate===false || !upgrade?.available || !upgrade.version)) return;
          const prompts={
            unbind:['解除客户端连接？','保留原任务与普通聊天。','解除连接'],
            apply:['应用已验证的变更？','将修改本机客户端的 '+(change?.files.length || 0)+' 个文件，可能需要重载。','应用变更'],
            update:['升级至 '+(upgrade?.version?.slice(0,12) || '')+'？','将更新本机客户端，完成后可能需要重载。','确认升级'],
            undo:['撤销最近一次变更？','将回滚本机客户端最近一次应用或升级，影响所有工作区。','确认回滚']
          };
          if (!prompts[op] || !await askAction(...prompts[op],true) || !live()) return;
          if (op==='apply') {
            const fresh=await request('diff',target);
            if (fresh.verified===false || fresh.diff!==change.diff || JSON.stringify(fresh.files)!==JSON.stringify(change.files)) { change=verification=null; throw Error('变更已更新，请重新查看并验证'); }
          }
          if (op==='update') {
            const fresh=await request('checkUpdate');
            if (!fresh.available || fresh.version!==upgrade.version) { upgrade=null; throw Error('版本已变化，请重新检查'); }
          }
          if (!live()) return;
          const result=await request(op,op==='update'?{version:upgrade.version}:op==='apply'?target:op==='unbind'?scope:{});
          change=verification=upgrade=started=null;
          feedback.textContent=result?.summary || (op==='unbind'?'已解除连接':'操作完成');
          if (result?.needsReload && !/重载|重启/.test(feedback.textContent)) feedback.textContent+=' · 请重载客户端';
          if (!live()) showToast(feedback.textContent);
          if (op==='unbind') {drafts.delete(key);closeModal();}
        }
        try { await read(true); }
        catch { checked=0; feedback.textContent+=' · 状态刷新失败，请重试'; }
        if (started?.id===find(pageId,nodeId)?.id) started=null;
      }
      async function run(op) {
        if (busy) return showToast('本机操作进行中，请稍后刷新');
        busy=true;
        body.inert=true;
        feedback.textContent='处理中…';
        try {
          await execute(op);
          if (feedback.textContent==='处理中…') feedback.textContent='';
        } catch (error) {feedback.textContent=error.message;}
        finally {
          busy=false;
          body.inert=false;
          render();
          if (live() && op==='verify') body.querySelector('.client-result')?.scrollIntoView({block:'nearest'});
        }
      }
      body.onclick=e=>{
        const btn=e.target.closest('[data-client-op]');
        if (btn && !btn.disabled) void run(btn.dataset.clientOp);
      };
      if (status) render();
      if (!status || Date.now()-checked>60000) void run('refresh');
    }
    // Login probes describe only the Dashboard's own worker. Never annotate remote catalogs.
    function login(hostId,value) {
      const id=ui.snap?.hubMode==='remote-bridged'?ui.snap.hubConfig?.workerId:'local';
      if (!local() || !id || id!==hostId) return 'unknown';
      return status?.agents?.find(a=>a.agent+'::'+a.model===value)?.login || 'unknown';
    }
    return {open,read,login,bind,cards,edges,button,signature};
  })();
  ui.client=clientUI;

  // Device-wide preference. Never attach it to a task, draft, approval or shared snapshot.
  function accessDashboard() {
    return clientLocal(ui.snap) && !ui.hubDisconnected && window.top===window.self;
  }

  function localDirectComposer() {
    if (!accessDashboard() || !ui.inspectorOpen) return false;
    const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!node || node.planId || !isDirectTask(node) || isLegacyCodex(node) || changingHosts.has(node.id)) return false;
    const bridged=ui.snap.hubMode==='remote-bridged';
    const local=bridged ? ui.snap.hubConfig?.workerId : 'local';
    const owner=node.sessionHost || node.launchedHost;
    const host=relayTargetHost(node) || page.projectHost || 'auto';
    return Boolean(local && (!bridged || ui.snap.hubConfig?.enabled) &&
      (host===local || (!bridged && host==='auto' && findHostMeta(host).id===local)) &&
      (!node.orcaSessionId || !owner || owner===local));
  }

  ui.access=(()=>{
    const labels={default:'默认权限',full:'完全访问权限'};
    let mode='',pending='',message='',openedLink=false;
    function composerNode() {
      if (!ui.inspectorOpen) return;
      const node=activePage()?.nodes.find(n=>n.id===ui.inspectorNodeId);
      if (node && node.kind!=='resource') return node;
    }
    function guidance() {
      // Only navigate to a loopback Dashboard. Never accept a target or mode from a snapshot.
      const origin=clientLocal(ui.snap) ? location.origin : 'http://127.0.0.1:18960';
      const url=origin+'/#access-settings';
      return `<section class="mf-section access-guide">
        <strong>请在运行直连任务的电脑上设置</strong>
        <small>此入口不能查看或修改权限。请在目标电脑打开 MindFlow 的本机 Dashboard，点击聊天输入框旁的「权限」，选择默认权限或完全访问权限。开启完全访问需在该电脑的系统弹窗中确认。</small>
        <small>设置覆盖该电脑后续所有层级的直连任务。Orca 会话和其他电脑的权限独立管理。</small>
        <a data-web-link href="${url}" target="_blank" rel="noopener noreferrer">打开这台电脑的本机权限设置 ↗</a>
        <small>此链接只打开当前电脑。若无法打开，请启动 MindFlow，在浏览器访问 ${url}（自定义端口请替换）。</small>
      </section>`;
    }
    function openSelector() {
      const local=accessDashboard();
      openModal(formHead(local?'本机直连权限':'如何设置直连权限','shield')+
        '<div class="mf-body">'+(local?fields():guidance())+'</div>',{compact:true});
      if (local) {
        bind();
        void update();
      }
    }
    function fields() {
      return `<section id="access-settings" class="mf-section" aria-label="本机直连权限">
        <small>适用于本机所有项目中后续运行的直连任务，包括其他设备派到本机的任务，以及 Orca 父节点下在本机直连的所有层级子任务。下轮生效，不会自动答复待确认问题。</small>
        <small>Orca 会话由 Orca 单独管理。其他电脑上的任务使用各自的权限，请到对应电脑设置。</small>
        <div class="access-options">${Object.entries(labels).map(([value,label])=>
          `<button type="button" class="pop-item" data-access="${value}" disabled>
            <span><strong>${label}</strong><small>${value==='default'?'使用引擎默认限制，切回即可撤回完全访问。':'允许读写工作区外的文件、执行命令。开启时需在本机系统弹窗中确认。'}</small></span>${ICONS.check}</button>`).join('')}
        </div>
        <div class="access-feedback"><small role="status"></small><button type="button" class="mini-tool" hidden>重新读取</button></div>
      </section>`;
    }
    function settings() {
      return accessDashboard() ? `<details id="access-disclosure"><summary>本机直连权限<small></small></summary>${fields()}</details>` : '';
    }
    function paint() {
      const local=accessDashboard(), chip=byId('access-mode'), panel=byId('access-settings');
      const label=local && labels[mode] || '直连权限';
      chip.hidden=!composerNode();
      if (!chip.hidden) {
        const direct=local && localDirectComposer();
        const state=pending==='full'?'权限确认中':pending==='default'?'权限切换中':label;
        let text='权限设置';
        if (local) text=direct?state:'本机直连'+(mode?' · '+state:'权限');
        chip.title=chip.ariaLabel=!local?'权限设置 · 查看本机 Dashboard 入口':
          '本机直连权限'+(mode?' · '+label+' · 下轮生效':'')+(direct?'':' · 不改变 Orca 或其他电脑的权限');
        chip.dataset.mode=local?mode:'';
        if (chip.dataset.label!==text) {
          chip.dataset.label=text;
          chip.innerHTML=ICONS.shield+'<span>'+text+'</span>'+ICONS.chevDown;
        }
        chip.onclick=()=>{if (composerNode()) openSelector();};
      }
      if (!panel) return;
      const summary=byId('access-disclosure')?.querySelector('summary small');
      if (summary) summary.textContent=mode?label:'展开查看';
      for (const button of panel.querySelectorAll('[data-access]')) {
        const active=local && button.dataset.access===mode;
        button.classList.toggle('active',active);
        button.setAttribute('aria-pressed',String(active));
        button.disabled=!local || !!pending || !mode;
      }
      panel.querySelector('[role=status]').textContent=!local?'请在本机 Dashboard 操作':
        pending==='full'?'请在本机系统弹窗中确认…':pending==='default'?'正在撤回完全访问…':
        pending==='read'?'正在读取权限…':message;
      panel.querySelector('.mini-tool').hidden=!local || !!pending || !!mode;
    }
    async function update(target) {
      if (!accessDashboard() || pending || (target && (!mode || target===mode))) return;
      pending=target || 'read';
      message='';
      paint();
      try {
        // The Dashboard requires a separate native confirmation for elevation.
        // A cancelled or ambiguous write is never retried automatically.
        const result=target ? await requestHub('mindflow.setAccessMode',{mode:target,confirmed:true})
          : await requestHub('mindflow.getAccessMode',{});
        mode=accessDashboard()?result.mode:'';
        if (target && mode) message='已切换为'+labels[mode]+'，下轮生效。';
      } catch (err) {
        mode='';
        message=err.name==='TimeoutError' || err.name==='AbortError' || err.name==='TypeError'
          ? '连接中断或超时，权限状态未确认。请重新读取，系统不会自动重发。'
          : err.message || '权限未确认，请重新读取。';
      } finally {
        pending='';
        paint();
      }
    }
    function bind() {
      const panel=byId('access-settings');
      if (!panel) return;
      for (const button of panel.querySelectorAll('[data-access]')) {
        button.onclick=()=>{if (button.isConnected && !button.disabled) void update(button.dataset.access);};
      }
      panel.querySelector('.mini-tool').onclick=()=>update();
      const disclosure=byId('access-disclosure');
      if (disclosure) disclosure.ontoggle=()=>{
        if (disclosure.isConnected && disclosure.open) void update();
      };
      paint();
    }
    function sync() {
      if (!accessDashboard()) mode='';
      paint();
      // A link can only open the picker, never select an option.
      if (!openedLink && location.hash==='#access-settings' && accessDashboard()) {
        openedLink=true;
        openSelector();
      }
    }
    return {settings,bind,sync};
  })();
