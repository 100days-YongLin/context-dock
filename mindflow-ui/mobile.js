  // The account and LAN gateway have independent lifetimes. Only the local
  // Dashboard owns the login session. Do not retain credentials in UI state.
  function mobileAccountPanel(alive,current) {
    const panel=byId('phone-account'),toggle=byId('phone-account-toggle');
    const content=byId('phone-account-content'),info=byId('phone-account-info');
    const notice=byId('phone-account-notice'),hint=byId('phone-account-hint');
    const action=(op,label,style='')=>`<button type="button" class="icon-pill-btn ${style}" data-cloud="${op}">${label}</button>`;
    const title=()=>current()?activePage().title || '未命名画布':'';
    const privacy='<small>同一账号的手机可在共享范围内查看对话、下发任务和确认审批。内容经 HTTPS 中转，服务器可读取明文。</small>';
    const loginHint='手机登录同一账号，即可跨网连接';
    const remember='<small>本机服务重启后自动连接。暂停后可更改共享范围，退出账号将取消自动连接。</small>';
    const enabled=()=>state?.running || state?.autoConnect;
    let state,busy=false,nextCheck=0,scope='',revision=0;
    const statusText=()=>state?.running && state.online?'已连接':enabled()?'等待连接':'已暂停';
    function clearPassword() {
      const field=content.querySelector('input[type=password]');
      if (field) field.value='';
    }
    const choseAll=()=>!!content.querySelector('input[name=phone-scope][value=all]:checked');
    function scopeDetail(all,canvas) {
      if (!all) return `<strong>${esc(canvas)}</strong><small>仅共享这张画布，切换画布不会改变范围。</small>`;
      return `<strong>全部画布</strong><small>包括此工作区现有和未来新增的画布。${canvas?'手机首选画布为「'+esc(canvas)+'」。':''}</small>`;
    }
    function scopePanel(connectedTitle,pausedAll) {
      if (enabled()) {
        const {allPages,autoConnect,running,online}=state;
        return `<div class="phone-account-scope" data-online="${running && online}">
          <small>${autoConnect?'自动连接的画布':'本次连接的画布'}</small>
          ${scopeDetail(allPages,connectedTitle || (allPages?'':'正在恢复原画布'))}</div>`;
      }
      if (!scope) return '<small>当前未选择画布。请先打开画布再开启自动连接。</small>';
      // A signed-in account without an explicit all-pages grant stays single-page.
      const all=content.querySelector('input[name=phone-scope]')?choseAll():!state.username || state.allPages || pausedAll;
      return `<fieldset class="phone-account-range"><legend>${state.username?'恢复后':'登录或注册后'}自动连接</legend>
        <label><input type="radio" name="phone-scope" value="all" ${all?'checked':''}>全部画布</label>
        <label><input type="radio" name="phone-scope" value="current" ${all?'':'checked'}>当前画布</label>
        </fieldset><div class="phone-account-scope" aria-live="polite">${scopeDetail(all,scope)}</div>`;
    }
    content.onchange=e=>{
      if (e.target.name==='phone-scope' && !enabled()) {
        content.querySelector('.phone-account-scope').innerHTML=scopeDetail(choseAll(),scope);
      }
    };
    function render(pausedAll=false) {
      const {username,running,label,pageId,error,autoConnect,allPages}=state;
      scope=title();
      notice.textContent=error || '';
      const connectedTitle=label || (pageId && ui.snap.pages.find(p=>p.id===pageId)?.title);
      hint.textContent=username?username+' · '+(enabled() && (allPages?'全部画布':connectedTitle) || statusText()):loginHint;
      const target=scopePanel(connectedTitle,pausedAll);
      if (!username) {
        content.innerHTML=`<label>账号名<input class="mf-input" id="phone-account-name" type="text" autocomplete="off"
          autocapitalize="off" spellcheck="false" placeholder="3–32 位英文字母、数字或 _ . -"></label>
          <label>密码<input class="mf-input" id="phone-account-password" type="password" autocomplete="off" placeholder="6–128 个字符，可用纯数字"></label>
          ${target}${scope?privacy+remember:''}
          <div class="phone-account-buttons">${action('cloudRegister',scope?'注册并连接':'注册账号')}${action('cloudLogin',scope?'登录并连接':'登录','primary')}</div>
          <small>本机保持登录，最长 30 天。</small>`;
        return;
      }
      content.innerHTML=`<div class="phone-account-row"><strong>${statusText()}</strong>
        ${action('cloudLogout',enabled()?'断开并退出账号':'退出登录','ghost')}</div>
        ${target}${privacy}
        ${running && !autoConnect?'<small>本次连接在服务重启后结束，暂停再恢复可开启自动连接。</small>':enabled() || scope?remember:''}
        ${enabled()?action('cloudStop','暂停连接','mf-danger-btn'):scope?action('cloudStart','恢复自动连接','primary'):''}`;
    }
    async function request(op) {
      if (busy || info.hidden || !alive() || !clientLocal(ui.snap)) return;
      const auth=op==='cloudLogin' || op==='cloudRegister';
      const input={op};
      if (auth) {
        const user=byId('phone-account-name'),password=byId('phone-account-password');
        if (!user || !password || state?.username) return;
        if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(user.value)) {
          notice.textContent='账号限 3–32 位英文字母、数字、下划线、点或短横线，不区分大小写。';
          user.focus();return;
        }
        const length=[...password.value].length;
        if (length<6 || length>128) {
          notice.textContent='密码需为 6–128 个字符，可用连续数字，首尾空格也计入长度。';
          password.focus();return;
        }
        if (scope!==title()) {
          render();notice.textContent='画布已变化，请重新核对后再登录。';return;
        }
        if (scope) input.pageId=activePage().id;
        input.username=user.value;
        input.password=password.value;
        clearPassword();
      } else if (op==='cloudStart') {
        if (!state?.username || enabled() || !current() || !scope || scope!==title()) {
          render();notice.textContent='画布已变化，请重新核对后再分享。';return;
        }
        input.pageId=activePage().id;
        input.label=scope;
        input.remember=true;
      }
      if (input.pageId && choseAll()) input.allPages=true;
      const polling=op==='cloudStatus' && !!enabled();
      const token=++revision;
      nextCheck=Infinity;
      if (!polling) {
        busy=true;
        content.inert=true;
        notice.textContent='';
        panel.setAttribute('aria-busy','true');
      }
      try {
        const response=callHub('mindflow.mobile',input);
        delete input.password;
        const result=await response;
        if (revision!==token || !alive() || !clientLocal(ui.snap)) return;
        if (typeof result?.username!=='string' || typeof result.running!=='boolean' || typeof result.online!=='boolean')
          throw Error('账号服务不可用');
        const {username,running,online,pageId,label,error}=result;
        const updated={username,running,online,pageId,label,error,autoConnect:result.autoConnect===true,allPages:result.allPages===true};
        if (!polling || JSON.stringify(state)!==JSON.stringify(updated) || notice.textContent!==(error || '')) {
          // Keep the previous selection only for an explicit pause in this dialog.
          const pausedAll=op==='cloudStop' && state?.allPages && state.username===username;
          state=updated;
          render(pausedAll);
        }
      } catch (err) {
        if (revision!==token || !alive()) return;
        if (auth) {
          // Never echo the request, transport error or a rejected credential.
          const known=['无法注册，请检查账号是否已使用','账号已注册','账号或密码错误','当前请求过多，请稍后重试','无法连接账号服务，请检查网络'];
          notice.textContent=known.includes(err.message)?err.message:'未能确认登录，请检查账号和网络，重新打开账号面板核对。';
        } else {
          state=null;
          hint.textContent='分享状态未确认';
          content.innerHTML=action('cloudStatus','重新检查');
          notice.textContent='无法确认账号或分享状态，请检查本机 Dashboard 后刷新。';
        }
      } finally {
        if (revision===token) {
          nextCheck=Date.now()+3500;
          busy=false;
          content.inert=false;
          panel.removeAttribute('aria-busy');
        }
      }
    }
    toggle.onclick=()=>{
      if (busy) return;
      clearPassword();
      revision++;
      info.hidden=!info.hidden;
      toggle.setAttribute('aria-expanded',String(!info.hidden));
      content.replaceChildren();
      notice.textContent='';
      if (!info.hidden) {
        state=null;
        content.textContent='正在检查账号…';
        void request('cloudStatus');
      }
    };
    content.onclick=e=>{
      const b=e.target.closest('[data-cloud]');
      if (b?.isConnected) void request(b.dataset.cloud);
    };
    content.onkeydown=e=>{
      if (e.key!=='Enter' || e.isComposing || e.repeat || !e.target.matches('input.mf-input')) return;
      e.preventDefault();
      if (e.target.id==='phone-account-name') byId('phone-account-password').focus();
      else void request('cloudLogin');
    };
    hint.textContent=loginHint;
    return {
      openDefault() {
        if (!revision && info.hidden) toggle.click();
      },
      tick() {
        if (info.hidden || busy || document.hidden) return;
        if (enabled() && Date.now()>=nextCheck) void request('cloudStatus');
        else if (state?.username && !enabled() && title()!==scope) render();
      },
      dispose() {clearPassword();state=null;content.replaceChildren();}
    };
  }


  // Pairing tickets live only in the open dialog. Opening it never starts discovery.
  byId('mobile-pair-btn').onclick=()=>{
    if (!clientLocal(ui.snap)) return;
    const page=ui.activeOverview?null:activePage();
    const phone=byId('mobile-pair-btn').querySelector('svg').outerHTML;
    const privacy='授权后可查看对话、下发任务和确认审批。';
    openModal(formHead('账号和设备','laptop','当前画布 · '+(page?.title || '未选择'))+
      '<div class="mf-body">'+
      `<section id="phone-account">
        <button type="button" id="phone-account-toggle" aria-expanded="false" aria-controls="phone-account-info">
          ${ICONS.globe}<span><strong>MindFlow 账号</strong><small id="phone-account-hint"></small></span>${ICONS.chevDown}
        </button>
        <div id="phone-account-info" hidden><div id="phone-account-content"></div><small role="alert" id="phone-account-notice"></small></div>
      </section>`+
      '<div id="mobile-pair" class="mf-section">正在检查连接…</div><small role="alert" id="mobile-error"></small></div>'+
      '<footer class="mf-foot" id="mobile-actions"></footer>');
    const box=byId('mobile-pair'),foot=byId('mobile-actions'),error=byId('mobile-error');
    const head=byId('modal-panel').querySelector('.mf-head');
    head.querySelector('.mf-symbol').innerHTML=phone;
    let state,mode='android',address='',signature='',busy=false,stopped=false,refreshAt=0,sequence=0,notice='';
    const alive=()=>!stopped && modal.open && box.isConnected;
    const current=()=>page && !ui.activeOverview && page.id===activePage()?.id;
    const account=mobileAccountPanel(alive,current);
    const time=t=>new Date(t).getTime();
    const remaining=()=>Math.ceil((time(state.expiresAt)-Date.now())/1000);
    const button=(op,label,style='',id='',disabled=false)=>`<button type="button" class="icon-pill-btn ${style}" data-mobile="${op}" data-id="${esc(id)}" ${disabled?'disabled':''}>${label}</button>`;
    const name=value=>`<bdi>${esc(String(value || 'Android').replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,''))}</bdi>`;
    const fingerprint=()=>typeof state.fp==='string' && /^[a-f0-9]{64}$/.test(state.fp)?state.fp.slice(0,12).toUpperCase():'';
    const canApprove=()=>state.pending?.id && /^\d{6}$/.test(state.pending.code) && remaining()>0 &&
      (mode==='web' || !!fingerprint());
    const refresh=`<button type="button" class="mini-tool" data-mobile="status" aria-label="刷新" title="刷新">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 11a9 9 0 0 1 16-5l2 3m0-6v6h-6M21 13a9 9 0 0 1-16 5l-2-3m0 6v-6h6"/></svg></button>`;

    function discoverySwitch(running,available=true) {
      const label=running?'关闭局域网连接并撤销局域网授权':'在受信任的 Wi-Fi 开启局域网发现';
      return `<div class="pair-switch" data-on="${running}"><span>局域网发现${running?'已开启':'已关闭'}</span>
        <button type="button" role="switch" aria-checked="${running}" aria-label="${label}" title="${label}"
          ${available?'data-mobile="'+(running?'stop':'start')+'"':'disabled'}></button></div>`;
    }
    function setup(addresses) {
      const android=mode==='android';
      let body=state.mode?`<div class="pair-modes" role="group" aria-label="连接方式">
        <button type="button" aria-pressed="${android}" data-mobile="android">Android 局域网</button>
        <button type="button" aria-pressed="${!android}" data-mobile="web">网页扫码</button></div>`:'';
      if (notice) body+='<small role="status">'+notice+'</small>';
      if (android) body+=discoverySwitch(false,!!addresses.length);
      if (!addresses.length) return body+'<small>没有可用的局域网地址。请连接受信任的 Wi-Fi 后刷新。</small>';
      if (!addresses.some(a=>a.address===address))
        address=android?'':(addresses.find(a=>/\ben0\b/.test(a.label)) || addresses[0]).address;
      const network=`<label for="mobile-address">本机网络</label><select class="mf-select" id="mobile-address">
        ${android?'<option value="">自动选择 · '+esc(addresses[0].label || addresses[0].address)+'</option>':''}
        ${addresses.map(a=>`<option value="${esc(a.address)}" ${a.address===address?'selected':''}>${esc(a.label?.includes(a.address)?a.label:[a.label,a.address].filter(Boolean).join(' · '))}</option>`).join('')}</select>`;
      if (!android) return body+network;
      return body+'<small>请在同一受信任的 Wi-Fi 下打开手机上的 MindFlow，再开启局域网发现。首次连接需本人核对，授权后 15 分钟内可自动重连。</small>'+
        '<details class="mf-disclosure"><summary>选择网络 · '+(address?'手动':'自动')+'</summary>'+network+button('status','刷新网络')+'</details>';
    }
    function activeAddress() {
      const ip=state.address;
      return state.running && mode==='android' && typeof ip==='string' && state.addresses?.some(a=>a.address===ip) &&
        /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip) &&
        /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split('.').every(n=>Number(n)<256)?ip:'';
    }
    function help() {
      const ip=activeAddress();
      return `<details class="mf-disclosure" id="pair-help"><summary>找不到设备？</summary>
        <small>请保持两端在同一 Wi-Fi，检查局域网权限和访客隔离。如果网络禁止广播，可在手机上用本机 IP 定向查找。</small>
        ${ip?`<div class="pair-section"><code>${esc(ip)}</code>${button('copy-ip','复制 IP')}</div>`:'<small>无法确认当前网络地址，请刷新后重试。</small>'}
        <small>关闭发现会断开所有手机。关闭后可切换网络或改用网页扫码。</small></details>`;
    }
    function confirmation(android) {
      const {pending:{id,code,name:label}}=state;
      if (!(remaining()>0)) return '<small role="status">配对请求已过期，请重新连接。</small>';
      return `<div class="pair-card mobile-check">
        ${android?`<div class="pair-device">${phone}<div><strong>${name(label)}</strong><small>请求连接</small></div></div>`:''}
        ${canApprove()?`<b dir="ltr">${android?String(code).slice(0,3)+' '+String(code).slice(3):code}</b>
          <span>${android?'请与手机核对六位码和证书指纹':'请与手机核对六位码，不一致请拒绝'}</span>
          ${android?`<div class="pair-fp">证书指纹 · 前 12 位 <code>${fingerprint()}</code></div>`:''}`:
          '<span role="alert">无法核对配对信息，请拒绝后重新连接。</span>'}
        <small>${privacy}${android?'有效期 15 分钟。':''}</small>
        <div class="pair-confirm">${button('reject','拒绝','',id)}${button('approve','一致，允许连接','primary',id,!canApprove())}</div></div>`;
    }
    function discovery() {
      const {pending,nearby=[],invite,discoveryError}=state;
      const valid=remaining()>0;
      let body=discoverySwitch(true);
      if (!pending && fingerprint()) body+=`<div class="pair-fp">本机证书指纹 · 前 12 位 <code>${fingerprint()}</code></div>`;
      body+='<div class="pair-section"><strong>附近的手机</strong>'+refresh+'</div>';
      if (pending) body+=confirmation(true);
      if (discoveryError) body+='<small role="alert">'+esc(discoveryError)+'</small>';
      if (!valid && !pending) return body+'<small>发现已到期。连接新手机请关闭后重新开启。</small>';
      const phones=nearby.filter(d=>/^[a-f0-9]{32}$/.test(d.id));
      // Names only affect visual grouping. Approval always targets the pending claim ID.
      const matching=pending && phones.filter(d=>d.name===pending.name);
      const active=pending && (invite || (matching.length===1 && matching[0].id));
      for (const d of phones) {
        if (d.id===active) continue;
        const invited=invite===d.id;
        body+=`<div class="pair-card pair-device">${phone}<strong>${name(d.name)}</strong>
          ${button('invite',invited?'已邀请':'邀请','pair-link',d.id,!!pending || invited || !valid || !fingerprint())}</div>`;
      }
      if (!pending) {
        if (!fingerprint()) body+='<small role="alert">无法核对证书指纹，请关闭后重新开启。</small>';
        else if (!phones.length && !discoveryError) body+='<small>正在寻找手机…请保持手机上的 MindFlow 在前台，并连接同一 Wi-Fi。</small>';
        if (invite) body+='<small role="status">已发出邀请，等待手机请求连接。</small>';
      }
      return body;
    }
    function authorized(devices) {
      if (!devices.length) return '';
      return '<div class="pair-section pair-authorized"><strong>已授权设备</strong></div>'+devices.map(d=>{
        const until=new Date(d.expiresAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'});
        return `<div class="pair-device">${phone}<div><strong>${name(d.label || d.name || '已授权手机')}</strong>
          <small>${esc(until)} 到期</small></div>${button('revoke','撤销','pair-link',d.id)}</div>`;
      }).join('');
    }

    function render() {
      const {running,url,pending,addresses=[],pageId}=state;
      const left=remaining(),same=current() && (!running || pageId===page.id);
      const devices=(state.devices || []).filter(d=>time(d.expiresAt)>Date.now());
      const title=running?ui.snap.pages.find(p=>p.id===pageId)?.title:page?.title;
      const android=mode==='android';
      const next=JSON.stringify([state,mode,title,!!same,left>0,devices.length,notice]);
      if (signature!==next) {
        head.querySelector('small').textContent=(running?'局域网画布':'当前画布')+' · '+(title || '未选择');
        let body='',actions='';
        if (!same) {
          body=running?'连接属于其他画布。请切回该画布，或先关闭连接。':'请先进入要连接的画布。';
          actions=running?button('stop','关闭局域网连接','mf-danger-btn'):button('status','刷新');
        } else if (!running) {
          body=setup(addresses);
          if (!android || !addresses.length) actions=button('status','刷新')+(addresses.length?button('start','在受信任的 Wi-Fi 开启','primary'):'');
        } else if (android) {
          body=discovery();
        } else {
          actions=button('stop','关闭局域网连接','mf-danger-btn');
          if (pending) body=confirmation(false);
          else {
            if (url && left>0) {
              address=new URL(url).hostname;
              body=`<div class="mobile-check"><div class="mobile-qr">${mobileQrSvg(url)}</div>用手机相机扫码<small id="mobile-expiry"></small><small>请连接同一 Wi-Fi。无法访问时检查访客隔离或 VPN。</small></div>`;
              actions+=button('copy','复制连接链接','primary');
            } else body='<small>扫码链接已失效。连接新手机请刷新二维码。</small>';
            if (address || addresses.length===1) actions+=button('start','刷新二维码');
            else body+='<small>请关闭连接并重新选择局域网地址。</small>';
          }
        }
        if (running) body+=authorized(devices);
        if (running && same && android) body+=help();
        if (same && !pending && (!running || !android)) {
          const warning=android?'':(state.warning===''?'':'HTTP 连接未加密。')+'请勿转发链接。';
          body+='<small>'+privacy+warning+'请勿在公共网络开启。</small>';
        }
        const focus=document.activeElement;
        const restore=box.contains(focus) && focus.dataset.mobile;
        const expanded=box.querySelector('details[open]')?.id;
        box.innerHTML=body;
        const details=box.querySelector('details');
        if (details && details.id===expanded && !pending) details.open=true;
        foot.innerHTML=actions;
        if (restore) [...box.querySelectorAll('[data-mobile]')].find(b=>b.dataset.mobile===restore &&
          b.dataset.id===focus.dataset.id)?.focus({preventScroll:true});
        signature=next;
      }
      const expiry=byId('mobile-expiry');
      if (expiry) expiry.textContent=Math.floor(left/60)+' 分 '+left%60+' 秒后失效';
    }
    async function request(op,id) {
      if (!alive() || !clientLocal(ui.snap) || busy==='write' || (busy && op==='status')) return;
      if (op==='android' || op==='web') {
        if (state?.running || !state?.mode || mode===op) return;
        mode=op;address='';notice='';render();return;
      }
      if (op==='copy-ip') {
        const ip=activeAddress();
        if (ip && current() && state.pageId===page.id && byId('pair-help')?.open)
          await copyText(ip,'已复制本机局域网 IP');
        return;
      }
      if (op==='copy') {
        if (mode==='web' && current() && state.pageId===page.id && remaining()>0 && state.url)
          await copyText(state.url,'已复制短时连接链接');
        return;
      }
      if (['start','approve','invite'].includes(op) && (!current() || (state.running && state.pageId!==page.id))) return;
      if (op==='approve' && (!canApprove() || state.pending.id!==id)) return render();
      if (op==='invite' && (mode!=='android' || state.pending || !fingerprint() || !(remaining()>0) ||
        !state.nearby?.some(d=>d.id===id))) return render();
      if (op==='start' && !state.running && !state.addresses?.length) return;
      const token=++sequence;
      const manual=op!=='status';
      busy=manual?'write':'poll';
      if (manual) box.inert=foot.inert=true;
      try {
        const result=await callHub('mindflow.mobile',{op,...(id && {id}),
          ...(op==='start' && {trustedLan:true,pageId:page.id,...(mode==='android' && {mode}),...(address && {address})})});
        if (!alive() || sequence!==token) return;
        if (state?.running && !result.running && !manual) notice='连接已结束。如需继续，请重新开启。';
        else if (manual) notice='';
        if (result.running || !result.mode) mode=result.mode==='android'?'android':'web';
        state=result;
        error.textContent='';
        render();
        // Unscoped legacy gateways open directly on their pairing controls.
        if (token===1 && typeof result.pageId==='string') account.openDefault();
      } catch {
        if (!alive() || sequence!==token) return;
        if (token===1) account.openDefault();
        state=null;signature='';
        box.textContent='无法确认连接状态，请刷新后核对。';
        error.textContent='请检查本机 Dashboard、局域网权限和 Wi-Fi 连接。';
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
      if (b?.isConnected && !b.disabled) void request(b.dataset.mobile,b.dataset.id);
    }
    box.onchange=e=>{
      if (e.target.id!=='mobile-address') return;
      address=e.target.value;
      const summary=e.target.closest('details')?.querySelector('summary');
      if (summary) summary.textContent='选择网络 · '+(address?'手动':'自动');
    };
    box.onclick=foot.onclick=click;
    function dispose() {
      account.dispose();
      stopped=true;clearInterval(timer);state=null;signature='';
      box.replaceChildren();foot.replaceChildren();
      modal.removeEventListener('close',dispose);
    }
    const timer=setInterval(()=>{
      if (!alive() || !clientLocal(ui.snap)) return dispose();
      account.tick();
      if (!state?.running || busy==='write') return;
      render();
      if (!document.hidden && Date.now()>=refreshAt) void request('status');
    },500);
    modal.addEventListener('close',dispose);
    void request('status');
  };
