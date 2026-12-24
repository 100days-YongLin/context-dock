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
    // Match the compatibility catalog's Codex identifiers without inventing levels from labels.
    const codex=!model?.direct && (model?.agent || model?.value?.split('::')[0])==='codex';
    const levels=[];
    for (const list of [model?.efforts,codex && model.supportedReasoningEfforts]) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        const value=typeof item==='string'?item:item?.value ?? (codex?item?.reasoningEffort:undefined);
        if (typeof value!=='string' || !value || levels.includes(value)) continue;
        if (model.direct || (codex?/^[a-z][a-z0-9_-]{0,31}$/.test(value):Object.hasOwn(effortLabels,value))) levels.push(value);
      }
    }
    const defaults=codex?[model.defaultEffort,model.declaredDefaultEffort,model.defaultReasoningEffort]:[model?.defaultEffort];
    const defaultEffort=defaults.find(v=>levels.includes(v));
    return {levels,defaultEffort,selected:levels.includes(previous)?previous:defaultEffort || (!model?.direct && levels[0]) || ''};
  }

  const firstTaskPrompt='调用 context_dock 的 get_active_context。只读查看项目 README，写三条上手建议。没有 README 时，只列出一级文件夹。用 record_task_output 将结果归档到当前节点，标题为「首次体验」。不要修改项目文件。如果工具不可用，请告诉我缺少哪个工具。';

  function handoffOwner(node) {
    return node?.sessionHost || node?.launchedHost || node?.host;
  }

  function handoffIssue(page,ref,owner) {
    const source=page?.nodes.find(n=>n.id===ref.nodeId);
    if (!source || source.planId || source.kind==='resource' || !ref.orcaSessionId ||
        source.orcaSessionId!==ref.orcaSessionId || !owner || owner==='auto' ||
        handoffOwner(source)!==owner || (ref.host && ref.host!==owner))
      return '无法核对上级会话或来源设备，请刷新后重新接力。';
    if (!findHostMeta(owner).online) return '来源设备离线，请先连接后再接力。';
    return '';
  }

  function handoffNotice(source,host,engine) {
    return '首次发送时，会将「'+source.title+'」的对话历史发给「'+host.label+'」上的 '+directAgentName(engine)+' 直连作为背景。原会话和草稿保留。';
  }

  function openTaskModal(mode,source,offset) {
    const page=activePage();
    if (!page) return;
    const root=mode==='create-root', first=root && !hasGuideTask(page);
    const importing=mode==='import-session', editing=mode==='edit' || importing;
    const spawning=mode==='spawn-subagent', resource=mode==='create-from-resource';
    const notify=resource && source.resourceType==='feishu-bot';
    const handoff=mode==='direct-handoff' || mode==='new-handoff';
    const parent=spawning || handoff || mode==='create-child' ? source : null;
    const ref=handoff?{nodeId:parent.id,orcaSessionId:parent.orcaSessionId}:null;
    const owner=handoffOwner(parent);
    const bound=Boolean(editing && (source.orcaSessionId || source.handoffFrom));
    const locked=bound && isDirectTask(source);
    const task=editing ? source : null;
    if (isLegacyCodex(source)) return showToast('旧节点仅可查看历史或移除');
    const origin=task?.sessionHost || task?.host;
    const key=editing && !importing ? draftKey(task.id,'chat') : '';
    const savedDraft=key ? readDraft(key) ?? (task.orcaSessionId?'':task.prompt || '') : '';
    const draft=browserText(savedDraft);
    let reuseBrowser=hasBrowserRule(savedDraft);
    const title=handoff?'接力 · '+parent.title:editing?task.title:notify?'新任务':resource?'分析 · '+resourceCaption(source).title:spawning?'执行 · '+parent.title:parent?'新子任务':'新任务';
    const heading=handoff?(mode==='new-handoff'?'新建接力任务':'新建直连接力任务'):editing?'编辑任务':notify?'新建任务并绑定通知':resource?'基于资料新建任务':spawning?'派生子代理执行':parent?'新建下游子任务':'新建 AI 任务';
    const inherited=cleanNodeOutputs(parent?.outputs).length;
    const prompt=spawning?'请按上级任务的要求执行，完成后汇报结果与验证情况。':draft;
    const {hosts}=ui.snap.catalog;
    const models=(ui.snap.catalog.models || []).filter(m=>!isLegacyCodex(m) && !isLegacyCodex({agent:m.value}));
    const nativeDefault=ui.snap.nativeOnly && !editing && !handoff && ui.snap.defaultWorker;
    const preferredHost=nativeDefault || (handoff && owner) || (locked && origin) || (task && relayTargetHost(task)) || parent?.sessionHost || parent?.host || page.projectHost;
    const initialHost=locked || nativeDefault?findHostMeta(preferredHost):hosts.find(h=>h.id===preferredHost && (editing || parent || h.online)) || hosts.find(h=>h.online) || hosts[0];
    const modelKey=source && (!spawning || isDirectTask(source))?source.agent+'::'+(source.model || 'default'):'';
    function defaultEngine(host,preferred) {
      return preferredDirectAgent(host,preferred) || (preferred==='antigravity'?'antigravity':'codex');
    }
    let engine=editing?(isDirectTask(source)?source.agent:'orca'):defaultEngine(initialHost,source?.agent);
    const initialKey=(engine!=='orca')===isDirectTask(source)?modelKey:'';
    let effort=initialKey && source?.effort || '';
    const destination=first ? page.title+' · '+(page.workDir || '未指定项目目录，将使用默认目录') : '';
    openModal(`${formHead(heading,spawning?'bolt':'spark',destination)}
      <div class="mf-body">
        ${parent || resource?`<div class="mf-origin">${ICONS[notify?'botBadge':resource?source.resourceType:'branch']}<span>${notify?'下游通知':resource && ['hzpj','web'].includes(source.resourceType)?'上游只读输入':resource?'上游输入':'上级任务'} · ${esc(source.title)}${inherited?' · 自动继承 '+inherited+' 项上级产出':''}</span>
          ${parent && !spawning && !handoff?'<button class="mini-tool" id="switch-resource">改连下游资料</button>':''}</div>`:''}
        <section class="mf-section">
          <label for="task-name">任务名称</label>
          <input data-autofocus id="task-name" maxlength="100" value="${esc(title.slice(0,100))}">
          ${parent && !spawning && !handoff?'<small>子任务不继承上级对话历史。</small>':''}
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
          <div id="orca-options"><div class="model-heading"><strong>运行设置</strong>
          <button class="mini-tool" type="button" id="task-login-direct" aria-describedby="task-login" hidden></button>
          <button class="mini-tool" type="button" id="refresh-models" hidden>刷新直连模型</button></div>
          ${locked?'<small>会话已绑定设备和引擎。模型与强度从下一条消息生效，换设备或引擎请新建接力任务。</small>':''}
          <label class="group-fields">运行设备<select id="task-host" ${locked?'disabled':''}>${hosts.map(h=>`<option value="${esc(h.id)}">${esc(stripLeadingEmoji(h.label))} (${h.online?'在线':'离线'})</option>`).join('') || '<option value="auto">自动选择 (离线)</option>'}</select></label>
          ${handoff?`<div id="handoff-path" hidden><label class="group-fields">目标设备目录（不会同步本机文件）<input id="handoff-dir" list="handoff-projects" placeholder="输入目标设备上的绝对路径"></label>
          <datalist id="handoff-projects"></datalist></div>`:''}
          ${handoff?'<small id="handoff-notice" role="status"></small>':''}
          <div id="task-engines" role="radiogroup" aria-label="运行方式" hidden></div>
          <label class="group-fields">AI 模型<select id="task-model"></select></label>
          <small id="task-login" role="status" hidden></small>
          <div id="task-effort" role="radiogroup" aria-label="思考强度"></div>
          <small id="task-relay" hidden>将在下次发送消息时以新配置接力。</small></div>
        </section>
      </div>
      <footer class="mf-foot">${formCancel}
        <button class="icon-pill-btn ${editing?'primary':''}" id="save-task">${editing?'保存':handoff?'仅创建接力':spawning?'仅创建待命':'仅创建'}</button>
        ${editing?'':`<button class="icon-pill-btn primary" id="run-task">${handoff?'接力并运行':spawning?'立即派生执行':'创建并运行'} <kbd>⌘↵</kbd></button>`}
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
    if ((locked || nativeDefault) && !hosts.includes(initialHost)) device.add(new Option(initialHost.label+' (离线)',initialHost.id));
    if (initialHost) device.value=initialHost.id;
    const host=()=>findHostMeta(device.value);
    const refresh=byId('refresh-models');
    const taskLogin=bindTaskLogin(byId('task-login-direct'),refresh,host,()=>engine);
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
    const dir=byId('handoff-dir'), notice=byId('handoff-notice');
    let creating=false;
    function checkHandoff() {
      const cross=owner!==device.value;
      byId('handoff-path').hidden=!cross;
      if (cross && dir.dataset.host!==device.value) {
        dir.dataset.host=device.value;
        const projects=(ui.snap.catalog.projects || []).filter(p=>p.hostId===device.value && p.workDir);
        byId('handoff-projects').replaceChildren(...projects.map(p=>new Option(p.title,p.workDir)));
      }
      const issue=handoffIssue(activePage(),ref,owner) ||
        (!host().online?'请选择在线的目标设备。':/^\s*\//.test(text.value)?'接力首条消息不能以 / 开头，请输入普通任务说明。':
          cross && !/^(?:\/|[A-Za-z]:[\\/])/.test(dir.value.trim())?'请填写目标设备的绝对目录。':'');
      notice.textContent=handoffNotice(parent,host(),engine)+issue;
      return issue;
    }
    if (dir) dir.oninput=updateActions;
    function updateActions() {
      const online=host().online;
      const auth=login();
      if (example) example.hidden=Boolean(text.value.trim());
      const direct=engine!=='orca';
      const id=model.value.split('::')[1];
      const unavailable=direct && directIssue({runtime:'direct',agent:engine,model:id,effort},host());
      const mismatch=direct && directMismatch(host(),engine,id,effort);
      const note=byId('task-login');
      const loginHint=taskLogin.sync();
      note.hidden=!direct && !root;
      if (direct) {
        note.textContent=online && !editing && !preferredDirectAgent(host())?directSetupHint(host()):unavailable || (host().directStatus?.[engine]==='ready'?
          directAgentName(engine)+' · '+(id==='default'?'跟随 CLI 默认模型':id):
          directStatusLabel(host(),engine)+' · 请先在运行设备确认 CLI 登录状态。');
        if (loginHint) note.textContent=loginHint;
        else if (!unavailable && engine==='codex') {
          const hint=persistentHint(host(),engine,directMeta(host(),engine,id));
          if (hint) note.textContent+=' · '+hint;
        }
      } else if (root) {
        note.textContent=!online?'设备离线，请选择在线设备。':!model.value?'暂无可用模型，请在 Orca 中检查模型配置。':
          auth==='signed-in'?host().label+' · '+model.selectedOptions[0].text:auth==='signed-out'?'未登录。请切换模型，或在 Orca 登录后刷新。':
          '登录状态未知，请先在 Orca 确认该模型能正常对话。';
      }
      save.disabled=creating || (handoff && !!checkHandoff()) || (!editing || configDirty) && (!model.value || !!mismatch || direct && (!host().directEngines?.[engine] || ['missing','signed-out'].includes(host().directStatus?.[engine])));
      if (run) {
        run.disabled=save.disabled || run.hidden || Boolean(unavailable) || auth==='signed-out' || !text.value.trim() || !online || !model.value;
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
    function paintEfforts(preserve=false) {
      const meta=engine==='orca'?models.find(m=>m.value===model.value):directMeta(host(),engine,model.value.split('::')[1]);
      const {levels:values,selected,defaultEffort}=taskEffortOptions(meta,effort);
      const invalid=meta?.direct && effort && !values.includes(effort);
      if (!invalid && !(preserve && meta?.direct)) effort=selected;
      if (meta?.direct && (values.length || invalid)) values.unshift('');
      levels.hidden=!values.length;
      levels.innerHTML=values.length?`<span>思考强度</span><div>${values.map(v=>`<label><input type="radio" name="effort" value="${esc(v)}" ${effort===v?'checked':''}><span>${v?esc(effortName(v)):'跟随模型'}${v && v===defaultEffort?' · 默认':''}</span></label>`).join('')}</div>`:'';
      updateActions();
    }
    function paintModels(preferred,preferLogin=false,preserve=false) {
      const deviceHost=host();
      const {available,selected}=taskModelOptions(deviceHost,models,preferred);
      const direct=engine!=='orca';
      refresh.hidden=!deviceHost.directEngines;
      engines.hidden=bound || (editing && !deviceHost.directEngines && !direct);
      const choices=handoff?['codex','antigravity']:['codex','antigravity','orca'];
      engines.innerHTML=engines.hidden?'':'<span aria-hidden="true">运行方式</span>'+choices.map(key=>{
        const orca=key==='orca';
        const state=orca?(deviceHost.orcaAvailable===false?'不可用':available.length?'选择模型':'暂无模型'):
          directStatusLabel(deviceHost,key);
        return `<label><input type="radio" name="task-engine" value="${key}" ${orca && (ui.snap.nativeOnly || deviceHost.orcaAvailable===false)?'disabled':''} ${engine===key?'checked':''}>
          <span>${orca?'Orca 兼容':directAgentName(key)+' 直连'}</span><small>${state}</small></label>`;
      }).join('');
      model.replaceChildren();
      model.disabled=false;
      if (direct) {
        const group=document.createElement('optgroup');
        group.label=directAgentName(engine)+' 直连 · '+directStatusLabel(deviceHost,engine);
        for (const m of directChoices(deviceHost,engine)) group.append(new Option(m.label,engine+'::'+m.id));
        model.append(group);
        if (preferred?.startsWith(engine+'::')) {
          if (![...model.options].some(o=>o.value===preferred))
            model.add(new Option('暂不可用 · '+preferred.slice(engine.length+2),preferred));
          model.value=preferred;
        }
        return paintEfforts(preserve);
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
      if (preserve && preferred && selected?.value!==preferred) {
        model.add(new Option('请重新选择 · '+preferred,''));
        model.value='';
      } else if (selected) model.value=selected.value;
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
      effort='';
      paintModels('',first);
      engines.querySelector('input:checked')?.focus();
    };
    paintModels(initialKey,first);
    function refreshSelection() {
      // An engine that appeared after setup may replace an unavailable default, never a user selection.
      if (!configDirty && !editing && model.value===engine+'::default' &&
          (!host().directEngines?.[engine] || ['missing','signed-out'].includes(host().directStatus?.[engine]))) {
        const detected=preferredDirectAgent(host(),engine);
        if (detected && detected!==engine) {
          engine=detected;
          effort='';
          showToast('已检测到 '+directAgentName(engine)+' 直连，请核对选择。');
          return paintModels('');
        }
      }
      paintModels(model.value,false,true);
    }
    watchDirectCatalog(model,()=>[host()],refreshSelection);
    refresh.onclick=async e=>{
      const btn=e.currentTarget, id=device.value;
      btn.disabled=true;btn.textContent='正在刷新…';
      try {
        await refreshModelCatalog(id);
        if (model.isConnected && modal.open && device.value===id) {
          taskLogin.recheck(id);
          refreshSelection();
        }
      } catch {if (model.isConnected && modal.open && device.value===id) showToast('刷新失败，请检查设备连接');}
      finally {btn.disabled=false;if (model.isConnected && modal.open) taskLogin.sync();}
    };
    if (root && models.length && clientLocal(ui.snap)) clientUI.read().then(()=>{
      if (model.isConnected && modal.open) paintModels(model.value,first && !configDirty && !text.value.trim(),configDirty);
    },()=>{});
    device.onchange=()=>{
      if (dir) dir.value='';
      const automatic=!configDirty && !editing && model.value===engine+'::default';
      if (automatic) {
        const next=defaultEngine(host(),engine);
        if (next!==engine) showToast('此设备使用 '+directAgentName(next)+' 直连，请核对选择。');
        engine=next;
      }
      if (!automatic) configDirty=true;
      paintModels(model.value,false,!automatic);
    };
    model.onchange=()=>{
      configDirty=true;
      const next=engine!=='orca' && directMeta(host(),engine,model.value.split('::')[1]);
      if (!next?.efforts?.includes(effort)) effort='';
      paintEfforts();
    };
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
    async function submit(immediate) {
      if (save.disabled || activePage()?.id!==page.id) return;
      if (!name.value.trim()) { name.focus(); return showToast('请填写任务名称'); }
      const [agent,modelId]=model.value.split('::');
      const fields={title:name.value.trim(),duty:duty.value.trim().slice(0,32),note:byId('task-note').value.trim()};
      const config={host:device.value,agent,model:modelId,effort};
      if (engine!=='orca') {
        config.runtime='direct';
        if (!editing && !host().directEngines?.[agent]) return showToast('此设备未提供直连能力信息');
        if ((!editing || configDirty) && (directMismatch(host(),agent,modelId,effort) || immediate && directIssue(config,host()))) return updateActions();
      } else if (ui.snap.nativeOnly) {
        if (!editing || importing || configDirty) return showToast('请使用原生执行机，原会话已保留');
      } else if (!editing || host().directEngines || isDirectTask(task)) config.runtime='orca';
      const prompt=text?.value || '';
      if (!editing && immediate) {
        const issue=browserDraftIssue(page,config,prompt);
        if (issue) return showToast(issue);
      }
      if (handoff) {
        if (engine==='orca' || checkHandoff()) return updateActions();
        const label=immediate?'接力并运行':'仅创建接力';
        if (!await askAction(immediate?'确认发送对话历史？':'确认创建接力任务？',
          (immediate?'':'现在不会发送。')+notice.textContent+' 请确认接收方可以查看这些内容。',label)) return;
        if (!model.isConnected || !modal.open || activePage()?.id!==page.id || creating) return;
        updateActions();
        if (save.disabled || (immediate && run.disabled) || config.host!==device.value || model.value!==agent+'::'+modelId || config.effort!==effort) return;
        config.handoffFrom=ref;
        if (owner!==device.value) config.workDir=dir.value.trim();
        creating=true;
        form.querySelector('.mf-body').inert=true;
        updateActions();
        try {
          await createTask(page,parent,null,{...fields,...config,prompt,offset},immediate,owner);
        } catch (err) {
          if (!model.isConnected || !modal.open) return;
          creating=false;
          form.querySelector('.mf-body').inert=false;
          updateActions();
          notice.textContent=deliveryUnconfirmed(err)?'创建结果未确认，请先检查画布。未发送启动指令。':err.message;
          notice.scrollIntoView({block:'nearest'});
          void reloadSnapshot(true);
        }
        return;
      }
      save.disabled=true;
      if (!editing) {
        closeModal();
        return createTask(page,parent,resource?source:null,{...fields,...config,prompt,offset},immediate);
      }
      return runUiTask(async()=>{
        try {
          const modeChanged=config.agent!==task.agent || isDirectTask(config)!==isDirectTask(task);
          const settingsChanged=model.value!==modelKey || device.value!==initialHost?.id ||
            effort!==(task.effort || (engine==='orca' && models.find(m=>m.value===modelKey)?.defaultEffort) || '');
          const changed=configDirty && model.value && (modeChanged || settingsChanged);
          if (!task.orcaSessionId && prompt!==draft) fields.prompt=prompt;
          const rename=!ui.snap.nativeOnly && sync?.checked && fields.title!==task.title;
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

  async function createTask(page,parent,resource,fields,immediate,owner) {
    if (isLegacyCodex(fields) || isLegacyCodex(parent)) return;
    const pageId=page.id, parentId=parent?.id || null;
    const nodeId='node_'+Date.now().toString(36)+'_'+Math.random().toString(36).slice(2,10);
    const direction=resource?.resourceType==='feishu-bot'?'downstream':'upstream';
    const handoff=fields.handoffFrom;
    const dependency=pendingNodeEdits.get(parentId)?.tail || pendingNodeCreates.get(parentId)?.promise;
    const add=()=>callHub('mindflow.mutate',{op:'addNode',pageId,nodeId,parentId,...fields});
    let receipt;
    if (handoff) {
      // Keep the form and its draft until the service confirms the pinned source.
      const form=byId('task-text');
      await dependency;
      if (!form.isConnected || !modal.open || activePage()?.id!==pageId) return;
      const issue=handoffIssue(activePage(),handoff,owner);
      if (issue) throw Error(issue);
      const guard=draftKey(nodeId,'handoff-check',pageId);
      storeDraft(guard,'pending');
      receipt=await add();
      const savedPage=receipt?.pages?.find(p=>p.id===pageId);
      const saved=savedPage?.nodes.find(n=>n.id===nodeId);
      if (!saved || saved.parentId!==parentId || saved.orcaSessionId || saved.host!==fields.host ||
          !confirmedDirectSelection(saved,fields) || saved.handoffFrom?.nodeId!==parentId ||
          saved.handoffFrom.orcaSessionId!==handoff.orcaSessionId || handoffIssue(savedPage,saved.handoffFrom,owner) ||
          (fields.workDir && saved.workDir!==fields.workDir))
        throw Error('服务未确认接力，未发送指令。请检查画布是否已有待命任务，并更新服务后重新接力。');
      page=activePage();
      if (!form.isConnected || !modal.open || page?.id!==pageId) {void reloadSnapshot(true);return;}
      const changed=handoffIssue(page,handoff,owner);
      if (changed) throw Error(changed);
      storeDraft(guard,'confirmed');
      fields.handoffFrom=saved.handoffFrom;
      closeModal();
    }
    const previous=page.selectedNodeId;
    const node={id:nodeId,parentId,...fields,liveState:'idle',createdAt:Date.now(),outputs:[],orcaSessionId:'',
      ...(immediate?{planStepState:'sending'}:{}),...(resource?{[direction+'Ids']:[resource.id]}:{}),
      inputs:cleanNodeOutputs(parent?.outputs).map((o,i)=>({
        id:nodeId+'_'+i,kind:'output',title:o.title,filePath:o.filePath || '',content:o.summary || ''
      }))};
    if (!page.nodes.some(n=>n.id===nodeId)) page.nodes.push(node);
    page.selectedNodeId=ui.snap.selectedNodeId=nodeId;
    const finishDispatch=immediate && beginDispatch(nodeId);
    if (immediate) {
      storeDraft(draftKey(nodeId,'chat'),'');
    }
    let persisted=!!receipt,launched=false;
    const pending={node,pageId,beforeLaunch:true};
    async function create() {
      if (parent && immediate && !handoff && !pending.cancelLaunch) {
        pending.beforeLaunch=false;
        const result=await callHub('mindflow.spawnSubagent',{pageId,childNodeId:nodeId,parentNodeId:parentId,
          parentSessionId:parent.orcaSessionId || '',workDir:parent.workDir || page.workDir || '',
          ...fields,...(fields.runtime==='direct' && {requestId:nodeId}),modelQuery:fields.agent+'::'+fields.model});
        return result.snapshot;
      }
      let result=receipt || await add();
      persisted=true;
      const created=result.pages.find(p=>p.id===pageId)?.nodes.find(n=>n.id===nodeId);
      if (fields.runtime==='direct' && !confirmedDirectSelection(created,fields)) {
        throw Error('设备未确认直连配置，未发送指令');
      }
      if (resource) result=await callHub('mindflow.mutate',{op:'linkResource',pageId,taskId:nodeId,resourceId:resource.id,direction});
      // This is the creation transaction itself. Waiting on callHub(nodeId) here would deadlock.
      pending.beforeLaunch=false;

      if (immediate && !pending.cancelLaunch) result=await requestHub('mindflow.runNode',{pageId,nodeId,promptOverride:fields.prompt,
        ...(handoff && fields.workDir && {targetWorkDir:fields.workDir}),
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
        if (handoff && saved.orcaSessionId && !saved.handoffFrom) {
          delete live.handoffFrom;
          storeDraft(draftKey(nodeId,'handoff-check',pageId),null);
        }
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
      const uncertain=handoff && deliveryUnconfirmed(err);
      if (uncertain) showToast('接力结果未确认，请先核对新任务的会话，勿重复发送。');
      else showToast((persisted?'任务已创建，后续操作失败 · ':'')+err.message);
      const key=draftKey(nodeId,'chat',pageId);
      if (handoff && persisted && !uncertain && !readDraft(key)) storeDraft(key,fields.prompt);
      if (persisted && !uncertain && composer.dataset.key===key && !composer.value) {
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
