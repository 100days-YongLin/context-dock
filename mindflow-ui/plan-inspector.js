  function planPanelHtml(p) {
    const button=(op,label,id='',primary=false)=>`<button type="button" class="${primary?'icon-pill-btn primary':'mini-tool'}" data-panel="${op}" data-step="${esc(id)}">${label}</button>`;
    const count=p.steps.filter(s=>['done','skipped'].includes(s.state)).length;
    const control=p.state==='draft'?button('start',ICONS.play+'立即派发','',true)+button('edit','编辑步骤'):
      p.state==='running'?button('pause','暂停'):p.state==='paused'?button('resume','继续'):'';
    const focus=p.steps.find(s=>s.state==='failed') || p.steps.find(s=>['approval','manual'].includes(s.state))
      || p.steps.find(s=>['running','sending'].includes(s.state)) || p.steps.findLast(s=>s.result);
    const cards=p.steps.map((s,i)=>{
      let action='';
      if (p.state==='running' && s===focus) {
        if (['approval','manual'].includes(s.state)) {
          action=`<textarea rows="2" maxlength="3000" data-note="${esc(s.id)}" aria-label="补充要求" placeholder="补充要求（可选，驳回时请说明原因）"></textarea>`+
            button('approve','确认继续',s.id,true)+(s.state==='approval'?button('reject','驳回',s.id):'');
        } else if(s.state==='failed') action=button('retry','重试',s.id,true)+button('edit','编辑 / 高级处理');
      }
      const result=s.result?'<div class="msg-body">'+formatMessageBodyHtml(s.result)+'</div>':'';
      return `<section class="step-card" data-chat-row="step-${esc(s.id)}">
        <div class="step-title"><strong>${i+1}. ${esc(s.title)}</strong><span>${planStates[s.state] || '待启动'}</span></div>
        <small>${s.kind==='human'?'人工':esc(planModel(s.model,s.runtime))}</small>
        <p>${esc(s.prompt.slice(0,300))}${s.prompt.length>300?'…':''}</p>
        ${s.error?'<p class="danger">'+esc(s.error)+'</p>':''}
        ${result && focus!==s?'<details><summary>查看结果</summary>'+result+'</details>':result}
        <div class="detail-actions">${action}${s.sid?button('chat','查看对话',s.sid):''}</div>
      </section>`;
    });
    return `<div class="step-stack"><strong>共同目标</strong><p>${esc(p.goal)}</p>
      <div class="detail-actions">已完成 ${count} / ${p.steps.length} 步 ${control}</div>${cards.join('')}</div>`;
  }

  async function refreshPlanPanel(box,node,switching,force) {
    if (switching) {
      box.panelPlan=null;
      box.stepSid='';
      box.textContent='正在读取派活…';
    }
    if (!force && box.reading===ui.chatReqSeq) return;
    const prev=box.panelPlan, sid=box.stepSid;
    if (!force && !sid && prev && !['running','paused'].includes(prev.state) && prev.rev===findNodePlan(node)?.rev && box.lastHtml) return;
    const seq=++ui.chatReqSeq;
    box.reading=seq;
    try {
      const data=await planRequest({op:sid?'chat':'get',id:node.planId,sid});
      if (seq!==ui.chatReqSeq) return;
      if (sid) {
        const back='<button class="mini-tool" data-panel="back">← 返回派活步骤</button>';
        paintChat(box,back+renderChatStreamHtml(data.entries,isDirectTask({orcaSessionId:sid})?'直连':'Orca',data.state,data.offlineHostLabel),data.entries || []);
        return;
      }
      if (prev?.rev===data.rev && box.lastHtml && !force) return;
      box.panelPlan=data;
      const note=box.querySelector('[data-note]');
      const focused=note && document.activeElement===note;
      paintChat(box,planPanelHtml(data),[],switching?'start':undefined);
      const next=box.querySelector('[data-note]');
      if (note && next && next!==note && note.dataset.note===next.dataset.note) {
        next.value=note.value;
        if (focused) { next.focus({preventScroll:true});next.setSelectionRange(note.selectionStart,note.selectionEnd); }
      }
      if (findNodePlan(node)?.rev!==data.rev) void reloadSnapshot();
    } catch(e) {
      if (seq!==ui.chatReqSeq) return;
      if (box.lastHtml) return showToast(e.message);
      box.lastHtml=null;
      box.innerHTML=(sid?'<button class="mini-tool" data-panel="back">← 返回派活步骤</button>':'')+'<p>'+esc(e.message)+'</p>';
    } finally { if(box.reading===seq)box.reading=null; }
  }

  byId('ins-messages').addEventListener('click',ev=>{
    const button=ev.target.closest('[data-panel]');
    if (!button) return;
    const box=ev.currentTarget, p=box.panelPlan;
    const {panel:op,step}=button.dataset;
    if (op==='edit') return void openPlans(p.nodeId);
    if (op==='chat'||op==='back') {
      box.stepSid=op==='chat'?step:'';
      box.lastHtml=null;
      box.textContent='正在读取…';
      chatViewport(box).before(box.stepSid?'end':'start');
      return void refreshInspectorChat(true);
    }
    const note=box.querySelector('[data-note]')?.value || '';
    if (op==='reject'&&!note.trim()) return showToast('请填写修改意见');
    button.disabled=true;
    void runUiTask(async()=>{
      try {
        if (op==='retry' && !await askAction('重试这一步？','请先核对原对话，避免重复执行。','重试')) return;
        await planRequest({op,id:p.id,rev:p.rev,stepId:step,note});
        await reloadSnapshot(true);
      } finally {
        button.disabled=false;
        if (box.panelPlan?.id===p.id) void refreshInspectorChat(true);
      }
    });
  });
