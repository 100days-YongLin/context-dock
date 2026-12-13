  function dispatchChain(steps,models) {
    const editing=!!models;
    return '<div class="dispatch-chain">'+steps.map((s,i)=>{
      const label=steps.length===1?'任务':planKinds[s.kind];
      const available=editing?models(s.host):[];
      if(editing&&!available.some(([key])=>key===s.model))available.unshift([s.model,'暂不可用 · '+planModel(s.model)]);
      const fields=editing?`<select data-step="${esc(s.id)}" data-field="model" aria-label="${label}模型">
        ${planOptions(available,s.model)}</select>
        <textarea rows="3" maxlength="6000" data-step="${esc(s.id)}" data-field="prompt" aria-label="${label}要求" placeholder="这一步要做什么？">${esc(s.prompt)}</textarea>`:
        `<span>${esc(planModel(s.model))}</span><small>${planStates[s.state]||''}</small>`;
      return `<div class="dispatch-node" data-state="${s.state||'draft'}"><strong><b>${i+1}</b>${label}</strong>${fields}</div>`;
    }).join('')+'</div>';
  }
  function dispatchView({plan,n,records,history,quick,models,context,attach,note}) {
    const draft=plan.state==='draft', running=plan.state==='running';
    const button=planBtn, primary=(key,label)=>button(key,label,'cta');
    const heading=history?'派活记录':draft?'派活':plan.title;
    const header=`<header><strong>${esc(heading)}</strong>
      ${history?button('back','返回'):records.length?button('history','记录'):''}
      ${!history&&!draft?button('new','＋ 派活'):''}${button('close','关闭')}</header>`;
    const frame=body=>header+body+'<div class="plan-foot" role="status"></div>';
    if(history) return frame('<section>'+records.map(x=>button('switch:'+x.id,
      (x.attention?'● ':'')+(ui.snap.pages.find(p=>p.id===x.pageId)?.title || '')+' / '+x.title+' · '+planStates[x.state],'dispatch-record')).join('')+'</section>');
    const graph=button('graph',draft?'高级编辑':'查看导图');
    const chain=plan.steps.length===3 && plan.steps.every((s,i)=>s.kind===['plan','work','review'][i] &&
      (i===0?!s.deps.length:s.deps.length===1 && s.deps[0].id===plan.steps[i-1].id));
    if(draft) {
      const destinations=[...new Set(plan.steps.filter(s=>s.kind!=='human').map(s=>findHostMeta(s.host).label+' · '+(s.dir||'未选目录')))];
      const team=plan.steps.map(s=>s.kind==='human'?'人工':s.model.startsWith('antigravity::gemini')?'Gemini':s.model.startsWith('codex::')?'Codex':planModel(s.model));
      const roles=team.map((name,i)=>name+' '+planKinds[plan.steps[i].kind]).join(' → ');
      return frame(`<section>
        <textarea autofocus data-field="p.goal" aria-label="任务要求" maxlength="10000" placeholder="这次要完成什么？" rows="2">${esc(plan.goal)}</textarea>
        ${context?`<details><summary>当前任务的上次回复</summary><label><input type="checkbox" data-field="attach" ${attach?'checked':''}>随任务发送</label><p>${esc(context)}</p></details>`:''}
        ${quick||chain?dispatchChain(plan.steps,models):'<div>'+esc(roles)+'</div>'}
        <small>${esc(destinations.join('、'))}</small>
      </section><footer>${quick?button('toggle-team',chain?'只派给一个 AI':'恢复三步分工'):''}${graph}<small>${plan.mode==='semi'&&plan.steps.some(s=>s.kind==='work')?'实施前等你确认':plan.mode==='manual'?'逐步确认':chain?'自动接力 · 验收会收到计划和实施结果':''}</small>
      ${primary('dispatch','派发')}</footer>`);
    }
    const approval=running&&['approval','manual'].includes(n.state);
    const upstream=approval?n.deps.map(d=>plan.steps.find(s=>s.id===d.id)?.result).filter(Boolean):[];
    const result=[...upstream,n.feedback,n.result].filter(Boolean).join('\n\n');
    const next=approval?primary('approve',n.kind==='work'?'确认实施':'确认继续'):
      running&&n.state==='failed'?primary('retry','重试'):plan.state==='paused'?primary('resume','继续'):'';
    return frame(`<section>
      <small>${planStates[plan.state]} · ${plan.steps.filter(s=>['done','skipped'].includes(s.state)).length} / ${plan.steps.length}</small>
      ${chain?dispatchChain(plan.steps)+plan.steps.filter(s=>s!==n && s.result && !upstream.includes(s.result)).map(s=>
        '<details><summary>'+planKinds[s.kind]+'结果</summary><div class="msg-body">'+formatMessageBodyHtml(s.result)+'</div></details>').join(''):''}
      <strong>${esc(n.title)} · ${esc(n.kind==='human'?'人工':planModel(n.model))} · ${planStates[n.state]||''}</strong>
      ${result?'<div class="msg-body">'+formatMessageBodyHtml(result)+'</div>':''}
      ${n.error?'<div class="ps-failed">'+esc(n.error)+'</div>':''}
      ${approval?'<textarea rows="2" aria-label="补充要求" data-field="note" placeholder="补充要求（可选）">'+esc(note)+'</textarea>':''}
    </section><footer>${graph}${n.sid?button('chat','查看对话'):''}${running?button('pause','暂停'):''}${next}</footer>`);
  }
