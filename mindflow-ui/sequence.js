  // Templates seed editable instructions. No task has an implicit development role.
  const sequencePresets={
    free:{label:'自由安排',items:[['','codex']]},
    dev:{label:'开发需求',items:[
      ['只做规划，列出实现步骤和验收标准。','antigravity'],
      ['按计划实现，说明修改内容和测试结果。','codex'],
      ['独立验收，对照计划检查实际成果，只报告证据和问题。','antigravity']]},
    paper:{label:'论文写作',items:[
      ['根据研究问题和现有材料，拟定论文提纲。','antigravity'],
      ['按提纲撰写初稿，缺少依据之处标注待补，不编造数据或引文。','codex'],
      ['审读初稿，检查论证、证据和引用，逐项提出修改建议。','antigravity'],
      ['根据审读意见修订全文，保留待核实的标注。','codex']]}
  };
  function sequenceNode(host,dir,prompt='',agent='codex') {
    const s=planStep('task',null,host,dir);
    const device=findHostMeta(host);
    const prefix=agent==='antigravity'?'antigravity::gemini':agent+'::';
    if (s.runtime==='direct') {
      if (device.directEngines?.[agent]===true) s.model=agent+'::default';
    } else if (device.orcaAvailable!==false) s.model=device.modelKeys?.find(k=>k.startsWith(prefix))||s.model;
    s.prompt=prompt;
    return s;
  }
  function connectSequence(steps) {
    steps.forEach((s,i)=>{
      s.deps=i?[{id:steps[i-1].id,on:'always'}]:[];
      s.title=s.prompt.trim().split('\n')[0].slice(0,40)||'第 '+(i+1)+' 步';
    });
    planLayout(steps);
    return steps;
  }
  function presetSequence(key,host,dir) {
    return connectSequence(sequencePresets[key].items.map(([prompt,agent])=>sequenceNode(host,dir,prompt,agent)));
  }
  function linearSequence(steps) {
    return steps.every((s,i)=>s.kind!=='human' && (i===0?!s.deps.length:
      s.deps.length===1 && s.deps[0].id===steps[i-1].id && s.deps[0].on==='always'));
  }
  function editableSequence(plan) {
    const first=plan.steps[0];
    return plan.state==='draft' && linearSequence(plan.steps) && plan.steps.every(s=>
      s.kind==='task' && !s.repair && s.host===first.host && s.dir===first.dir);
  }
  function editSequence(steps,action,id) {
    const i=steps.findIndex(s=>s.id===id);
    if(action==='append') {
      if(steps.length>=32)throw Error('最多 32 步');
      const prev=steps.at(-1);
      const next=sequenceNode(prev.host,prev.dir);
      if (next.runtime==='direct') {
        if (prev.runtime==='direct' && findHostMeta(prev.host).directEngines?.[prev.model.split('::')[0]]) {
          next.model=prev.model;
          if (prev.effort) next.effort=prev.effort;
        }
      } else if (findHostMeta(prev.host).orcaAvailable!==false && prev.runtime!=='direct') {
        next.model=prev.model;
        if (prev.runtime) next.runtime=prev.runtime;
      }
      steps.push(next);
    } else if(i<0) return;
    else if(action==='drop') {
      if(steps.length===1)return;
      steps.splice(i,1);
    } else {
      const j=i+(action==='earlier'?-1:1);
      if(j<0||j>=steps.length)return;
      [steps[i],steps[j]]=[steps[j],steps[i]];
    }
    connectSequence(steps);
    return action==='append'?steps.at(-1):steps.find(s=>s.id===id)||steps[Math.min(i,steps.length-1)];
  }
