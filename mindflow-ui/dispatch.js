  function planDestinations(steps) {
    return [...new Set(steps.filter(s=>s.kind!=='human').map(s=>findHostMeta(s.host).label+' · '+(s.dir||'未选目录')))];
  }
  function dispatchChain(steps,models,mutable) {
    const editing=!!models;
    const stacked=steps.length>3;
    return '<div class="dispatch-chain'+(stacked?' stacked':'')+'">'+steps.map((s,i)=>{
      const label='第 '+(i+1)+' 步';
      const caption=s.kind==='task'?(editing?'':esc(s.title)):planKinds[s.kind];
      const vertical=stacked||mobileMedia.matches;
      const tool=(op,tip,icon)=>`<button type="button" data-p="${op}:${esc(s.id)}" aria-label="${tip}${label}" title="${tip}">${icon}</button>`;
      const tools=mutable&&steps.length>1?`<span class="sequence-actions">
        ${i?tool('earlier','前移',vertical?'↑':'←'):''}
        ${i<steps.length-1?tool('later','后移',vertical?'↓':'→'):''}
        ${tool('drop','移除','×')}</span>`:'';
      const available=editing?models(s):[];
      const fields=editing?`<select data-step="${esc(s.id)}" data-field="model" aria-label="${label}模型">
        ${planOptions(available,planValue(s))}</select>${planEffort(s)}
        <input data-field="dir" data-step="${esc(s.id)}" aria-label="${label}直连工作目录" placeholder="运行设备上的绝对目录" value="${esc(s.dir || '')}" ${s.runtime==='direct'?'':'hidden'}>
        <textarea rows="3" maxlength="6000" data-step="${esc(s.id)}" data-field="prompt" aria-label="${label}要求" placeholder="这一步要做什么？">${esc(s.prompt)}</textarea>`:
        `<span>${esc(planModel(s.model,s.runtime))}</span><small>${planStates[s.state]||''}</small>`;
      return `<div class="dispatch-node" data-state="${s.state||'draft'}"><strong><b>${i+1}</b>${caption}${tools}</strong>${fields}</div>`;
    }).join('')+'</div>';
  }
  function dispatchView({plan,n,records,history,quick,preset,models,context,contextLabel,attach,note}) {
    const draft=plan.state==='draft', running=plan.state==='running';
    const button=planBtn, primary=(key,label)=>button(key,label,'cta');
    const heading=history?'派活记录':draft?'派活':plan.title;
    const header=`<header><strong>${esc(heading)}</strong>
      ${draft&&!history&&plan.steps.some(s=>findHostMeta(s.host).directEngines)?button('refresh-models','刷新直连模型'):''}
      ${history?button('back','返回'):records.length?button('history','记录'):''}
      ${!history&&!draft?button('new','＋ 派活'):''}${button('close','关闭')}</header>`;
    const frame=body=>header+body+'<div class="plan-foot" role="status"></div>';
    if(history) return frame('<section>'+records.map(x=>button('switch:'+x.id,
      (x.attention?'● ':'')+(ui.snap.pages.find(p=>p.id===x.pageId)?.title || '')+' / '+x.title+' · '+planStates[x.state],'dispatch-record')).join('')+'</section>');
    const graph=button('graph',draft?'高级编辑':'查看导图');
    const chain=linearSequence(plan.steps);
    const mutable=editableSequence(plan);
    if(draft) {
      const team=plan.steps.map(s=>s.kind==='human'?'人工':s.runtime==='direct'?planModel(s.model,s.runtime):s.model.startsWith('antigravity::gemini')?'Gemini':s.model.startsWith('codex::')?'Codex':planModel(s.model,s.runtime));
      const roles=team.map((name,i)=>name+' '+planKinds[plan.steps[i].kind]).join(' → ');
      return frame(`<section>
        ${quick?'<nav class="sequence-presets">'+Object.entries(sequencePresets).map(([id,t])=>button('sequence:'+id,t.label,id===preset?'current':'')).join('')+'</nav>':''}
        <textarea autofocus data-field="p.goal" aria-label="任务要求" maxlength="10000" placeholder="${mutable?'共同目标或背景（可选）':'这次要完成什么？'}" rows="2">${esc(plan.goal)}</textarea>
        ${context?`<details><summary>${contextLabel}</summary><label><input type="checkbox" data-field="attach" ${attach?'checked':''}>随任务发送</label><p>${esc(context)}</p></details>`:''}
        ${chain?dispatchChain(plan.steps,models,mutable):'<div>'+esc(roles)+'</div>'}
        <small data-destinations>${esc(planDestinations(plan.steps).join('、'))}</small>
      </section><footer>${mutable&&plan.steps.length<32?button('append','＋ 添加一步','sequence-add'):''}${button('save','保存草稿')}${graph}<small>${plan.mode==='semi'&&plan.steps.some(s=>s.kind==='work')?'实施前等你确认':plan.mode==='manual'?'逐步确认':chain&&plan.steps.length>1?'按顺序执行，每步都会收到之前的结果':''}</small>
      ${primary('dispatch',chain&&plan.steps.length>1?'派发 '+plan.steps.length+' 步':'派发')}</footer>`);
    }
    const approval=running&&['approval','manual'].includes(n.state);
    const upstream=approval?n.deps.filter(d=>!n.selectedParent || d.id===n.selectedParent).map(d=>plan.steps.find(s=>s.id===d.id)?.result).filter(Boolean):[];
    const result=[...upstream,n.feedback,n.result].filter(Boolean).join('\n\n');
    const next=approval?primary('approve',n.kind==='work'?'确认实施':'确认继续'):
      running&&n.state==='failed'?primary('retry','重试'):plan.state==='paused'?primary('resume','继续'):'';
    return frame(`<section>
      <small>${planStates[plan.state]} · ${plan.steps.filter(s=>['done','skipped'].includes(s.state)).length} / ${plan.steps.length}</small>
      ${chain?dispatchChain(plan.steps)+plan.steps.filter(s=>s!==n && s.result && !upstream.includes(s.result)).map(s=>
        '<details><summary>'+esc(s.title)+' · 结果</summary><div class="msg-body">'+formatMessageBodyHtml(s.result)+'</div></details>').join(''):''}
      <strong>${esc(n.title)} · ${esc(n.kind==='human'?'人工':planModel(n.model,n.runtime))} · ${planStates[n.state]||''}</strong>
      ${result?'<div class="msg-body">'+formatMessageBodyHtml(result)+'</div>':''}
      ${n.error?'<div class="ps-failed">'+esc(n.error)+'</div>':''}
      ${approval?'<textarea rows="2" aria-label="补充要求" data-field="note" placeholder="补充要求（可选）">'+esc(note)+'</textarea>':''}
    </section><footer>${graph}${n.sid?button('chat','查看对话'):''}${running?button('pause','暂停'):''}${next}</footer>`);
  }
