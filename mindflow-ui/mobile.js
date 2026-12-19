  // The pairing ticket lives only in the open dialog, never in snapshots or preferences.
  byId('mobile-pair-btn').onclick=()=>{
    if (!clientLocal(ui.snap)) return;
    const page=ui.activeOverview?null:activePage();
    const privacy='获准手机可读取此画布的对话、向 Agent 下发任务和确认审批。';
    openModal(formHead('连接手机','laptop','手机与电脑需连接同一受信任的 Wi-Fi')+
      '<div class="mf-body"><div id="mobile-pair" class="mf-section">正在检查连接…</div><small role="alert" id="mobile-error"></small></div>'+
      '<footer class="mf-foot" id="mobile-actions"></footer>',{compact:true});
    const box=byId('mobile-pair'),foot=byId('mobile-actions'),error=byId('mobile-error');
    let state,address='',signature='',busy=false,stopped=false,refreshAt=0,sequence=0;
    const alive=()=>!stopped && modal.open && box.isConnected;
    const current=()=>page && !ui.activeOverview && page.id===activePage()?.id;
    const time=t=>new Date(t).getTime();
    const button=(op,label,style='',id='')=>`<button type="button" class="icon-pill-btn ${style}" data-mobile="${op}" data-id="${esc(id)}">${label}</button>`;
    function render() {
      const {running,url,expiresAt,pending,devices=[],addresses=[],pageId}=state;
      const remaining=Math.ceil((time(expiresAt)-Date.now())/1000);
      const same=current() && (!running || pageId===page.id);
      const valid=running && same && url && remaining>0;
      const next=JSON.stringify([state,!!same,!!valid]);
      if (signature!==next) {
        if (running && url) address=new URL(url).hostname;
        const title=running?ui.snap.pages.find(p=>p.id===pageId)?.title:page?.title;
        let body=`<strong>仅限画布 · ${esc(title || '未选择')}</strong>`,actions='';
        if (!running) {
          if (!same) body+='请先进入要连接的画布。';
          else if (!addresses.length) body+='没有可用的局域网地址。请连接受信任的 Wi-Fi 后刷新。';
          else {
            if (!addresses.some(a=>a.address===address))
              address=(addresses.find(a=>/\ben0\b/.test(a.label)) || addresses[0]).address;
            body+='<label for="mobile-address">本机局域网地址</label><select class="mf-select" id="mobile-address">'+
              addresses.map(a=>`<option value="${esc(a.address)}" ${a.address===address?'selected':''}>${esc(a.label?.includes(a.address)?a.label:[a.label,a.address].filter(Boolean).join(' · '))}</option>`).join('')+'</select>';
            actions=button('start','在受信任的 Wi-Fi 开启','primary');
          }
          actions=button('status','刷新')+actions;
        } else {
          actions=button('stop','关闭连接','mf-danger-btn');
          if (!same) body+='连接属于其他画布。请切回该画布，或先关闭连接。';
          else if (pending) {
            body+=`<div class="mobile-check"><small>请与手机核对六位码。不一致请拒绝后重新扫码。</small><b>${esc(String(pending.code))}</b>
              <div>${button('reject','拒绝','',pending.id)} ${button('approve','一致，允许连接','primary',pending.id)}</div></div>`;
          } else {
            if (valid) {
              body+=`<div class="mobile-check"><div class="mobile-qr">${mobileQrSvg(url)}</div>用手机相机扫码<small id="mobile-expiry"></small><small>请连接同一 Wi-Fi。无法访问时检查访客隔离或 VPN。</small></div>`;
              actions+=button('copy','复制连接链接','primary');
            } else body+='<small>扫码链接已失效。连接新手机请刷新二维码。</small>';
            if (address || addresses.length===1) actions+=button('start','刷新二维码');
            else body+='<small>请关闭连接并重新选择局域网地址。</small>';
          }
          for (const d of devices) {
            const until=new Date(d.expiresAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
            body+=`<div class="client-bar"><span>${esc(d.label || '已授权手机')}<small> · ${esc(until)} 到期</small></span>${button('revoke','撤销','',d.id)}</div>`;
          }
        }
        const warning=state.warning===''?'':'HTTP 连接未加密。';
        box.innerHTML=body+'<small>'+privacy+warning+'请勿在公共网络开启或转发链接。</small>';
        foot.innerHTML=actions;
        signature=next;
      }
      const expiry=byId('mobile-expiry');
      if (expiry) expiry.textContent=Math.floor(remaining/60)+' 分 '+remaining%60+' 秒后失效';
    }
    async function request(op,id) {
      if (!alive() || !clientLocal(ui.snap)) return;
      if (op==='copy') {
        if (current() && state.pageId===page.id && time(state.expiresAt)>Date.now()) await copyText(state.url,'已复制短时连接链接');
        return;
      }
      if (busy==='write' || (busy && op==='status')) return;
      if (['start','approve'].includes(op) && (!current() || (state.running && state.pageId!==page.id))) return;
      if (op==='start' && !address && !state.running) return;
      const token=++sequence;
      const manual=op!=='status';
      busy=manual?'write':'poll';
      if (manual) box.inert=foot.inert=true;
      try {
        const result=await callHub('mindflow.mobile',{op,...(id && {id}),
          ...(op==='start' && {trustedLan:true,pageId:page.id,...(address && {address})})});
        if (!alive() || sequence!==token) return;
        state=result;
        error.textContent='';
        render();
      } catch {
        if (!alive() || sequence!==token) return;
        state=null;signature='';
        box.textContent='无法确认连接状态，请刷新后核对。';
        error.textContent='请检查本机 Dashboard 和 Wi-Fi 连接。';
        foot.innerHTML=button('status','刷新');
      } finally {
        if (sequence===token) {
          refreshAt=Date.now()+1600;
          busy=false;
          box.inert=foot.inert=false;
        }
      }
    }
    function click(e) {
      const b=e.target.closest('[data-mobile]');
      if (b) void request(b.dataset.mobile,b.dataset.id);
    }
    box.onchange=e=>{if (e.target.id==='mobile-address') address=e.target.value;};
    box.onclick=foot.onclick=click;
    function dispose() {
      stopped=true;clearInterval(timer);state=null;signature='';
      box.replaceChildren();foot.replaceChildren();
      modal.removeEventListener('close',dispose);
    }
    const timer=setInterval(()=>{
      if (!alive() || !clientLocal(ui.snap)) return dispose();
      if (!state?.running) return;
      render();
      if (!document.hidden && Date.now()>=refreshAt) void request('status');
    },500);
    modal.addEventListener('close',dispose);
    void request('status');
  };
