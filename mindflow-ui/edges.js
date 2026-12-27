  // Paths and cards share one local coordinate space. Panning or zooming the
  // plane never changes their relative positions.
  function edgeGeometry(pr,cr) {
    const vertical=Math.abs(cr.left-pr.left)<pr.width && Math.abs(cr.top-pr.top)>pr.height;
    const dir=vertical?Math.sign(cr.top-pr.top):(cr.left>=pr.left?1:-1);
    // A manually stacked pair needs side ports when the upper card has a
    // queue. Keep both vertical ends clear of the queue and confirmation.
    if (vertical && (dir>0 ? pr : cr).queueBelow) {
      const x1=pr.left+pr.width,x2=cr.left+cr.width;
      const y1=pr.top+pr.height/2,y2=cr.top+cr.height/2;
      const side=Math.max(x1,x2)+80, radius=dir*16;
      return {x:side-98,y:(y1+y2)/2-10,
        d:`M ${x1} ${y1} H ${side-16} Q ${side} ${y1} ${side} ${y1+radius} V ${y2-radius} Q ${side} ${y2} ${side-16} ${y2} H ${x2}`};
    }
    const dx=vertical?0:dir, dy=vertical?dir:0;
    const x1=pr.left+pr.width*(1+dx)/2, y1=pr.top+pr.height*(1+dy)/2;
    const x2=cr.left+cr.width*(1-dx)/2, y2=cr.top+cr.height*(1-dy)/2;
    const bend=Math.max(28,Math.abs(vertical?y2-y1:x2-x1)*0.48);
    // Long horizontal links may cross a whole card. Keep the control in the
    // first branch gap, below the wire so it clears the adjacent duty label.
    const longLink=!vertical && Math.abs(x2-x1)>216;
    const cx=longLink?x1+dx*54:(x1+x2)/2;
    const y=longLink?y1+6:(y1+y2)/2-23;
    return {x:cx-98,y,
      d:`M ${x1} ${y1} C ${x1+dx*bend} ${y1+dy*bend}, ${x2-dx*bend} ${y2-dy*bend}, ${x2} ${y2}`};
  }

  function captionLane(x,y,captions,cards) {
    const center=x+98, boxes=[...cards.values()];
    for (let i=0;;i++) {
      const top=y+(i%2?1:-1)*Math.ceil(i/2)*24;
      if (captions.some(c=>Math.abs(c.x-x)<104 && Math.abs(c.y-top)<22)) continue;
      if (!boxes.some(c=>center+40>c.left && center-40<c.left+c.width &&
          top+20>c.top && top<c.top+c.height)) return top;
    }
  }

  const cardEdges=new WeakMap();
  let lastEdgeMarkup='', previewOrigin, previewFrame, hoverTarget;
  // The wheel handler updates ui.zoom before the next animation frame.
  // Measure the applied translate/scale in the same frame as the card rects.
  function edgeViewport() {
    const matrix=byId('edges-svg')?.getScreenCTM?.();
    if (matrix?.a>0 && matrix.d>0) return {left:matrix.e,top:matrix.f,scale:matrix.a};
    const {left,top}=byId('canvas-plane').getBoundingClientRect();
    return {left,top,scale:ui.zoom || 1};
  }
  function drawEdges() {
    if (draggingTask || ui.linkPreview?.dragging) return;
    const layer=byId('edges-static-layer');
    const origin=edgeViewport(), scale=origin.scale;
    const panels=byId('trees-root').children;
    const pages=ui.activeOverview?ui.overviewPages:[activePage()];
    const records=[], markup=[];
    for (const [index,page] of pages.entries()) {
      if (!page) continue;
      const scope=ui.activeOverview?panels[index]:byId('trees-root');
      if (!scope) continue;
      const cards=new Map(), titles=new Map(page.nodes.map(n=>[n.id,n.title]));
      for (const el of scope.querySelectorAll('.wf-node')) {
        const rect=el.getBoundingClientRect();
        const box={left:(rect.left-origin.left)/scale,top:(rect.top-origin.top)/scale,width:rect.width/scale,height:rect.height/scale};
        box.queueBelow=el.nextElementSibling?.classList.contains('queue-bubble');
        cards.set(el.dataset.nodeId,box);
        cardEdges.set(el,{box,edges:[]});
        box.el=el;
      }
      const selId=page.id===activePage()?.id?resolveSelectedNodeInPage(activePage())?.id:'';
      const captions=[];
      const links=[];
      for (const task of page.nodes) {
        const parents=taskParentIds(task);
        parents.forEach((parentId,i)=>links.push({node:task,parentId,number:parents.length>1?i+1:0}));
      }
      for (const edge of [...resourceLayout(page,false).edges,...(ui.client?.edges(page) || [])]) {
        links.push({node:edge,parentId:edge.parentId});
      }
      // Place normal controls first. Extra lines never move a card or displace
      // the original label, even when both links share the same midpoint.
      links.sort((a,b)=>Number(a.number>1)-Number(b.number>1));
      for (const {node:n,parentId,number} of links) {
        const parent=cards.get(parentId),child=cards.get(n.id);
        if (!parent || !child) continue;
        const {d,x,y}=edgeGeometry(parent,child);
        const working=!n.direction && executing(n,taskHost(n,page),findNodePlan(n));
        const selected=selId===n.id || selId===parentId;
        const style=n.direction?'data-flow '+n.direction:working?'working':selected?'selected':n.subagent || n.planStepId?'subagent':'';
        const marker=n.direction?` marker-end="url(#mf-arrow-${n.direction})"`:'';
        const duty=n.direction?n.label:resolveNodeDuty(n);
        const relation=n.client?'':n.direction==='upstream'?'提供资料':n.direction==='downstream'?'交付':n.planStepId?'计划步骤':'派发';
        const label=number?number+' 派发':duty || relation;
        const hint=[relation,duty,titles.get(parentId),titles.get(n.id)].filter(Boolean).join(' · ');
        markup.push(`<path data-relation="${relation}" data-edge-parent="${esc(parentId)}" data-edge-child="${esc(n.id)}" class="edge-curve ${style}"${marker} d="${d}"/>`);
        if (label) {
          const top=number?captionLane(x,y,captions,cards):y;
          captions.push({x,y:top});
          const unlink=n.client?'':n.direction?disconnectButton(n,'edge-unlink',page.id,label):n.planStepId?'':
            `<button type="button" class="edge-unlink" data-action="unlink-parent" data-page-id="${esc(page.id)}" data-node-id="${esc(n.id)}" data-parent-id="${esc(parentId)}" title="断开上游：${esc(titles.get(parentId) || label)}" aria-label="断开连线：${esc(label)}">×</button>`;
          markup.push(`<foreignObject data-label-parent="${esc(parentId)}" data-label-child="${esc(n.id)}" x="${x}" y="${top}" width="196" height="20" class="edge-fo"><div xmlns="http://www.w3.org/1999/xhtml" class="edge-above-label ${number?'shared-edge ':''}${working?'working':''} ${n.direction || 'duty'}${unlink?' unlinkable':''}${selected?' selected':''}"><span title="${esc(hint || label)}">${esc(label)}</span>${unlink}</div></foreignObject>`);
        }
        records.push({parent,child,label});
      }
    }
    const html=markup.join('');
    if (html!==lastEdgeMarkup) layer.innerHTML=html;
    lastEdgeMarkup=html;
    let i=0;
    for (const edge of records) {
      edge.path=layer.children[i++];
      if (edge.label) edge.caption=layer.children[i++];
      cardEdges.get(edge.parent.el).edges.push(edge);
      cardEdges.get(edge.child.el).edges.push(edge);
    }
    if (ui.linkPreview || frozenLink) queueLinkPreview();
  }

  function moveCardEdges(card,dx,dy) {
    const cached=cardEdges.get(card);
    if (!cached) return;
    lastEdgeMarkup=null;
    const {box,edges}=cached;
    const moved={...box,left:box.left+dx,top:box.top+dy};
    for (const edge of edges) {
      const {d,x,y}=edgeGeometry(edge.parent===box?moved:edge.parent,edge.child===box?moved:edge.child);
      edge.path.setAttribute('d',d);
      edge.caption?.setAttribute('x',x);
      edge.caption?.setAttribute('y',y);
    }
  }

  function startLinkPreview(card,input=false) {
    const rect=card.getBoundingClientRect(), plane=edgeViewport();
    previewOrigin={x:((input?rect.left:rect.right)-plane.left)/plane.scale,y:(rect.top+rect.height/2-plane.top)/plane.scale,
      partition:card.closest('.overview-partition')};
  }

  function queueLinkPreview() {
    if (previewFrame) return;
    previewFrame=requestAnimationFrame(()=>{
      previewFrame=0;
      const preview=frozenLink || ui.linkPreview;
      const layer=byId('edges-preview-layer');
      const hit=ui.linkPreview && document.elementFromPoint(preview.clientX,preview.clientY)?.closest('.wf-node');
      const target=hit && hit.dataset.nodeId!==preview.fromId && hit.closest('.overview-partition')===previewOrigin?.partition ? hit:null;
      if (hoverTarget!==target) {
        hoverTarget?.classList.remove('link-target');
        target?.classList.add('link-target');
        hoverTarget=target;
      }
      layer.style.display=preview && previewOrigin?'':'none';
      if (!preview || !previewOrigin) return;
      const {x,y}=previewOrigin, {left,top,scale}=edgeViewport();
      const tx=(preview.clientX-left)/scale,ty=(preview.clientY-top)/scale;
      const bend=Math.max(28,Math.abs(tx-x)*.45)*(tx>=x?1:-1);
      layer.firstElementChild.setAttribute('d',`M ${x} ${y} C ${x+bend} ${y}, ${tx-bend} ${ty}, ${tx} ${ty}`);
      layer.lastElementChild.setAttribute('cx',tx);
      layer.lastElementChild.setAttribute('cy',ty);
    });
  }
