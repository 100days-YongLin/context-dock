  const planKinds={task:'任务',plan:'规划',work:'实施',review:'验收',human:'人工审批',condition:'条件判断',summary:'汇总'};
  const planStates={draft:'草稿',pending:'等待上游',manual:'待启动',approval:'待确认',sending:'派发中',running:'执行中',paused:'已暂停',done:'已完成',failed:'需处理',skipped:'已跳过',cancelled:'已取消'};
  // Preserve the runtime discriminator even when the destination only lists an Orca namesake.
  const directPlanModel=(key,host)=>/^(codex|antigravity)::/.test(key) &&
    (key.endsWith('::default') || !!findHostMeta(host).directModels);
  const planValue=s=>s.runtime!=='direct' && directPlanModel(s.model,s.host)?'orca:'+s.model:s.model;
  const planModel=(key,runtime)=>!key?'请选择模型':runtime==='direct'?directAgentName(key.split('::')[0])+' 直连 · '+(key.split('::')[1]==='default'?'CLI 默认':key.split('::')[1]):
    ui.snap.catalog.models?.find(m=>m.value===key)?.label || key?.split('::').pop() || '选择模型';
  function planEffort(s) {
    if (s.runtime!=='direct') return '';
    const [agent,id]=s.model.split('::');
    const host=findHostMeta(s.host);
    if (!preferredDirectAgent(host)) return '<small class="direct-login-hint">'+esc(directSetupHint(host))+'</small>';
    if (!s.model) return '';
    if (host.directStatus?.[agent]==='signed-out')
      return '<small class="direct-login-hint">'+esc(directLoginHint(host,agent))+'</small>';
    const meta=directMeta(host,agent,id);
    const levels=meta.efforts || [];
    if (!levels.length && !s.effort) return '';
    const options=[['','跟随模型'],...levels.map(v=>[v,effortName(v)+(v===meta.defaultEffort?' · 默认':'')])];
    if (s.effort && !levels.includes(s.effort)) options.push([s.effort,'暂不可用 · '+s.effort]);
    return `<select aria-label="思考强度" data-step="${esc(s.id)}" data-field="effort">${planOptions(options,s.effort || '')}</select>`;
  }
  const planRequest=input=>callHub('mindflow.plan',input);
  const planDialog=document.createElement('dialog');
  planDialog.id='plan-dialog';
  document.body.append(planDialog);
  const planBtn=(key,label,cls='')=>`<button type="button" data-p="${esc(key)}" class="plan-btn ${cls}">${esc(label)}</button>`;
  function planOptions(rows,value) {
    let group='',html='';
    for (const [key,label,section='',runtime=''] of rows) {
      if (section!==group) {
        if (group) html+='</optgroup>';
        if (section) html+='<optgroup label="'+esc(section)+'">';
        group=section;
      }
      html+=`<option value="${esc(key)}" ${runtime==='direct'?'data-direct ':''}${key===value?'selected':''}>${esc(label)}</option>`;
    }
    return html+(group?'</optgroup>':'');
  }
  const planId=()=> 's'+Math.random().toString(36).slice(2,11);
  const planDefaults={task:'',plan:'分析需求，列出实施步骤和可验证的验收标准。',work:'按上游计划完成实现，说明修改、测试和交付路径。',review:'独立检查实际文件和测试结果，逐项对照需求验收。',human:'确认上游成果是否符合预期。',condition:'判断上游结果是否满足条件。',summary:'汇总交付物、验证证据和未解决问题。'};
  const waitOptions=[['manual','手动 · 全部结束后确认'],['all','等待全部'],['any','等待任一 · 只采用首个匹配结果']];
  function toggleDependency(n,id,checked) {
    n.deps=n.deps.filter(d=>d.id!==id);
    if (!checked) return;
    n.deps.push({id,on:'always'});
    if (n.deps.length===2 && !n.waitFor) n.waitFor='manual';
  }

  function planTarget(host,agent) {
    const direct=preferredDirectAgent(findHostMeta(host),agent);
    return {runtime:'direct',model:direct?direct+'::default':''};
  }
  function resetPlanTarget(step) {
    const target=planTarget(step.host,step.model?.split('::')[0]);
    delete step.runtime;delete step.effort;
    Object.assign(step,target);
  }
  function planStep(kind,prev,host,dir,agent) {
    const target=kind==='human'?{model:''}:planTarget(host,agent || (kind==='work'?'codex':'antigravity'));
    return {kind,id:planId(),title:planKinds[kind],prompt:planDefaults[kind],criteria:'',output:'',host,dir,...target,
      deps:prev?[{id:prev.id,on:'always'}]:[],repair:'',confirm:false};
  }

  async function openPlans(nodeId,create=false) {
    if (planDialog.open) return;
    const page=activePage();
    if (!page) return;
    const source=page.nodes.find(n=>n.id===nodeId);
    const catalog=ui.snap.catalog;
    const preferred=ui.snap.nativeOnly && ui.snap.defaultWorker;
    const initialHost=preferred || page.projectHost || source?.host || page.nodes[0]?.host;
    const project=catalog.projects.find(p=>p.workDir===page.workDir && p.hostId===initialHost)
      || (!preferred && catalog.projects.find(p=>p.workDir===page.workDir));
    const host=project?.hostId || findHostMeta(initialHost).id || '';
    const dir=project?.workDir || ((!preferred || page.projectHost===preferred) && page.workDir) || '';
    let data,plan,current,tab='settings',link='',scale=mobileMedia.matches ? .78 : 1,dirty=false,busy=false,chatTimer,runTimer;
    let note='',chatSid='',lastChat='',focusAfter=false;
    const $=selector=>planDialog.querySelector(selector);
    const step=()=>plan.steps.find(s=>s.id===current);
    const editable=()=>plan.state==='draft';
    const hosts=()=>ui.snap.catalog.hosts.map(h=>[h.id,h.label+(h.online?'':' · 离线')]);
    const dirs=h=>ui.snap.catalog.projects.filter(p=>p.hostId===h).map(p=>[p.workDir,p.title+' · '+p.workDir]);
    function models(s) {
      const device=findHostMeta(s.host);
      const rows=[];
      for (const agent of directAgentsOn(device)) {
        const title=directAgentName(agent)+' 直连 · '+directStatusLabel(device,agent);
        for (const m of directChoices(device,agent)) rows.push([agent+'::'+m.id,directAgentName(agent)+' 直连 · '+m.label,title,'direct']);
      }
      if (!ui.snap.nativeOnly && device.orcaAvailable!==false) for (const model of device.modelKeys || []) {
        rows.push([s.runtime==='direct' && s.model===model?'orca:'+model:planValue({model,host:s.host}),'Orca · '+planModel(model),'Orca']);
      }
      if (!s.model) rows.unshift(['','请选择模型','',s.runtime]);
      if (s.model && !rows.some(([key])=>key===planValue(s)))
        rows.unshift([planValue(s),'暂不可用 · '+planModel(s.model,s.runtime),'',s.runtime]);
      return rows;
    }
    function setModel(s,el) {
      const value=el.value;
      s.model=value.replace(/^orca:/,'');
      delete s.effort;
      if (el.selectedOptions[0]?.hasAttribute('data-direct')) {
        s.runtime='direct';
        const [agent,id]=value.split('::');
        const effort=directMeta(findHostMeta(s.host),agent,id).defaultEffort;
        if (effort) s.effort=effort;
      }
      else if (s.runtime==='direct') {
        s.runtime='orca';
        if (!dirs(s.host).some(([path])=>path===s.dir)) s.dir='';
      }
    }
    function checkDirect(steps) {
      for (const s of steps) if (s.runtime==='direct' && s.kind!=='human') {
        if (!s.model) throw Error('请选择直连引擎和模型。');
        const [agent,model]=s.model.split('::');
        const issue=directIssue({runtime:'direct',agent,model,effort:s.effort},findHostMeta(s.host));
        if (issue) throw Error(s.title+' · '+issue);
        if (!s.dir?.startsWith('/')) throw Error(s.title+' · 请填写运行设备上的绝对目录');
      }
    }
    function fresh(preset='free') {
      return {pageId:page.id,source:source?.id,title:source?.title || page.title+' · 新任务',
        goal:(source?.prompt || (!placeholder && source?.title) || '').slice(0,10000),
        steps:presetSequence(preset,host,dir),mode:'auto',budget:16,parallel:2,maxFix:3,timeout:60,state:'draft'};
    }
    let simple=true,history=false,quick=false,preset='free',variants=new Map(),attach=false;
    const parent=page.nodes.find(n=>n.id===source?.parentId);
    const context=source?.lastAssistantMessage || parent?.lastAssistantMessage || '';
    const contextLabel=source?.lastAssistantMessage?'当前任务的上次回复':'上级任务的上次回复';
    const placeholder=!source?.titleEdited && /^(新子任务|新任务|子分支任务|新建子分支任务|新主事项|新建独立主事项|.*主控事项)$/.test(source?.title);
    function prepare() {
      if(!quick)return;
      const goal=plan.goal.trim() || '按顺序完成各步骤的要求。';
      const title=plan.goal.trim() || plan.steps[0].prompt.trim();
      plan.goal=goal;
      if(attach && goal) {
        const joined=goal+'\n\n'+contextLabel+'\n'+context;
        if(joined.length>10000)throw Error('附上回复后超过 10000 字，请取消附加或精简内容');
        plan.goal=joined;
      }
      if(title)plan.title=title.split('\n')[0].slice(0,60);
      quick=false;
    }
    function spotlight(p) {
      return p.steps.find(n=>['approval','failed','manual'].includes(n.state)) ||
        p.steps.find(n=>['running','sending'].includes(n.state)) ||
        p.steps.find(n=>n.state==='pending') || p.steps.filter(n=>n.state==='done').at(-1) || p.steps[0];
    }
    function choose(p,isNew=false) {
      quick=isNew;
      history=false;preset='free';variants=new Map();attach=false;
      plan=p;
      if (plan.steps.some(n=>n.x==null || n.y==null)) planLayout(plan.steps);
      current=spotlight(p).id;
      tab=editable()?'settings':'node';link='';dirty=false;note='';chatSid='';focusAfter=true;
    }
    function msg(text,error=false) {
      const foot=$('.plan-foot');
      if (foot) {foot.textContent=text;foot.classList.toggle('err',error);}
    }
    function changed() { quick=false;dirty=true;msg('有未保存的修改 · 保存草稿不会启动模型'); }
    function discard() { return !dirty || askAction('放弃修改？','尚未保存的步骤和要求将丢失。','放弃修改',true); }
    const field=(key,label,v,options,type='text')=>{
      const attr='data-field="'+key+'"';
      const control=options ? `<select ${attr}>${planOptions(options,v)}</select>`
        : type==='area' ? `<textarea ${attr} rows="4">${esc(v||'')}</textarea>`
        : `<input type="${type}" ${attr} value="${esc(String(v??''))}">`;
      return '<label>'+label+control+'</label>';
    };
    const button=planBtn;
    function target(n) {
      return field('host','执行设备',n.host,hosts())+
        field('model','模型',planValue(n),models(n))+
        planEffort(n)+(findHostMeta(n.host).directEngines?button('refresh-models','刷新直连模型'):'')+
        (n.runtime==='direct'?field('dir','直连工作目录（运行设备上的绝对路径）',n.dir):
          field('dir','Orca 项目目录',n.dir,[['','请选择项目'],...dirs(n.host)]));
    }
    function settings() {
      if (!editable()) return `<strong>${esc(plan.title)}</strong><div class="plan-result">${esc(plan.goal)}</div>
        <p>已调用 ${plan.used}/${plan.budget} 次 · 返工 ${plan.fixes}/${plan.maxFix} 轮</p>
        <small>单步超时 ${plan.timeout} 分钟 · 并发 ${plan.parallel} · 同目录的写入步骤串行执行。调用上限按 AI 步骤派发计数，不是账户余额。</small>`;
      return field('p.title','计划名称',plan.title)+field('p.goal','目标与约束 · 会发给执行节点',plan.goal,null,'area')+
        field('p.mode','执行方式',plan.mode,[['semi','半自动 · 实施前确认'],['manual','手动 · 每步启动'],['auto','全自动 · 保留指定审批']])+
        '<div class="plan-pair">'+field('p.budget','调用上限 · 1–100',plan.budget,null,'number')+field('p.maxFix','返工上限 · 0–10',plan.maxFix,null,'number')+'</div>'+
        '<div class="plan-pair">'+field('p.parallel','并发数 · 1–5',plan.parallel,null,'number')+field('p.timeout','单步超时（分钟）',plan.timeout,null,'number')+'</div>'+
        '<small>次数按 AI 步骤派发计算，含返工。跨设备只传目标和上游回复，不会复制项目文件，请核对版本。</small>'+
        '<h4>AI 生成可编辑草稿</h4>'+target(plan.steps.find(s=>s.kind==='plan') || plan.steps[0])+
        button('generate','生成计划 · 调用 1 次')+'<p class="plan-note">只创建方案，检查草稿后再启动。以上设备与模型沿用规划节点设置。</p>';
    }
    let displayedMaterials=[];
    const materialShelf=()=>{
      const owner=ui.snap.pages.find(p=>p.id===(plan.pageId || page.id));
      const bound=owner?.nodes.find(n=>n.id===(plan.nodeId || plan.source));
      const upstream=bound?parentMaterials(owner,bound):[];
      return [...(bound?.inputs || []),...upstream,...(ui.snap.shelf || [])];
    };
    function nodeEditor(n) {
      const deps=plan.steps.filter(x=>x!==n);
      const materials=n.materials || [];
      displayedMaterials=materialShelf();
      return field('title','步骤名称',n.title)+field('kind','节点类型',n.kind,Object.entries(planKinds))+
        (n.kind==='human'?'':target(n))+field('prompt','执行指令',n.prompt,null,'area')+
        field('output','预期交付物',n.output)+field('criteria','验收标准',n.criteria,null,'area')+
        (n.kind==='human'?'':'<h4>输入资料 · 保存当前内容或路径</h4>'+materials.map((i,j)=>'<details><summary>'+esc(i.title)+'</summary><div class="plan-result">'+esc(i.body)+'</div>'+button('remove:'+j,'移除')+'</details>').join('')+
          '<select aria-label="添加资料" id="plan-material">'+planOptions([['','＋ 从任务或资料库添加'],...displayedMaterials.map((i,j)=>[String(j),i.title])],'')+'</select>')+
        (n.kind==='human'?'':`<label class="pc-check"><input type="checkbox" data-field="confirm" ${n.confirm?'checked':''}>启动前由我确认</label>`)+
        '<h4>前置步骤</h4>'+
        (n.deps.length || n.waitFor?field('waitFor','上游条件',n.waitFor || 'all',waitOptions):'')+deps.map(x=>{
          const d=n.deps.find(y=>y.id===x.id);
          return `<div class="pc-check"><input type="checkbox" aria-label="依赖 ${esc(x.title)}" data-dep="${x.id}" ${d?'checked':''}><span>${esc(x.title)}</span>${d && ['condition','human','review'].includes(x.kind)?`<select data-edge="${x.id}">${planOptions([['always','始终'],['pass','通过时'],['fail','未通过时']],d.on)}</select>`:''}</div>`;
        }).join('')+(['review','human'].includes(n.kind)?field('repair','不通过时优先退回',n.repair,[['','不返工，按分支处理'],...deps.map(x=>[x.id,x.title])]):'')+
        '<div class="plan-actions">'+button('child','＋ 后续步骤')+button('delete','移除步骤','danger')+'</div>';
    }
    function runtime(n) {
      const up=n.deps.filter(d=>!n.selectedParent || d.id===n.selectedParent).map(d=>plan.steps.find(x=>x.id===d.id)).filter(Boolean);
      const state=planStates[n.state] || '';
      return `<strong>${esc(n.title)} · ${state}</strong><p class="plan-note">${esc(n.kind==='human'?'人工':planModel(n.model,n.runtime)+' · '+findHostMeta(n.host).label)}<br>${esc(n.dir)}</p>
        <div class="plan-result">${esc([n.prompt,n.output,n.criteria].filter(Boolean).join('\n'))}</div>
        ${up.length?'<small>'+waitOptions.find(([key])=>key===(n.waitFor || 'all'))?.[1]+'</small>':''}
        ${up.map(x=>`<details ${n.state==='approval'?'open':''}><summary>上游 · ${esc(x.title)}</summary><div class="plan-result">${esc(x.result || planStates[x.state])}</div></details>`).join('')}
        ${n.feedback?'<div class="plan-result">返工意见\n'+esc(n.feedback)+'</div>':''}
        ${n.result?'<div class="plan-result">'+esc(n.result)+'</div>':''}
        ${n.error?'<p class="ps-failed">'+esc(n.error)+'</p>':''}
        ${n.sid?button('chat','查看对话'):''}
        ${plan.state==='running' && ['approval','manual','running','failed'].includes(n.state)?field('note','审批意见或人工结论',note,null,'area')+
          '<div class="plan-actions">'+(['approval','manual'].includes(n.state)?button('approve',n.state==='manual'?'启动此步':'确认通过','cta'):'')+
          (n.state==='approval'?button('reject','驳回','danger'):'')+
          (n.state==='failed'?button('retry','手动重试'):'')+
          (n.state==='running' && !plan.generating?button('steer','发送补充指令'):'')+
          (!plan.generating && ['running','failed'].includes(n.state)?button('override','人工确认完成'):'')+'</div>':''}
        ${(n.attempts || []).map((a,i)=>`<details class="plan-log"><summary>第 ${i+1} 次 · ${a.verdict==='pass'?'通过':'未通过'}</summary><div class="plan-result">${esc(a.result)}</div>${a.sid?button('chat:'+a.sid,'本轮对话'):''}</details>`).join('')}`;
    }
    function side() {
      clearInterval(chatTimer);
      const n=step();
      const tabs=[['settings','计划'],['node','步骤'],['history','记录'],['library','模板']];
      const panel=$('aside');
      panel.innerHTML='<div class="plan-tabs">'+tabs.map(([k,v])=>button('tab:'+k,v,tab===k?'current':'')).join('')+'</div>'+
        (tab==='settings'?settings():tab==='node'?(editable()?nodeEditor(n):runtime(n)):
        tab==='library'?button('template','保存为模板')+'<p class="plan-note">模板包含目标和步骤设置，使用前请核对设备和目录。</p>'+button('preset','开发 · 规划 → 实施 → 验收')+
          data.templates.map((t,i)=>'<div class="plan-log">'+button('use:'+i,t.plan.title)+'</div>').join(''):
        tab==='chat'?button('tab:node','← 返回步骤')+button('continue','打开完整对话')+'<div id="plan-chat">正在读取…</div>':
        (plan.generator?.sid?button('chat:'+plan.generator.sid,'查看规划对话'):'')+
        (plan.events||[]).slice().reverse().map(e=>`<div class="plan-log"><small>${new Date(e.at).toLocaleString()}</small><br>${esc(e.step)} ${esc(e.message)}</div>`).join('')+
        (plan.versions||[]).map((v,i)=>'<div class="plan-log">'+button('version:'+i,'复制版本 '+(i+1)+' · '+new Date(v.at).toLocaleString())+'</div>').join('') || '<small>保存或运行后显示记录。</small>');
      if(tab==='chat') {lastChat='';void readChat();chatTimer=setInterval(readChat,5500);}
    }
    async function readChat() {
      const box=$('#plan-chat');
      if(!box || box.busy || document.hidden) return;
      box.busy=true;
      try {
        const chat=await planRequest({op:'chat',id:plan.id,sid:chatSid});
        if (!box.isConnected) return;
        const html=renderChatStreamHtml(chat.entries || [],isDirectTask({orcaSessionId:chatSid})?'直连':'Orca',chat.state,chat.offlineHostLabel,false,{previewImages:false});
        if(html!==lastChat) {
          const follow=!lastChat || box.parentElement.scrollHeight-box.parentElement.scrollTop-box.parentElement.clientHeight<70;
          const opened=new Set([...box.querySelectorAll('details[open][data-chat-row]')].map(d=>d.dataset.chatRow));
          box.innerHTML=html;lastChat=html;
          for (const d of box.querySelectorAll('details[data-chat-row]')) d.open=opened.has(d.dataset.chatRow);
          if(follow) box.parentElement.scrollTop=box.parentElement.scrollHeight;
        }
      }catch(e){if(!lastChat)box.textContent=e.message;}
      finally{box.busy=false;}
    }
    function map() {
      const area=$('.plan-scroll');
      drawPlanMap(area,plan,current,scale,link,(action,n)=>{
        if(action==='moved') return changed();
        if(action==='link') {
          link=link===n.id?'':n.id;map();msg(link?'点击目标步骤建立依赖，再点箭头取消。':'已取消连线');return;
        }
        if(link && link!==n.id) {
          toggleDependency(n,link,!n.deps.some(d=>d.id===link));
          changed();
        }
        link='';current=n.id;note='';tab='node';map();side();
      });
      if(focusAfter) {
        focusAfter=false;
        const n=step();
        area.scrollLeft=Math.max(0,(n.x+104)*scale-area.clientWidth/2);
        area.scrollTop=Math.max(0,(n.y+54)*scale-area.clientHeight/2);
      }
    }
    function syncPlanModels() {
      for (const el of planDialog.querySelectorAll('[data-field=model]')) {
        const s=el.dataset.step?plan.steps.find(n=>n.id===el.dataset.step):
          tab==='settings'?plan.steps.find(n=>n.kind==='plan') || plan.steps[0]:step();
        if (!s) continue;
        el.innerHTML=planOptions(models(s),planValue(s));
        const container=simple?el.parentElement:el.closest('aside');
        container.querySelector('[data-field=effort],.direct-login-hint')?.remove();
        (simple?el:el.parentElement).insertAdjacentHTML('afterend',planEffort(s));
      }
    }
    function render() {
      planDialog.classList.toggle('dispatch',simple);
      if(simple) {
        clearInterval(chatTimer);
        planDialog.innerHTML=dispatchView({plan,n:step(),records:data.plans,history,quick,preset,models,contextLabel,context:quick?context:'',attach,note});
        if(editable()&&!history)$('textarea')?.focus();
        return;
      }
      const old=$('.plan-scroll'),sx=old?.scrollLeft || 0,sy=old?.scrollTop || 0,centering=focusAfter;
      const drafts=data.plans.filter(x=>x.id!==plan.id);
      const editing=editable();
      const run=plan.state==='running';
      planDialog.innerHTML=`<div class="plan-bar">
        <strong>任务计划</strong><select class="grow" id="plan-switch" aria-label="切换计划">
        <option value="">${esc(plan.title)} · ${planStates[plan.state]}</option>
        ${planOptions(drafts.map(x=>[x.id,(x.attention?'● ':'')+(ui.snap.pages.find(q=>q.id===x.pageId)?.title || '')+' / '+x.title+' · '+planStates[x.state]]),'')}</select>
        ${button('new','＋ 新计划')}${editing?button('save','保存草稿')+button('start','▶ 执行计划','cta'):
          (run || plan.state==='paused'?button(run?'pause':'resume',run?'暂停':'继续','cta')+button('cancel','取消计划','danger'):'')+button('copy','复制为草稿')}
        ${button('simple','简洁视图')}${button('close','关闭')}</div>
        <div class="plan-sub">${editing?button('quick-generate','✦ AI 规划','current')+'<select id="add-kind" aria-label="新增节点类型">'+planOptions(Object.entries(planKinds),'work')+'</select>'+button('add','＋ 添加节点')+button('layout','自动排列'):
           '<strong>'+planStates[plan.state]+'</strong> · 完成 '+plan.steps.filter(n=>n.state==='done').length+'/'+plan.steps.length+' · 调用 '+plan.used+'/'+plan.budget}
        ${button('minus','−')}${button('fit',Math.round(scale*100)+'%')}${button('plus','＋')}
        <small>${editing?'拖动卡片调整位置，点箭头后点目标可连线或断开。':'Hub 后台调度 · 关闭面板不影响执行'}</small></div>
        <div class="plan-main"><div class="plan-field"><div class="plan-scroll"><div class="plan-surface"></div></div></div><aside></aside></div>
        <div class="plan-foot"></div>`;
      $('.plan-scroll').scrollLeft=sx;
      map();side();
      if (old && !centering) {
        $('.plan-scroll').scrollLeft=sx;$('.plan-scroll').scrollTop=sy;
      }
      msg(dirty?'有未保存的修改':editing?'点击节点配置独立模型、指令和验收标准。生成草稿不会执行下游。':'暂停和取消只停止后续派发，已启动的会话会继续运行。');
    }
    function edit(ev) {
      const el=ev.target, key=el.dataset.field,n=step();
      if(simple) {
        if(key==='note')note=el.value;
        else if(editable() && key) {
          dirty=true;msg('');
          if(key==='p.goal')plan.goal=el.value;
          if(key==='attach')attach=el.checked;
          if(['model','prompt','dir','effort'].includes(key)) {
            const target=plan.steps.find(s=>s.id===el.dataset.step);
            if(target) {
              if (key==='model') {
                setModel(target,el);
                el.parentElement.querySelector('[data-field=effort],.direct-login-hint')?.remove();
                el.insertAdjacentHTML('afterend',planEffort(target));
                const directory=el.parentElement.querySelector('[data-field=dir]');
                directory.hidden=target.runtime!=='direct';
                directory.value=target.dir || '';
              } else target[key]=el.value;
              if (key!=='prompt') $('[data-destinations]').textContent=planDestinations(plan.steps).join('、');
              if(key==='prompt' && target.kind==='task')target.title=el.value.trim().split('\n')[0].slice(0,40)||'任务';
            }
          }
        }
        return;
      }
      if(el.id==='plan-material' && el.value!=='' && editable()) {
        const item=displayedMaterials[Number(el.value)];
        if(!item) return;
        const body=[item.content,item.url,item.filePath].filter(Boolean).join('\n');
        if (!body || body.length>16000) return msg('资料为空或超过 16000 字，请选择较小的资料',true);
        n.materials ||= [];
        if(!n.materials.some(x=>x.body===body)) n.materials.push({title:item.title,body});
        side();changed();return;
      }
      if (key==='note') {note=el.value;return;}
      if (!editable()) return;
      if (el.dataset.dep) {
        toggleDependency(n,el.dataset.dep,el.checked);
        side();
      } else if (el.dataset.edge) n.deps.find(d=>d.id===el.dataset.edge).on=el.value;
      else if(key) {
        const obj=key.startsWith('p.')?plan:tab==='settings'?plan.steps.find(s=>s.kind==='plan') || plan.steps[0]:n;
        if (key==='model') {setModel(obj,el);side();}
        else obj[key.split('.').pop()]=el.type==='number'?Number(el.value):el.type==='checkbox'?el.checked:el.value;
        if(key==='host') {
          obj.dir='';
          const legacyDefault=!plan.id && obj.runtime==='direct' && obj.model.endsWith('::default') &&
            !obj.effort && !findHostMeta(obj.host).directModels;
          if (!obj.model || legacyDefault) {
            const previous=obj.model;
            resetPlanTarget(obj);
            if (legacyDefault && previous!==obj.model) showToast('旧设备仅支持默认模型，请核对新设备的引擎。');
          }
          side();
        }
        if(key==='kind') {
          if (obj.kind!=='human' && !obj.model) resetPlanTarget(obj);
          obj.repair='';
          for(const s of plan.steps) for(const d of s.deps) if(d.id===obj.id)d.on='always';
          side();
        }
        if(key==='p.title') $('#plan-switch').options[0].text=plan.title+' · 草稿';
      } else return;
      changed();map();
    }
    async function fetchList() { data=await planRequest({op:'list'}); }
    async function reveal(p) {
      if (!p.nodeId || activePage()?.id!==p.pageId) return;
      const version=navigationVersion;
      const snap=await callHub('mindflow.getSnapshot',{});
      if (version!==navigationVersion || activePage()?.id!==p.pageId) return;
      ui.snap=snap;
      renderAll(true);
      locateTask(p.nodeId);
    }
    async function save() {
      if (quick && !plan.goal.trim() && !plan.steps.some(s=>s.prompt.trim())) throw Error('请先填写目标或步骤要求');
      const blank=plan.steps.find(s=>s.kind!=='human' && s.runtime==='direct' && !s.model);
      if (blank) {
        const device=findHostMeta(blank.host);
        throw Error(preferredDirectAgent(device)?'请选择直连引擎和模型。':directSetupHint(device));
      }
      const creating=!plan.id;
      const simpleDraft=quick || simple;
      prepare();
      const p=await planRequest({op:'save',plan,quick:simpleDraft,id:plan.id,rev:plan.rev,pageId:plan.pageId,source:plan.source});
      plan=p;dirty=false;
      if(creating)await reveal(p);
      await fetchList();
    }
    function makeCopy(def) {
      const p=structuredClone(def);
      const clean=p.steps.map(n=>{
        const {state,sid,token,attempts,verdict,result,error,feedback,started,lastRead,ended,approved,selectedParent,...rest}=n;
        if (rest.kind!=='human' && rest.runtime!=='direct')
          resetPlanTarget(rest);
        return rest;
      });
      choose({...fresh(),title:p.title+' · 副本',goal:p.goal,mode:p.mode,maxFix:p.maxFix,budget:p.budget,parallel:p.parallel,timeout:p.timeout,steps:clean});
      dirty=true;
    }
    async function action(key) {
      if (key==='refresh-models') {
        msg('正在刷新模型…');
        const target=tab==='settings'?plan.steps.find(s=>s.kind==='plan') || plan.steps[0]:step();
        const ids=simple?[...new Set(plan.steps.filter(s=>s.kind!=='human').map(s=>s.host))]:[target.host];
        await Promise.all(ids.map(id=>refreshModelCatalog(findHostMeta(id).id)));
        if (planDialog.open) {render();msg('已刷新设备模型，保留原选择。');}
        return;
      }
      if(key==='history'||key==='back') {history=key==='history';render();return;}
      if(key==='graph'||key==='simple') {
        if(key==='graph' && quick && (attach || plan.goal.trim() || plan.steps[0].prompt.trim()))prepare();
        simple=key==='simple';focusAfter=true;render();return;
      }
      let [op,arg]=key.split(':');
      if(op==='sequence' && quick && Object.hasOwn(sequencePresets,arg)) {
        variants.set(preset,plan.steps);
        preset=arg;
        plan.steps=variants.get(arg)||presetSequence(arg,host,dir);
        current=plan.steps[0].id;dirty=true;render();return;
      }
      if(['append','earlier','later','drop'].includes(op) && editableSequence(plan)) {
        const target=editSequence(plan.steps,op,arg);
        if(!target)return;
        current=target.id;dirty=true;
        plan.budget=Math.max(plan.budget,plan.steps.length);
        render();
        const field=$('[data-field="prompt"][data-step="'+current+'"]');
        field?.scrollIntoView({block:'nearest',inline:'nearest'});
        if(op==='append')field?.focus({preventScroll:true});
        return;
      }
      if(key==='dispatch') {
        if(editableSequence(plan)) {
          if(plan.steps.length===1 && !plan.steps[0].prompt.trim() && plan.goal.trim()) {
            plan.steps[0].prompt='完成任务要求。';
            plan.steps[0].title=plan.goal.trim().slice(0,40);
          }
          const blank=plan.steps.findIndex(s=>!s.prompt.trim());
          if(blank>=0)throw Error('请写下第 '+(blank+1)+' 步要做的事');
          if(!plan.goal.trim()&&!quick)plan.goal='按顺序完成各步骤的要求。';
        }
        if(!quick&&!plan.goal.trim())throw Error('请先写下任务要求');
        if(plan.steps.some(s=>s.kind!=='human'&&(!s.dir||!s.model)))throw Error('缺少项目目录或模型，请在导图里选择');
        prepare();
        op='start';
      }
      const n=step();
      if(['add','child','delete'].includes(op))quick=false;
      if(op==='continue') {
        const row=deskEntries().find(r=>r.session?.orcaSessionId===chatSid);
        if(!row) throw Error('会话还未出现在列表，请稍后重试');
        if(!await discard())return;
        planDialog.close();
        return openDeskRow(row);
      }
      if(op==='remove') {n.materials.splice(Number(arg),1);changed();side();return;}
      if(op==='close') { if(await discard()) planDialog.close();return; }
      if(op==='quick-generate') {tab='settings';side();$('aside').scrollTop=$('aside').scrollHeight;return;}
      if(op==='tab') {tab=arg;side();return;}
      if(op==='chat') {tab='chat';chatSid=arg||n.sid;if(simple)return action('continue');side();return;}
      if(op==='switch') {
        if(!await discard()) {if(!simple)$('#plan-switch').value='';return;}
        choose(await planRequest({op:'get',id:arg}));
      } else if(op==='new'||op==='preset') {
        if(!await discard()) return;
        choose(fresh(op==='preset'?'dev':'free'),true);
        if(op==='preset')preset='dev';
      } else if(op==='copy'||op==='use'||op==='version') {
        if(!await discard()) return;
        makeCopy(op==='use'?data.templates[arg].plan:op==='version'?plan.versions[arg].plan:plan);
      } else if(op==='add'||op==='child') {
        if(plan.steps.length>=32) throw Error('最多 32 个步骤');
        const s=planStep(op==='add'?$('#add-kind').value:'work',op==='add'?null:n,n.host,n.dir);
        plan.steps.push(s);current=s.id;tab='node';planLayout(plan.steps);dirty=true;focusAfter=true;
      } else if(op==='delete') {
        if(plan.steps.length===1) throw Error('请至少保留一个步骤');
        if(!await askAction('移除这一步？','与这一步关联的连线也会移除。','移除步骤',true))return;
        plan.steps=plan.steps.filter(x=>x!==n);
        for (const x of plan.steps) {x.deps=x.deps.filter(d=>d.id!==n.id);if(x.repair===n.id)x.repair='';}
        current=plan.steps[0].id;dirty=true;
      } else if(op==='layout') {planLayout(plan.steps);dirty=true;focusAfter=true;}
      else if(['minus','plus','fit'].includes(op)) {
        scale=op==='fit'?Math.min(1,Math.max(.2,$('.plan-scroll').clientWidth/Math.max(...plan.steps.map(x=>x.x+250)))):Math.max(.2,Math.min(1.6,scale+(op==='plus'?.1:-.1)));
        focusAfter=true;
      } else if(op==='generate') {
        const planner=plan.steps.find(x=>x.kind==='plan')||plan.steps[0];
        if(!plan.goal.trim()) throw Error('请先填写目标');
        checkDirect([planner]);
        if(!await askAction('生成新计划？','根据当前目标调用一次 '+planModel(planner.model,planner.runtime)+'。后续步骤不会启动。','生成计划'))return;
        const creating=!plan.id;
        prepare();
        const work=plan.steps.find(x=>x.kind==='work');
        const p=await planRequest({op:'generate',id:plan.id,rev:plan.rev,pageId:plan.pageId,source:plan.source,implementModel:work?.model,implementEffort:work?work.effort:planner.effort,implementRuntime:work?(work.runtime || 'orca'):planner.runtime,
          plan:{...plan,title:plan.title+' · AI',steps:[{...planner,kind:'plan',deps:[],repair:''}]}});
        choose(p);if(creating)await reveal(p);await fetchList();
      } else if(op==='save') {
        await save();render();msg('已保存草稿');return;
      } else {
        if(op==='start') checkDirect(plan.steps);
        if(op==='start'||op==='template') {
          if(editable() && (dirty || !plan.id)) await save();
          const destinations=planDestinations(plan.steps);
          if(op==='start' && !simple && !await askAction('启动 '+plan.steps.length+' 个步骤？','本次最多派发 '+plan.budget+' 次模型调用，允许修改指定项目。跨设备只传文本，不自动同步文件。\n'+destinations.join('\n'),'开始执行')) {render();return;}
        }
        if(['cancel','pause'].includes(op)&&!await askAction(op==='pause'?'暂停派发？':'取消计划？','停止派发后续任务，已经启动的会话将继续运行。',op==='pause'?'暂停':'取消计划',op==='cancel'))return;
        if(['retry','override'].includes(op)&&!await askAction(op==='retry'?'重新执行这一步？':'手动标记完成？','请先核实原会话状态，避免重复执行或误放行。',op==='retry'?'重新执行':'标记完成'))return;
        const p=await planRequest({op,id:plan.id,stepId:n.id,rev:plan.rev,note});
        note='';await fetchList();
        if(op==='template') {side();msg('模板已保存');return;}
        choose(p);
        if(key==='dispatch' && p.nodeId) {
          planDialog.close();
          void reloadSnapshot(true);
          return;
        }
      }
      link='';render();
    }
    async function operate(key) {
      if(busy) return;
      busy=true;
      if(simple) $('section')?.setAttribute('inert','');
      if(key==='dispatch')msg('正在派发…');
      try {await action(key);} catch(e) {if(key==='dispatch')render();msg(e.message,true);}
      finally {busy=false;$('section')?.removeAttribute('inert');}
    }
    async function poll() {
      if(!planDialog.open||busy||dirty||!plan?.id||history||document.hidden||!['paused','running'].includes(plan.state))return;
      const id=plan.id;
      try {
        const next=await planRequest({op:'get',id});
        if(!planDialog.open||busy||plan.id!==id||history||next.rev===plan.rev||dirty)return;
        if(next.state==='draft'){choose(next);render();return;}
        plan=next;
        if(simple)current=spotlight(plan).id;
        const attention=plan.steps.find(x=>['approval','manual','failed'].includes(x.state));
        if(attention && !note && tab!=='chat') {current=attention.id;tab='node';focusAfter=true;}
        render();
      }catch(e){msg(e.message,true);}
    }
    planDialog.oninput=edit;
    planDialog.onchange=e=>{if(e.target.id==='plan-switch'&&e.target.value) void operate('switch:'+e.target.value);};
    planDialog.onclick=e=>{const b=e.target.closest('[data-p]');if(b)void operate(b.dataset.p);};
    planDialog.oncancel=e=>{e.preventDefault();if(!busy)void operate('close');};
    planDialog.onclose=()=>{clearInterval(runTimer);clearInterval(chatTimer);planDialog.replaceChildren();};
    planDialog.classList.add('dispatch');
    planDialog.innerHTML='<div class="plan-foot">正在读取计划…</div>';planDialog.showModal();
    try{
      await fetchList();
      if(!planDialog.open)return;
      const pick=!create && source?.planId && {id:source.planId};
      choose(pick?await planRequest({op:'get',id:pick.id}):fresh(),!pick);
      if(!planDialog.open)return;
      if(pick && !editable()) simple=false;
      render();
      watchDirectCatalog(planDialog,()=>[...new Set(plan.steps.map(s=>s.host))].map(findHostMeta),syncPlanModels);
      runTimer=setInterval(poll,3500);
    } catch(e){planDialog.close();showToast(e.message);}
  }
