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

  function clientState(binding) {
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
      let change=null,verification=null,upgrade=null,selected='',started=null;
      const action=(op,label,disabled=false,primary=false)=>`<button type="button" class="icon-pill-btn${primary?' primary':''}" data-client-op="${op}" ${disabled?'disabled':''}>${label}</button>`;
      function render() {
        if (!live()) return;
        const s=status || {};
        const b=find(pageId,nodeId);
        const agents=s.agents || [];
        const job=started || b;
        const ready=!!job?.id && job.state!=='working';
        const current=agents.findIndex(a=>a.agent===node.agent && a.model===node.model && a.login!=='signed-out');
        if (!selected) selected=String(current>=0?current:Math.max(0,agents.findIndex(a=>a.login==='signed-in')));
        const files=change?.files || [];
        body.innerHTML=`<div class="client-bar"><strong>${esc(s.version?.slice(0,12) || '版本未知')} · ${esc(s.branch || '分支未知')}</strong>
          <span>${b?clientState(job):s.ready?'已就绪':'未就绪'}</span>${action('refresh','刷新')}</div>
          ${s.reason?`<small>${esc(s.reason)}</small>`:''}
          ${scoped && !b?'<small>本机未找到此绑定，请从任务右侧重新连接。</small>':''}
          ${scoped && b?`<section class="mf-section">
            <label for="client-prompt">定制指令</label>
            <textarea class="mf-textarea" id="client-prompt" maxlength="32000" rows="3" placeholder="例如，将画布任务卡片的圆角调小，保留深浅主题"></textarea>
            <label for="client-model">本机 Agent 与模型</label>
            <select class="mf-select" id="client-model">${agents.map((a,i)=>`<option value="${i}" ${i===Number(selected)?'selected':''} ${a.login==='signed-out'?'disabled':''}>${esc([a.agent,a.label || a.model,clientLogin(a.login)].join(' · '))}</option>`).join('') || '<option>暂无可用模型</option>'}</select>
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
          input.oninput=model.onchange=()=>{
            selected=model.value;
            if (input.value) drafts.set(key,input.value); else drafts.delete(key);
            const a=agents[Number(selected)];
            body.querySelector('[data-client-op=start]').disabled=!s.ready || !a || a.login==='signed-out' ||
              job?.state==='working' || !input.value.trim();
          };
          input.oninput();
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
        if (op==='start') {
          const a=status.agents[Number(selected)],prompt=drafts.get(key)?.trim();
          if (!a || a.login==='signed-out' || !prompt || !status.ready || job?.state==='working') return;
          const next=await request(op,{...scope,prompt,agent:a.agent,model:a.model});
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
