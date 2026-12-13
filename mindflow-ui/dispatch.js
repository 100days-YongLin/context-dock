  function dispatchView({plan,n,records,history,choices,choice,context,attach,note}) {
    const draft=plan.state==='draft', running=plan.state==='running';
    const button=planBtn, primary=(key,label)=>button(key,label,'cta');
    const heading=history?'派活记录':draft?'派活':plan.title;
    const header=`<header><strong>${esc(heading)}</strong>
      ${history?button('back','返回'):records.length?button('history','记录'):''}
      ${!history&&!draft?button('new','＋ 派活'):''}${button('close','关闭')}</header>`;
    const frame=body=>header+body+'<div class="plan-foot" role="status"></div>';
    if(history) return frame('<section>'+records.map(x=>button('switch:'+x.id,
      (x.attention?'● ':'')+(ui.snap.pages.find(p=>p.id===x.pageId)?.title || '')+' / '+x.title+' · '+planStates[x.state],'dispatch-record')).join('')+'</section>');
    const graph=button('graph','查看导图');
    if(draft) {
      const destinations=[...new Set(plan.steps.filter(s=>s.kind!=='human').map(s=>findHostMeta(s.host).label+' · '+(s.dir||'未选目录')))];
      const team=plan.steps.map(s=>s.kind==='human'?'人工':s.model.startsWith('antigravity::gemini')?'Gemini':s.model.startsWith('codex::')?'Codex':planModel(s.model));
      const roles=team.map((name,i)=>name+' '+planKinds[plan.steps[i].kind]).join(' → ');
      return frame(`<section>
        <textarea autofocus data-field="p.goal" aria-label="任务要求" maxlength="10000" placeholder="要做什么？写一句要求就可以派发" rows="4">${esc(plan.goal)}</textarea>
        ${context?`<details><summary>当前任务的上次回复</summary><label><input type="checkbox" data-field="attach" ${attach?'checked':''}>随任务发送</label><p>${esc(context)}</p></details>`:''}
        ${choices.length?`<select aria-label="交给谁" data-field="assignee">${planOptions([['team',choice==='team'?roles:'规划 → 实施 → 验收'],...choices.map(([key,label])=>[key,'只交给 '+label])],choice)}</select>`:`<div>${esc(roles)}</div>`}
        <small>${esc(destinations.join('、'))}</small>
      </section><footer>${graph}<small>${plan.mode==='semi'&&plan.steps.some(s=>s.kind==='work')?'实施前等你确认':plan.mode==='manual'?'逐步确认':'直接执行'}</small>
      ${primary('dispatch','派发')}</footer>`);
    }
    const approval=running&&['approval','manual'].includes(n.state);
    const upstream=approval?n.deps.map(d=>plan.steps.find(s=>s.id===d.id)?.result).filter(Boolean):[];
    const result=[...upstream,n.feedback,n.result].filter(Boolean).join('\n\n');
    const next=approval?primary('approve',n.kind==='work'?'确认实施':'确认继续'):
      running&&n.state==='failed'?primary('retry','重试'):plan.state==='paused'?primary('resume','继续'):'';
    return frame(`<section>
      <small>${planStates[plan.state]} · ${plan.steps.filter(s=>['done','skipped'].includes(s.state)).length} / ${plan.steps.length}</small>
      <strong>${esc(n.title)} · ${esc(n.kind==='human'?'人工':planModel(n.model))} · ${planStates[n.state]||''}</strong>
      ${result?'<div class="msg-body">'+formatMessageBodyHtml(result)+'</div>':''}
      ${n.error?'<div class="ps-failed">'+esc(n.error)+'</div>':''}
      ${approval?'<textarea rows="2" aria-label="补充要求" data-field="note" placeholder="补充要求（可选）">'+esc(note)+'</textarea>':''}
    </section><footer>${graph}${n.sid?button('chat','查看对话'):''}${running?button('pause','暂停'):''}${next}</footer>`);
  }
