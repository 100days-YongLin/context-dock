  // Coordinates affect presentation only. Execution always follows explicit edges.
  function planLayout(steps) {
    const levels=new Map(), counts=new Map();
    for (let i=0;i<steps.length;i++) {
      for (const s of steps) {
        if (s.deps.every(d=>levels.has(d.id))) levels.set(s.id,Math.max(0,...s.deps.map(d=>levels.get(d.id)+1)));
      }
    }
    for (const s of steps) {
      const level=levels.get(s.id)||0, row=counts.get(level)||0;
      counts.set(level,row+1);
      s.x=36+level*262;
      s.y=72+row*158;
    }
    const height=Math.max(...counts.values(),1);
    for (const s of steps) s.y+=79*(height-counts.get(levels.get(s.id)||0));
  }

  function planWire(from,to,on) {
    const x=from.x+208,y=from.y+54,X=to.x,Y=to.y+54;
    const offset=Math.max(35,Math.abs(X-x)*.48);
    const line=X>x ? 'M'+x+' '+y+' C'+(x+offset)+' '+y+' '+(X-offset)+' '+Y+' '+X+' '+Y
      : 'M'+x+' '+y+' C'+(x+78)+' '+(y-140)+' '+(X-78)+' '+(Y-140)+' '+X+' '+Y;
    return `<path d="${line}" fill="none" stroke="${on==='fail'?'var(--danger)':on==='pass'?'var(--success)':'var(--accent-fg)'}" stroke-width="1.8" marker-end="url(#wf-tip)" />`;
  }

  function drawPlanMap(area,plan,selected,scale,link,act) {
    const steps=plan.steps;
    const editable=plan.state==='draft';
    const width=Math.max(640,...steps.map(n=>n.x+270)),height=Math.max(400,...steps.map(n=>n.y+180));
    const view=area.querySelector('.plan-surface');
    view.style.cssText='width:'+width+'px;height:'+height+'px;zoom:'+scale;
    function wires() {
      const svg=view.querySelector('svg');
      svg.innerHTML='<defs><marker id="wf-tip" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6Z" fill="var(--accent-fg)"/></marker></defs>'+
        steps.map(n=>n.deps.map(d=>planWire(steps.find(t=>t.id===d.id),n,d.on)).join('')).join('');
    }
    view.innerHTML='<svg width="100%" height="100%"></svg>'+steps.map((n,i)=>{
      const agent=n.kind==='human'?'人工':planModel(n.model,n.runtime);
      return `<div class="plan-card ${n.id===selected?'chosen':''} ${link===n.id?'linking':''}" style="left:${n.x}px;top:${n.y}px" data-step="${esc(n.id)}">
        <button class="pc-body"><span><b>${String(i+1).padStart(2,'0')} · ${planKinds[n.kind]}</b><em class="ps-${n.state}">${planStates[n.state]||'草稿'}</em></span>
        <strong>${esc(n.title)}</strong><small>${esc(agent)}${n.kind==='human'?'':' · '+esc(findHostMeta(n.host).label)}</small></button>
        ${editable?`<button class="pc-port" aria-label="从此步骤连线" title="点此处，再点目标节点">→</button>`:''}</div>`;
    }).join('');
    wires();
    for (const el of view.querySelectorAll('[data-step]')) {
      const n=steps.find(s=>s.id===el.dataset.step);
      const body=el.querySelector('.pc-body');
      let moved=false;
      body.onclick=e=>{ if (!moved || e.detail===0) act('select',n); moved=false; };
      if (!editable) continue;
      el.querySelector('.pc-port').onclick=()=>act('link',n);
      body.onpointerdown=e=>{
        moved=false;
        if (e.button!==0 || link) return;
        const {clientX,clientY}=e,{x,y}=n;
        body.setPointerCapture(e.pointerId);
        body.onpointermove=ev=>{
          const dx=(ev.clientX-clientX)/scale,dy=(ev.clientY-clientY)/scale;
          if (!moved && Math.hypot(dx,dy)<5) return;
          moved=true;
          n.x=Math.max(16,Math.round(x+dx));n.y=Math.max(16,Math.round(y+dy));
          el.style.left=n.x+'px';el.style.top=n.y+'px';wires();
        };
        body.onlostpointercapture=()=>{ body.onpointermove=null;if(moved) act('moved',n); };
      };
    }
  }
