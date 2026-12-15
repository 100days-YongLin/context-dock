  function canOpenDesktop(node) {
    if (node?.agent==='codex-desktop') return !!node.orcaSessionId && localDesktopNode(node);
    const {hubMode,hubConfig,remoteUnavailable}=ui.snap;
    const local=hubConfig?.enabled?hubConfig.workerId:'local';
    return node?.agent==='codex-native' && !!node.orcaSessionId && !remoteUnavailable &&
      (!isOrcaFrame && location.protocol==='http:' && ['127.0.0.1','localhost'].includes(location.hostname)) &&
      (hubMode==='local' || (hubMode==='remote-bridged' && hubConfig?.enabled)) &&
      !!local && (node.sessionHost || node.host)===local;
  }

  async function openDesktopNode(pageId,nodeId,expectedSessionId) {
    const node=ui.snap.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
    if (!canOpenDesktop(node)) return showToast('请在所属 Mac 的本机面板打开原桌面会话');
    if (expectedSessionId!==node.orcaSessionId) return showToast('会话已切换，请刷新后再打开 Codex');
    await requestHub('mindflow.openDesktop',{pageId,nodeId,expectedSessionId});
    showToast('已打开 Codex 窗口');
  }

  function spawnChildBranch(parentId) {
    const parent=activePage()?.nodes.find(n=>n.id===parentId);
    if (parentId && !parent) return showToast('上级任务已移除');
    openTaskModal(parent?'create-child':'create-root',parent);
  }

  function openSpawnSubagentModal(id) {
    const parent=activePage()?.nodes.find(n=>n.id===id);
    if (parent) openTaskModal('spawn-subagent',parent);
  }

  function editTask(id,session=null) {
    const task=session || activePage()?.nodes.find(n=>n.id===id);
    if (task) openTaskModal(session?'import-session':'edit',task);
  }

  function taskModelOptions(host,models,preferred) {
    const available=models.filter(m=>!host.modelKeys?.length || host.modelKeys.includes(m.value));
    return {available,selected:available.find(m=>m.value===preferred) || available[0]};
  }

  function taskEffortOptions(model,previous) {
    const levels=(model?.efforts || []).map(e=>e.value || e).filter(v=>Object.hasOwn(effortLabels,v));
    return {levels,selected:[previous,model?.defaultEffort,...levels].find(v=>levels.includes(v)) || ''};
  }

  function openTaskModal(mode,source,offset) {
    const page=activePage();
    if (!page) return;
    const importing=mode==='import-session', editing=mode==='edit' || importing;
    const spawning=mode==='spawn-subagent', resource=mode==='create-from-resource';
    const notify=resource && source.resourceType==='feishu-bot';
    const parent=spawning || mode==='create-child' ? source : null;
    const task=editing ? source : null;
    if (importing && task.orcaSessionId?.startsWith('codex-native:') && threadInUse(task.orcaSessionId)) {
      return showToast('该线程已有绑定，请打开原节点');
    }
    const mac=desktopHost();
    if (task?.agent==='codex-desktop' && !localDesktopNode(task)) return showToast('请在所属 Mac 的本机 Dashboard 编辑');
    const origin=task?.sessionHost || task?.host;
    const key=editing && !importing ? draftKey(task.id,'chat') : '';
    const draft=key ? readDraft(key) ?? (task.orcaSessionId?'':task.prompt || '') : '';
    const title=editing?task.title:notify?'新任务':resource?'分析 · '+resourceCaption(source).title:spawning?'执行 · '+parent.title:parent?'新子任务':'新任务';
    const heading=editing?'编辑任务':notify?'新建任务并绑定通知':resource?'基于资料新建任务':spawning?'派生子代理执行':parent?'新建下游子任务':'新建 AI 任务';
    const inherited=cleanNodeOutputs(parent?.outputs).length;
    const prompt=spawning?'请按上级任务的要求执行，完成后汇报结果与验证情况。':draft;
    const {models,hosts}=ui.snap.catalog;
    const preferredHost=(task && relayTargetHost(task)) || parent?.host || page.projectHost;
    const initialHost=hosts.find(h=>h.id===preferredHost && (editing || parent || h.online)) || hosts.find(h=>h.online) || hosts[0];
    const modelKey=spawning?'codex::gpt-6.3-astra':source?.model?(source.agent==='codex-native'?'codex':source.agent)+'::'+source.model:'antigravity::gemini-4-neon';
    let effort=spawning?'':source?.effort || '';
    openModal(`${formHead(heading,spawning?'bolt':'spark')}
      <div class="mf-body">
        ${parent || resource?`<div class="mf-origin">${ICONS[notify?'botBadge':resource?source.resourceType:'branch']}<span>${notify?'下游通知':resource && source.resourceType==='hzpj'?'上游只读输入':resource?'上游输入':'上级任务'} · ${esc(source.title)}${inherited?' · 自动继承 '+inherited+' 项上级产出':''}</span>
          ${parent && !spawning?'<button class="mini-tool" id="switch-resource">改连下游资料</button>':''}</div>`:''}
        <section class="mf-section">
          <label for="task-name">任务名称</label>
          <input data-autofocus id="task-name" maxlength="100" value="${esc(title.slice(0,100))}">
          ${task?.orcaSessionId && task.agent!=='codex-native'?renameOption(origin,'会话'):''}
          <label for="task-duty">节点职责 <small>显示在连线上，供上级按职责派活</small></label>
          <input id="task-duty" maxlength="32" value="${esc(task?.duty || '')}" placeholder="例如：代码、绘图、UI设计、调研检索、测试验收">
          <div class="duty-options" role="group" aria-label="快捷填写职责">
            ${['代码','绘图','UI设计','调研检索','测试审校'].map(d=>`<button type="button" data-duty="${d}">${d}</button>`).join('')}
          </div>
          ${task?.planId?'':`<label for="task-text">${task?.orcaSessionId?'下一条指令草稿':'启动指令'}${task?.orcaSessionId && task.prompt?' <button id="reuse-prompt" class="mini-tool">填入上次指令</button>':''}</label>
          <textarea rows="3" id="task-text" placeholder="${editing?'保存后不会自动发送':'可留空，稍后在对话中启动'}">${esc(prompt)}</textarea>`}
          <details class="mf-disclosure" ${task?.note?'open':''}><summary>任务备注 <small>仅画布显示，不发送给 AI</small></summary>
            <textarea rows="2" id="task-note" aria-label="任务备注" maxlength="500">${esc(task?.note || '')}</textarea></details>
        </section>
        <section class="mf-section">
          <label for="task-runtime">执行模式</label>
          <select id="task-runtime" ${task?.orcaSessionId || task?.planId || task?.agent==='codex-desktop'?'disabled':''}>
            <option value="orca">Orca</option>
            <option value="codex-native" ${task?.agent==='codex-native'?'selected':''} ${ui.snap.hubMode==='standalone' && !hosts.some(h=>h.codexExec)?'disabled':''}>Codex CLI</option>
            ${mac && !spawning && !resource && (!editing || task?.agent==='codex-desktop')?`<option value="codex-desktop" ${task?.agent==='codex-desktop'?'selected':''}>Codex 桌面端</option>`:''}
          </select>
          <div id="app-options" hidden>
            <small>在本机 Codex 桌面端选择模型并手动发送。创建后可在抽屉打开并预填，发送后回到画布绑定真实会话。仅传输入框文字，资料和附件不会自动带入。</small>
            ${!editing && !parent && !resource?'<label for="app-session">导入已有桌面会话（可选）</label><select id="app-session"></select>':''}
          </div>
          <div id="desktop-options" hidden>
            <small>通过 Codex CLI 执行，桌面端权限单独授权。模型和思考强度在下次发送时生效。</small>
            ${mac && !editing && !parent && !resource?'<label for="desktop-session">导入已有会话</label><select id="desktop-session"><option value="">新建 CLI 会话</option></select>':''}
          </div>
          <div id="orca-options"><strong>运行模型与算力</strong>
          <div class="mf-compute"><label>运行设备<select id="task-host">${hosts.map(h=>`<option value="${esc(h.id)}">${esc(stripLeadingEmoji(h.label))} (${h.online?'在线':'离线'})</option>`).join('') || '<option value="auto">自动选择 (离线)</option>'}</select></label>
          <label>AI 模型<select id="task-model"></select></label></div>
          <div id="task-effort" role="radiogroup" aria-label="思考强度"></div>
          <small id="task-relay" hidden>将在下次发送消息时以新配置接力。</small></div>
        </section>
      </div>
      <footer class="mf-foot">${formCancel}
        <button class="icon-pill-btn ${editing?'primary':''}" id="save-task">${editing?'保存':spawning?'仅创建待命':'仅创建'}</button>
        ${editing?'':`<button class="icon-pill-btn primary" id="run-task">${spawning?'立即派生执行':'创建并运行'} <kbd>⌘↵</kbd></button>`}
      </footer>`);
    const name=byId('task-name'), text=byId('task-text'), save=byId('save-task'), run=byId('run-task');
    const device=byId('task-host'), model=byId('task-model'), levels=byId('task-effort'), sync=byId('sync-orca');
    const form=byId('modal-panel');
    const duty=byId('task-duty'), presets=form.querySelectorAll('[data-duty]');
    duty.oninput=()=>{
      for (const option of presets) option.setAttribute('aria-pressed',String(option.dataset.duty===duty.value.trim()));
    };
    for (const option of presets) option.onclick=()=>{
      duty.value=option.dataset.duty;
      duty.oninput();
    };
    duty.oninput();
    if (initialHost) device.value=initialHost.id;
    const host=()=>findHostMeta(device.value);
    const runtime=byId('task-runtime'),sessions=byId('desktop-session');
    const desktop=()=>runtime.value==='codex-native';
    const app=()=>runtime.value==='codex-desktop';
    const appSession=byId('app-session');
    if (appSession) appSession.onchange=updateActions;
    let availableThreads=[];
    function updateActions() {

      byId('desktop-options').hidden=!desktop();
      byId('app-options').hidden=!app();
      byId('orca-options').hidden=app();
      if (app()) {
        if (run) run.hidden=true;
        save.disabled=!mac || mac!==desktopHost();
        save.textContent=editing?'保存':appSession?.value?'导入会话':'仅创建';
        save.classList.add('primary');
        return;
      }
      if (run) {
        run.hidden=desktop() && !!sessions?.value;
        run.textContent=spawning?'立即派生执行 ⌘↵':'创建并运行 ⌘↵';
        save.textContent=run.hidden?'导入会话':spawning?'仅创建待命':'仅创建';
      }
      const online=host().online;
      save.disabled=!model.value && !editing;
      if (run) {
        run.disabled=run.hidden || !text.value.trim() || !online || !model.value;
        run.title=!online?'目标设备离线':!text.value.trim()?'填写启动指令后可立即运行':'Ctrl / ⌘ + Enter';
        save.classList.toggle('primary',run.disabled);
      }
      const note=byId('task-relay');
      const [agent,modelId]=model.value.split('::');
      const relay=!desktop() && task?.orcaSessionId && sessionRelay({...task,agent,model:modelId,
        host:device.value,sessionHost:origin,effort});
      note.hidden=!relay;
      if (relay) note.textContent=relay==='conversation' ? conversationRelayNote(task) : '将在下次发送消息时切换设备。';
    }
    function paintEfforts() {
      const meta=models.find(m=>m.value===model.value);
      const {levels:values,selected}=taskEffortOptions(meta,effort);
      effort=selected;
      levels.hidden=!values.length;
      levels.innerHTML=values.length?`<span>思考强度</span><div>${values.map(v=>`<label><input type="radio" name="effort" value="${v}" ${effort===v?'checked':''}><span>${effortLabels[v]}${v===meta.defaultEffort?' · 默认':''}</span></label>`).join('')}</div>`:'';
      updateActions();
    }
    function paintModels(preferred) {
      const {available,selected}=taskModelOptions(desktop()?{}:host(),desktop()?models.filter(m=>m.value.startsWith('codex::')):models,preferred);
      model.replaceChildren();
      for (const [agent,label] of [['antigravity','Antigravity · Gemini & Claude'],['codex','Codex · OpenAI']]) {
        const group=document.createElement('optgroup');
        group.label=label;
        for (const m of available.filter(m=>m.agent===agent)) group.append(new Option(stripLeadingEmoji(m.label).replace(/^(Codex|Antigravity)\s*·\s*/i,''),m.value));
        if (group.children.length) model.append(group);
      }
      if (selected) model.value=selected.value;
      paintEfforts();
    }
    function paintRuntime() {
      const standalone=ui.snap.hubMode==='standalone';
      const local=ui.snap.hubConfig?.enabled?ui.snap.hubConfig.workerId:'local';
      if (app()) {
        device.value=mac;
        if (appSession && !appSession.options.length) {
          void runUiTask(()=>loadDesktopChoices(appSession,'新建未绑定节点',mac));
        }
        return updateActions();
      }
      device.disabled=desktop() && (!!task?.orcaSessionId || !standalone);
      for (const opt of device.options) opt.disabled=desktop() && standalone && !hosts.find(h=>h.id===opt.value)?.codexExec;
      if (desktop()) device.value=task?.orcaSessionId?origin:standalone?hosts.find(h=>h.codexExec)?.id:local;
      else device.value=initialHost?.id || 'auto';
      paintModels(modelKey);
    }
    paintRuntime();
    let configDirty=false;
    runtime.onchange=async()=>{
      configDirty=true;
      paintRuntime();
      if (!desktop() || !sessions || availableThreads.length) return;
      try {
        availableThreads=await callHub('mindflow.nativeSessions',{});
        for (const t of availableThreads) if (!threadInUse(t.orcaSessionId)) sessions.append(new Option((t.title || '未命名')+' · '+t.cwd,t.orcaSessionId));
      } catch(e) {showToast(e.message);}
    };
    if (sessions) sessions.onchange=()=>{
      const t=availableThreads.find(t=>t.orcaSessionId===sessions.value);
      name.value=t?.title || title;
      if (t?.model) paintModels('codex::'+t.model);
      updateActions();
    };
    device.onchange=()=>{configDirty=true;paintModels(model.value);};
    model.onchange=()=>{configDirty=true;paintEfforts();};
    levels.onchange=e=>{configDirty=true;effort=e.target.value;updateActions();};
    if (text) text.oninput=updateActions;
    if (sync) {
      sync.checked=false;
      let chosen=false;
      sync.onchange=()=>{ chosen=true; };
      name.oninput=()=>{ if (!chosen) sync.checked=name.value.trim()!==task.title; };
    }
    if (byId('switch-resource')) byId('switch-resource').onclick=()=>openResourceModal(parent);
    if (byId('reuse-prompt')) byId('reuse-prompt').onclick=()=>{ text.value=task.prompt; text.focus(); };
    name.select();
    form.onkeydown=e=>{
      if (!e.isComposing && e.key==='Enter' && (e.target===name || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        ((e.metaKey || e.ctrlKey) && run && !run.hidden && !run.disabled ? run : save).click();
      }
    };
    function submit(immediate) {
      if (save.disabled || activePage()?.id!==page.id) return;
      if (!name.value.trim()) { name.focus(); return showToast('请填写任务名称'); }
      const [agent,modelId]=model.value.split('::');
      const fields={title:name.value.trim(),duty:duty.value.trim().slice(0,32),note:byId('task-note').value.trim()};
      if (app() && (resource || spawning || (editing && task.agent!=='codex-desktop') || !mac || desktopHost()!==mac || immediate)) return showToast('请在所属 Mac 的本机 Dashboard 仅创建桌面节点');
      const config=app()?{host:mac,agent:'codex-desktop',model:'desktop',effort:''}:{host:device.value,agent:desktop()?'codex-native':agent,model:modelId,effort};
      const prompt=text?.value || '';
      save.disabled=true;
      if (app() && appSession?.value) return runUiTask(async()=>{
        try {
          const saved=await bindDesktopThread(page.id,null,appSession.value,mac,fields);
          if (saved && save.isConnected) {
            closeModal();
            if (prompt) storeDraft(draftKey(saved.id,'chat'),prompt);
            locateTask(saved.id);
          }
        } finally {save.disabled=false;}
      });
      if (desktop() && sessions?.value) return runUiTask(async()=>{
        const sid=sessions.value;
        if (threadInUse(sid)) {save.disabled=false;return showToast('此会话已绑定到其他节点');}
        try {
          ui.snap=await callHub('mindflow.mutate',{op:'importSession',pageId:page.id,orcaSessionId:sid,editLabel:true,...fields,...config});
          closeModal(); renderAll(true);
          const n=ui.snap.pages.find(p=>p.id===page.id)?.nodes.find(n=>n.orcaSessionId===sid);
          if (n) locateTask(n.id);
        } finally {save.disabled=false;}
      });
      if (!editing) {
        closeModal();
        return createTask(page,parent,resource?source:null,{...fields,...config,prompt,offset},immediate);
      }
      return runUiTask(async()=>{
        try {
          const modeChanged=config.agent!==task.agent;
          const settingsChanged=model.value!==modelKey || device.value!==initialHost?.id ||
            effort!==(task.effort || models.find(m=>m.value===modelKey)?.defaultEffort || '');
          const changed=configDirty && (modeChanged || (!app() && model.value && settingsChanged));
          if (!task.orcaSessionId && prompt!==draft) fields.prompt=prompt;
          const rename=sync?.checked && fields.title!==task.title;
          let id=task.id;
          if (importing || rename) {
            const input=importing?{op:'importSession',orcaSessionId:task.orcaSessionId,host:task.host,agent:task.agent,model:task.model,workDir:task.workDir,editLabel:true}:{op:'updateNode',nodeId:id,...(changed?config:{})};
            const result=await callHub('mindflow.mutate',{...input,pageId:page.id,...fields,
              ...(rename?{syncOrca:true,expectedSessionId:task.orcaSessionId,expectedHost:origin}:{})});
            if (importing) id=result.pages.find(p=>p.id===page.id).nodes.find(n=>n.orcaSessionId===task.orcaSessionId).id;
            ui.snap=result;
            renderAll(true);
          }
          if (save.isConnected) closeModal();
          if (changed && importing || !rename && !importing) updateTaskOptimistically(ui.snap.pages.find(p=>p.id===page.id),id,{...fields,...(changed?config:{})});
          if (prompt!==draft) {
            const draftId=key || draftKey(id,'chat');
            storeDraft(draftId,prompt);
            if (composer.dataset.key===draftId) {composer.value=prompt;resizeComposer(composer);updateSendAvailability();}
          }
        } finally {save.disabled=false;}
      });
    }
    save.onclick=()=>submit(false);
    if (run) run.onclick=()=>submit(true);
  }

  async function createTask(page,parent,resource,fields,immediate) {
    if (fields.agent==='codex-desktop') {
      if (resource) return showToast('Codex 桌面端不支持挂载资料');
      if (!desktopHost() || fields.host!==desktopHost()) return showToast('本机设备已变化，请重新选择');
      immediate=false;
    }
    const pageId=page.id, parentId=parent?.id || null;
    const nodeId='node_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
    const direction=resource?.resourceType==='feishu-bot'?'downstream':'upstream';
    const previous=page.selectedNodeId;
    if (fields.agent==='codex-desktop') storeDraft(draftKey(nodeId,'chat'),fields.prompt || '');
    const node={id:nodeId,parentId,...fields,liveState:'idle',createdAt:Date.now(),outputs:[],orcaSessionId:'',
      ...(immediate?{planStepState:'sending'}:{}),...(resource?{[direction+'Ids']:[resource.id]}:{}),
      inputs:fields.agent==='codex-desktop'?[]:cleanNodeOutputs(parent?.outputs).map((o,i)=>({
        id:nodeId+'_'+i,kind:'output',title:o.title,filePath:o.filePath || '',content:o.summary || ''
      }))};
    page.nodes.push(node);
    page.selectedNodeId=ui.snap.selectedNodeId=nodeId;
    const finishDispatch=immediate && beginDispatch(nodeId);
    if (immediate) {
      storeDraft(draftKey(nodeId,'chat'),'');
    }
    const dependency=pendingNodeEdits.get(parentId)?.tail || pendingNodeCreates.get(parentId)?.promise;
    let persisted=false;
    const pending={node,pageId,beforeLaunch:true};
    async function create() {
      if (parent && immediate && fields.agent!=='codex-native' && !pending.cancelLaunch) {
        pending.beforeLaunch=false;
        const result=await callHub('mindflow.spawnSubagent',{pageId,childNodeId:nodeId,parentNodeId:parentId,
          parentSessionId:parent.orcaSessionId || '',workDir:parent.workDir || page.workDir || '',
          ...fields,modelQuery:fields.agent+'::'+fields.model});
        return result.snapshot;
      }
      let result=await callHub('mindflow.mutate',{op:'addNode',pageId,nodeId,parentId,...fields});
      persisted=true;
      if (resource) result=await callHub('mindflow.mutate',{op:'linkResource',pageId,taskId:nodeId,resourceId:resource.id,direction});
      // This is the creation transaction itself. Waiting on callHub(nodeId) here would deadlock.
      pending.beforeLaunch=false;

      if (immediate && !pending.cancelLaunch) result=await requestHub('mindflow.runNode',{pageId,nodeId,promptOverride:fields.prompt});
      return result;
    }
    const promise=Promise.resolve(dependency).then(create);
    pending.promise=promise;
    pendingNodeCreates.set(nodeId,pending);
    renderAll(true);
    locateTask(nodeId);
    if (!immediate) composer.focus();
    try {
      const snapshot=await promise;
      const saved=snapshot.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
      if (!saved) throw Error('服务端未返回新任务');
      const current=ui.snap.pages.find(p=>p.id===pageId);
      const live=current?.nodes.find(n=>n.id===nodeId);
      if (live) {
        delete live.planStepState;
        Object.assign(live,saved);
      } else current?.nodes.push(saved);
    } catch (err) {
      const current=ui.snap.pages.find(p=>p.id===pageId);
      if (!persisted && current) {
        current.nodes=current.nodes.filter(n=>n.id!==nodeId);
        if (current.selectedNodeId===nodeId) current.selectedNodeId=previous;
        if (ui.snap.selectedNodeId===nodeId) ui.snap.selectedNodeId=previous;
        if (ui.inspectorNodeId===nodeId) closeInspector();
      }
      showToast((persisted?'任务已创建，后续操作失败 · ':'')+err.message);
      if (persisted && composer.dataset.key===draftKey(nodeId,'chat') && !composer.value) {
        composer.value=fields.prompt;
        composer.oninput();
      }
      void reloadSnapshot(true);
    } finally {
      delete node.planStepState;
      pendingNodeCreates.delete(nodeId);
      if (finishDispatch) finishDispatch();
      renderAll(true);
      if (ui.inspectorNodeId===nodeId) void refreshInspectorChat(true);
    }
  }
