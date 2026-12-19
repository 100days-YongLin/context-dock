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
    const available=host.orcaAvailable===false?[]:models.filter(m=>!host.modelKeys?.length || host.modelKeys.includes(m.value));
    return {available,selected:available.find(m=>m.value===preferred) || available[0]};
  }

  function taskEffortOptions(model,previous) {
    const levels=(model?.efforts || []).map(e=>e.value || e).filter(v=>Object.hasOwn(effortLabels,v));
    return {levels,selected:[previous,model?.defaultEffort,...levels].find(v=>levels.includes(v)) || ''};
  }

  const firstTaskPrompt='调用 context_dock 的 get_active_context。只读查看项目 README，写三条上手建议。没有 README 时，只列出一级文件夹。用 record_task_output 将结果归档到当前节点，标题为「首次体验」。不要修改项目文件。如果工具不可用，请告诉我缺少哪个工具。';

  function openTaskModal(mode,source,offset) {
    const page=activePage();
    if (!page) return;
    const root=mode==='create-root', first=root && !hasGuideTask(page);
    const importing=mode==='import-session', editing=mode==='edit' || importing;
    const spawning=mode==='spawn-subagent', resource=mode==='create-from-resource';
    const notify=resource && source.resourceType==='feishu-bot';
    const handoff=mode==='direct-handoff';
    const parent=spawning || handoff || mode==='create-child' ? source : null;
    const bound=Boolean(editing && source.orcaSessionId);
    const locked=bound && isDirectTask(source);
    const task=editing ? source : null;
    if (isLegacyCodex(source)) return showToast('旧节点仅可查看历史或移除');
    const origin=task?.sessionHost || task?.host;
    const key=editing && !importing ? draftKey(task.id,'chat') : '';
    const savedDraft=key ? readDraft(key) ?? (task.orcaSessionId?'':task.prompt || '') : '';
    const draft=browserText(savedDraft);
    let reuseBrowser=hasBrowserRule(savedDraft);
    const title=handoff?'接力 · '+parent.title:editing?task.title:notify?'新任务':resource?'分析 · '+resourceCaption(source).title:spawning?'执行 · '+parent.title:parent?'新子任务':'新任务';
    const heading=handoff?'新建直连接力任务':editing?'编辑任务':notify?'新建任务并绑定通知':resource?'基于资料新建任务':spawning?'派生子代理执行':parent?'新建下游子任务':'新建 AI 任务';
    const inherited=cleanNodeOutputs(parent?.outputs).length;
    const prompt=spawning?'请按上级任务的要求执行，完成后汇报结果与验证情况。':draft;
    const {hosts}=ui.snap.catalog;
    const models=(ui.snap.catalog.models || []).filter(m=>!isLegacyCodex(m) && !isLegacyCodex({agent:m.value}));
    const preferredHost=(task && relayTargetHost(task)) || parent?.host || page.projectHost;
    const initialHost=hosts.find(h=>h.id===preferredHost && (editing || parent || h.online)) || hosts.find(h=>h.online) || hosts[0];
    const modelKey=source?.model && !spawning?source.agent+'::'+source.model:'';
    function defaultEngine(host,preferred) {
      const detected=preferredDirectAgent(host,preferred);
      if (detected) return detected;
      if (handoff || host?.orcaAvailable===false || (host?.directEngines && !models.length))
        return preferred==='antigravity'?'antigravity':'codex';
      return 'orca';
    }
    let engine=editing?(isDirectTask(source)?source.agent:'orca'):defaultEngine(initialHost,source?.agent);
    let effort=spawning?'':source?.effort || '';
    const destination=first ? page.title+' · '+(page.workDir || '未指定项目目录，将使用默认目录') : '';
    openModal(`${formHead(heading,spawning?'bolt':'spark',destination)}
      <div class="mf-body">
        ${parent || resource?`<div class="mf-origin">${ICONS[notify?'botBadge':resource?source.resourceType:'branch']}<span>${notify?'下游通知':resource && ['hzpj','web'].includes(source.resourceType)?'上游只读输入':resource?'上游输入':'上级任务'} · ${esc(source.title)}${inherited?' · 自动继承 '+inherited+' 项上级产出':''}</span>
          ${parent && !spawning && !handoff?'<button class="mini-tool" id="switch-resource">改连下游资料</button>':''}</div>`:''}
        <section class="mf-section">
          <label for="task-name">任务名称</label>
          <input data-autofocus id="task-name" maxlength="100" value="${esc(title.slice(0,100))}">
          ${handoff?'<small>另建下游节点，继承已有产出。原会话和草稿保留，不会重发历史消息。</small>':''}
          ${task?.orcaSessionId && !locked?renameOption(origin,'会话'):''}
          ${first?'<details class="first-duty"><summary>节点职责（可选）</summary>':''}
          <label for="task-duty">节点职责 <small>显示在连线上，供上级派活</small></label>
          <input id="task-duty" maxlength="32" value="${esc(task?.duty || '')}" placeholder="输入职责或选择下方选项">
          <div class="duty-options" role="group" aria-label="快捷填写职责">
            ${['代码','绘图','UI设计','调研检索','测试审校'].map(d=>`<button type="button" data-duty="${d}">${d}</button>`).join('')}
          </div>
          ${first?'</details>':''}
          ${task?.planId?'':`<label for="task-text">${task?.orcaSessionId?'下一条指令草稿':'启动指令'}${first?'<button type="button" id="task-example" class="mini-tool">填入示例指令</button>':''}${task?.orcaSessionId && task.prompt?' <button id="reuse-prompt" class="mini-tool">填入上次指令</button>':''}</label>
          <textarea rows="3" id="task-text" placeholder="${editing?'保存后不会自动发送':'可留空，稍后在对话中启动'}">${esc(prompt)}</textarea>`}
          <details class="mf-disclosure" ${task?.note?'open':''}><summary>任务备注 <small>仅在画布显示，不发送给 AI</small></summary>
            <textarea rows="2" id="task-note" aria-label="任务备注" maxlength="500">${esc(task?.note || '')}</textarea></details>
        </section>
        <section class="mf-section">
          <div id="orca-options"><strong>运行设置</strong>
          <div class="mf-compute"><label>运行设备<select id="task-host" ${locked?'disabled':''}>${hosts.map(h=>`<option value="${esc(h.id)}">${esc(stripLeadingEmoji(h.label))} (${h.online?'在线':'离线'})</option>`).join('') || '<option value="auto">自动选择 (离线)</option>'}</select></label>
          <label>AI 模型<select id="task-model"></select></label></div>
          <div id="task-engines" role="radiogroup" aria-label="运行方式" hidden></div>
          <small id="task-login" role="status" hidden></small>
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
    const engines=byId('task-engines');
    const login=()=>engine==='orca' && root?clientUI.login(device.value,model.value):'';
    const example=byId('task-example');
    if (example) example.onclick=()=>{
      if (text.value.trim()) return;
      text.value=engine==='orca'?firstTaskPrompt:'只读查看当前目录的 README，写三条上手建议。没有 README 时，只列出一级文件夹。不要修改文件。';
      text.oninput();
      text.focus();
      text.setSelectionRange(0,0);
      text.scrollTop=0;
    };
    function updateActions() {
      const online=host().online;
      const auth=login();
      if (example) example.hidden=Boolean(text.value.trim());
      const direct=engine!=='orca';
      const unavailable=direct && directIssue({runtime:'direct',agent:engine},host());
      const note=byId('task-login');
      note.hidden=!direct && !root;
      if (direct) {
        note.textContent=unavailable || 'CLI 登录状态未验证，请先在运行设备登录。';
      } else if (root) {
        note.textContent=!online?'设备离线，请选择在线设备。':!model.value?'暂无可用模型，请在 Orca 中检查模型配置。':
          auth==='signed-in'?host().label+' · '+model.selectedOptions[0].text:auth==='signed-out'?'未登录。请切换模型，或在 Orca 登录后刷新。':
          '登录状态未知，请先在 Orca 确认该模型能正常对话。';
      }
      save.disabled=(!model.value || (direct && !host().directEngines)) && !editing;
      if (run) {
        run.disabled=run.hidden || Boolean(unavailable) || auth==='signed-out' || !text.value.trim() || !online || !model.value;
        run.title=unavailable || (auth==='signed-out'?'请先登录模型':!online?'目标设备离线':!text.value.trim()?'填写启动指令后可立即运行':'Ctrl / ⌘ + Enter');
        save.classList.toggle('primary',run.disabled);
      }
      const relayNote=byId('task-relay');
      const [agent,modelId]=model.value.split('::');
      const relay=task?.orcaSessionId && sessionRelay({...task,agent,model:modelId,
        host:device.value,sessionHost:origin,effort});
      relayNote.hidden=!relay;
      if (relay) relayNote.textContent=relay==='conversation' ? conversationRelayNote(task) : '将在下次发送消息时切换设备。';
    }
    function paintEfforts() {
      const meta=engine==='orca' && models.find(m=>m.value===model.value);
      const {levels:values,selected}=taskEffortOptions(meta,effort);
      effort=selected;
      levels.hidden=!values.length;
      levels.innerHTML=values.length?`<span>思考强度</span><div>${values.map(v=>`<label><input type="radio" name="effort" value="${v}" ${effort===v?'checked':''}><span>${effortLabels[v]}${v===meta.defaultEffort?' · 默认':''}</span></label>`).join('')}</div>`:'';
      updateActions();
    }
    function paintModels(preferred,preferLogin=false) {
      const deviceHost=host();
      const {available,selected}=taskModelOptions(deviceHost,models,preferred);
      const direct=engine!=='orca';
      engines.hidden=bound || (!deviceHost.directEngines && !handoff && !direct);
      const choices=handoff?['codex','antigravity']:['codex','antigravity','orca'];
      engines.innerHTML=engines.hidden?'':choices.map(key=>{
        const orca=key==='orca';
        const state=orca?(deviceHost.orcaAvailable===false?'不可用':available.length?'选择模型':'暂无模型'):
          !deviceHost.online?'设备离线':!deviceHost.directEngines?'未提供信息':deviceHost.directEngines[key]===true?'已检测':'未检测到';
        return `<label><input type="radio" name="task-engine" value="${key}" ${orca && deviceHost.orcaAvailable===false?'disabled':''} ${engine===key?'checked':''}>
          <span>${orca?'Orca':directAgentName(key)+' 直连'}</span><small>${state}</small></label>`;
      }).join('');
      model.replaceChildren();
      model.disabled=direct;
      if (direct) {
        model.add(new Option(directAgentName(engine)+' · CLI 默认',engine+'::default'));
        return paintEfforts();
      }
      for (const [agent,label] of [['antigravity','Antigravity · Gemini & Claude'],['codex','Codex · OpenAI']]) {
        const group=document.createElement('optgroup');
        group.label=label;
        for (const m of available.filter(m=>m.agent===agent)) {
          const title=stripLeadingEmoji(m.label).replace(/^(Codex|Antigravity)\s*·\s*/i,'');
          const auth=root && clientUI.login(device.value,m.value);
          group.append(new Option(auth && auth!=='unknown'?title+' · '+clientLogin(auth):title,m.value));
        }
        if (group.children.length) model.append(group);
      }
      if (selected) model.value=selected.value;
      if (preferLogin && login()!=='signed-in') {
        const signed=available.find(m=>clientUI.login(device.value,m.value)==='signed-in');
        if (signed) model.value=signed.value;
      }
      paintEfforts();
    }
    let configDirty=false;
    engines.onchange=e=>{
      configDirty=true;
      engine=e.target.value;
      paintModels(modelKey,first);
      engines.querySelector('input:checked')?.focus();
    };
    paintModels(modelKey,first);
    if (root && models.length && clientLocal(ui.snap)) clientUI.read().then(()=>{
      if (model.isConnected && modal.open) paintModels(model.value,first && !configDirty && !text.value.trim());
    },()=>{});
    device.onchange=()=>{
      configDirty=true;
      if (!editing) engine=defaultEngine(host(),engine);
      paintModels(model.value);
    };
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
    if (byId('reuse-prompt')) byId('reuse-prompt').onclick=()=>{ text.value=browserText(task.prompt); reuseBrowser=hasBrowserRule(task.prompt); text.focus(); };
    name.select();
    form.onkeydown=e=>{
      if (!e.isComposing && e.key==='Enter' && (e.target===name || e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        if (first) {
          if (e.metaKey || e.ctrlKey) run.click();
          else text.focus();
          return;
        }
        ((e.metaKey || e.ctrlKey) && run && !run.hidden && !run.disabled ? run : save).click();
      }
    };
    function submit(immediate) {
      if (save.disabled || activePage()?.id!==page.id) return;
      if (!name.value.trim()) { name.focus(); return showToast('请填写任务名称'); }
      const [agent,modelId]=model.value.split('::');
      const fields={title:name.value.trim(),duty:duty.value.trim().slice(0,32),note:byId('task-note').value.trim()};
      const config={host:device.value,agent,model:modelId,effort};
      if (engine!=='orca') {
        config.runtime='direct';
        if (!editing && !host().directEngines) return showToast('此设备未提供直连能力信息');
        if (immediate && directIssue(config,host())) return updateActions();
      } else if (host().directEngines || isDirectTask(task)) config.runtime='orca';
      const prompt=text?.value || '';
      if (!editing && immediate) {
        const issue=browserDraftIssue(page,config,prompt);
        if (issue) return showToast(issue);
      }
      save.disabled=true;
      if (!editing) {
        closeModal();
        return createTask(page,parent,resource?source:null,{...fields,...config,prompt,offset},immediate,handoff);
      }
      return runUiTask(async()=>{
        try {
          const modeChanged=config.agent!==task.agent || isDirectTask(config)!==isDirectTask(task);
          const settingsChanged=model.value!==modelKey || device.value!==initialHost?.id ||
            effort!==(task.effort || models.find(m=>m.value===modelKey)?.defaultEffort || '');
          const changed=!locked && configDirty && model.value && (modeChanged || settingsChanged);
          if (!task.orcaSessionId && prompt!==draft) fields.prompt=prompt;
          const rename=sync?.checked && fields.title!==task.title;
          let id=task.id;
          if (importing || rename) {
            const input=importing?{op:'importSession',...(locked?{runtime:'direct'}:{}),orcaSessionId:task.orcaSessionId,host:task.host,agent:task.agent,model:task.model,workDir:task.workDir,editLabel:true}:{op:'updateNode',nodeId:id,...(changed?config:{})};
            const result=await callHub('mindflow.mutate',{...input,pageId:page.id,...fields,
              ...(rename?{syncOrca:true,expectedSessionId:task.orcaSessionId,expectedHost:origin}:{})});
            if (importing) id=result.pages.find(p=>p.id===page.id).nodes.find(n=>n.orcaSessionId===task.orcaSessionId).id;
            ui.snap=result;
            renderAll(true);
          }
          if (save.isConnected) closeModal();
          if (changed && importing || !rename && !importing) updateTaskOptimistically(ui.snap.pages.find(p=>p.id===page.id),id,{...fields,...(changed?config:{})});
          if (prompt!==draft || reuseBrowser) {
            const draftId=key || draftKey(id,'chat');
            const value=restoreBrowserText(draftId,prompt,reuseBrowser);
            storeDraft(draftId,value);
            if (composer.dataset.key===draftId) {composer.value=value;composer.oninput();}
          }
        } finally {save.disabled=false;}
      });
    }
    save.onclick=()=>submit(false);
    if (run) run.onclick=async()=>{
      if (run.disabled || login()==='signed-out') return;
      if (first && login()==='unknown') {
        const selection=[engine,device.value,model.value].join(':');
        if (!await askAction('确认使用这个模型？',model.selectedOptions[0].text+' 的登录状态未知。请先在 Orca 确认可以对话。继续会创建任务并发送启动指令。','创建并运行')) return;
        if (!run.isConnected || !modal.open || run.disabled || [engine,device.value,model.value].join(':')!==selection || login()==='signed-out') return;
      }
      submit(true);
    };
  }

  async function createTask(page,parent,resource,fields,immediate,handoff=false) {
    if (isLegacyCodex(fields) || isLegacyCodex(parent)) return;
    const pageId=page.id, parentId=parent?.id || null;
    const nodeId='node_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
    const direction=resource?.resourceType==='feishu-bot'?'downstream':'upstream';
    const previous=page.selectedNodeId;
    const node={id:nodeId,parentId,...fields,liveState:'idle',createdAt:Date.now(),outputs:[],orcaSessionId:'',
      ...(immediate?{planStepState:'sending'}:{}),...(resource?{[direction+'Ids']:[resource.id]}:{}),
      inputs:cleanNodeOutputs(parent?.outputs).map((o,i)=>({
        id:nodeId+'_'+i,kind:'output',title:o.title,filePath:o.filePath || '',content:o.summary || ''
      }))};
    page.nodes.push(node);
    page.selectedNodeId=ui.snap.selectedNodeId=nodeId;
    const finishDispatch=immediate && beginDispatch(nodeId);
    if (immediate) {
      storeDraft(draftKey(nodeId,'chat'),'');
    }
    const dependency=pendingNodeEdits.get(parentId)?.tail || pendingNodeCreates.get(parentId)?.promise;
    let persisted=false,launched=false;
    const pending={node,pageId,beforeLaunch:true};
    async function create() {
      if (parent && immediate && !handoff && !pending.cancelLaunch) {
        pending.beforeLaunch=false;
        const result=await callHub('mindflow.spawnSubagent',{pageId,childNodeId:nodeId,parentNodeId:parentId,
          parentSessionId:parent.orcaSessionId || '',workDir:parent.workDir || page.workDir || '',
          ...fields,...(fields.runtime==='direct' && {requestId:nodeId}),modelQuery:fields.agent+'::'+fields.model});
        return result.snapshot;
      }
      let result=await callHub('mindflow.mutate',{op:'addNode',pageId,nodeId,parentId,...fields});
      persisted=true;
      const created=result.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
      if (fields.runtime==='direct' && (!isDirectTask(created) || created.agent!==fields.agent)) {
        throw Error('设备未确认直连配置，未发送指令');
      }
      if (resource) result=await callHub('mindflow.mutate',{op:'linkResource',pageId,taskId:nodeId,resourceId:resource.id,direction});
      // This is the creation transaction itself. Waiting on callHub(nodeId) here would deadlock.
      pending.beforeLaunch=false;

      if (immediate && !pending.cancelLaunch) result=await requestHub('mindflow.runNode',{pageId,nodeId,promptOverride:fields.prompt,
        ...(fields.runtime && {runtime:fields.runtime}),...(fields.runtime==='direct' && {requestId:nodeId})});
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
      launched=immediate && !pending.cancelLaunch && !snapshot.dispatchQueued && !saved.sessionBlocked;
      if (snapshot.dispatchQueued) showToast('已保存到待发队列，尚未发送');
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
      if (pending.feedback) {
        if (launched) Object.assign(pending.feedback,{state:'sent',sentAt:Date.now()});
        else removeOptimisticSend(pending.feedback);
      }
      delete node.planStepState;
      pendingNodeCreates.delete(nodeId);
      if (finishDispatch) finishDispatch();
      renderAll(true);
      if (ui.inspectorNodeId===nodeId) void refreshInspectorChat(true);
    }
  }
