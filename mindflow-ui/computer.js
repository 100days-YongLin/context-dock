  // This action prepares a visible draft only. It never changes the executor.
  const computerPrefix='【使用 Orca 电脑操控】';
  const computerInstruction='请使用 orca-computer-use 技能和 orca computer 处理本轮明确的界面操作，遇拒绝停止。';
  const computerDrafts=new Map();
  let computerProbe=0;

  function computerLocal(node) {
    const snap=ui.snap;
    if (!node || node.kind==='resource' || node.planId || ui.hubDisconnected || snap?.remoteUnavailable ||
        isOrcaFrame || location.protocol!=='http:' || !['127.0.0.1','localhost'].includes(location.hostname)) return false;
    const local=snap?.hubMode==='local'?'local':snap?.hubMode==='remote-bridged' && snap.hubConfig?.enabled && snap.hubConfig.workerId;
    if (!local || node.liveState==='offline' || snap.catalog?.hosts?.find(h=>h.id===local)?.online===false) return false;
    if ([node.sessionHost,node.launchedHost].some(h=>h && !['auto','local',local].includes(h))) return false;
    const owner=node.sessionHost || node.launchedHost;
    const target=relayTargetHost(node);
    // An unbound, auto-routed Hub task may be picked up by a different worker.
    if (snap.hubMode==='remote-bridged') return target===local && (!node.orcaSessionId || owner===local);
    return !target || ['auto','local'].includes(target);
  }

  function computerKey(page,node) {
    return JSON.stringify([draftKey(node.id,'chat'),page.id,node.id,node.orcaSessionId,node.agent,
      node.sessionHost,node.launchedHost,relayTargetHost(node),ui.snap.hubMode,ui.snap.hubConfig?.workerId]);
  }

  function computerButton(page,node) {
    if (!computerLocal(node)) return '';
    return '<button type="button" class="mini-tool computer-choice" data-action="use-computer" data-computer-key="'+
      esc(computerKey(page,node))+'" title="先检查本机 Orca 服务和权限，仅在输入框加入说明，不会发送">用 Orca 电脑操控</button>';
  }

  function syncComputerNote(page,node) {
    const note=byId('computer-note');
    const key=computerLocal(node)?computerKey(page,node):'';
    if (note.dataset.key!==key) {
      computerProbe++;
      note.hidden=true;
      note.textContent='';
      note.dataset.key=key;
    }
  }

  function computerPermissions(status) {
    const label=value=>({unknown:'未知',granted:'已授权',denied:'已拒绝',restricted:'受限',unsupported:'不支持'})[value] || value || '未知';
    return [status.ready===true?'工具可选':'工具不可用',status.reason,
      '辅助功能 '+label(status.accessibility),'截屏 '+label(status.screenshots)].filter(Boolean).join(' · ');
  }

  async function prepareComputerDraft(button) {
    const note=byId('computer-note'),key=button.dataset.computerKey;
    if (button.disabled) return;
    const probe=++computerProbe;
    const current=()=>{
      const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
      return probe===computerProbe && ui.inspectorOpen && button.isConnected && computerLocal(node) && computerKey(page,node)===key &&
        composer.dataset.key===draftKey(node.id,'chat') && note.dataset.key===key && node;
    };
    const source=current();
    if (!source) return;
    const target={sessionId:source.orcaSessionId || '',
      host:ui.snap.hubMode==='remote-bridged'?ui.snap.hubConfig.workerId:'local'};
    const original=composer.value;
    const previous=computerDrafts.get(composer.dataset.key);
    if (original.trimStart().startsWith(computerPrefix) && previous && previous.key!==key) {
      return showToast('此草稿属于之前的会话。请移除旧前缀，核对要求后重新选择。');
    }
    computerDrafts.delete(composer.dataset.key);
    button.disabled=true;
    note.hidden=false;
    const native=source.agent==='codex-native';
    const hint=native?'\nCodex CLI 可能受只读沙箱限制。需要操控窗口时，建议新建本机 Orca 托管的 Codex 节点。'+
      '点画布左下角「＋ 新建」，「执行模式」选 Orca，「运行设备」选本机，「AI 模型」选「Codex · OpenAI」组下的模型，再点「仅创建」。':'';
    const showStatus=message=>{note.textContent=message+hint;};
    showStatus('正在检查本机 Orca 服务和权限…');
    try {
      const status=await callHub('mindflow.computerStatus',{});
      const node=current();
      if (!node) return;
      if (composer.value!==original) {
        showStatus('检查期间草稿已变化，未插入说明。请核对后重新选择。');
        return;
      }
      const permissions=computerPermissions(status);
      if (status.ready!==true) return showStatus(permissions);
      const mode=native?'当前仍由 Codex CLI 执行。':'当前为 Orca 托管。';
      showStatus(permissions+'。'+mode+'请填写本次要求，核对后手动发送。');
      if (original.trimStart().startsWith(computerPrefix)) {
        const at=original.indexOf(computerPrefix)+computerPrefix.length;
        if (!original.slice(at).trimStart().startsWith(computerInstruction)) {
          composer.setRangeText('\n'+computerInstruction+'\n',at,at,'preserve');
        }
      } else {
        composer.setRangeText(computerPrefix+'\n'+computerInstruction+'\n',0,0,'preserve');
      }
      computerDrafts.set(composer.dataset.key,{key,target});
      composer.oninput();
      composer.focus();
      composer.setSelectionRange(composer.value.length,composer.value.length);
    } catch (error) {
      if (current()) showStatus('本机 Orca 检查失败，未发送。'+(error.message || '请稍后重试'));
    } finally {
      button.disabled=false;
    }
  }

  function withoutComputerQuotes(value) {
    return value.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g,'')
      .replace(/^\s*[>＞].*$|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gm,'');
  }

  function checkComputerDraft(page,node,text) {
    if (!computerLocal(node) || computerDrafts.get(composer.dataset.key)?.key!==computerKey(page,node)) {
      showToast('本机目标或会话已变化，请重新点「用 Orca 电脑操控」核对。');
      return false;
    }
    if (sessionRelay(node) || ['working','waiting','blocked'].includes(node.liveState) || node.messageQueue?.length || node.hasPendingQuestion ||
        ui.busyNodes.has(node.id) || pendingNodeEdits.has(node.id) || pendingNodeCreates.has(node.id)) {
      showToast('电脑操控不排队或切换会话，请等待当前任务结束并核对执行配置。');
      return false;
    }
    const request=withoutComputerQuotes(text.slice(computerPrefix.length).replaceAll(computerInstruction,''))
      .replace(/^\s*(?:【|引用[：:]).*$|`[^`\n]*`/gm,'');
    if (!/[\p{L}\p{N}]/u.test(request)) {
      showToast('请先填写本次要执行的界面操作。');
      return false;
    }
    return computerDrafts.get(composer.dataset.key).target;
  }

  function computerBlocked(chat) {
    const entries=chat.entries || [];
    const index=entries.findLastIndex(e=>e.role==='user');
    if (index<0 && chat.state!=='failed') return false;
    const diagnostic=/browser[ _-]+access[ _-]+host[ _-]+(?:is[ _-]+)?unavailable|computer[ _-]+use[ _-]+was[ _-]+not[ _-]+approved/i;
    const browser='(?:Chrome|Safari|浏览器|电脑操控|电脑操作|Computer Use)';
    const denied='(?:(?:未|没(?:有)?)(?:能|被)?(?:获得?|得到)?(?:授权|批准|允许|许可|权限|连接)|拒绝(?:访问|授权)|'+
      '无权(?:访问|控制)|不允许(?:控制|访问)|权限(?:不足|被拒绝)|不可用|无法(?:访问|连接|控制|操控|操作)|连接失败)';
    const blocked=new RegExp(browser+'.{0,22}?'+denied+'|(?:无法|不能|没法|未获授权|没有权限|无权|未被授权|未能).{0,12}?(?:控制|操控|操作|连接|访问|打开).{0,8}?'+browser,'i');
    const recovered=/(?:已(?:经)?|现已|现在|目前|成功)\s*(?:恢复|可(?:以)?(?:正常)?(?:用|连接|控制|操作|访问|打开)|获(?:得)?授权|连接成功|成功(?:连接|控制|打开)|正常(?:访问|操作|连接))|(?:问题|故障|限制)已解决|(?:access|connection) (?:is )?(?:restored|available)/i;
    function matches(value) {
      if (typeof value!=='string') return false;
      // Inline code frequently contains the actual diagnostic. Ignore quoted examples and fenced transcripts.
      const plain=withoutComputerQuotes(value).replaceAll('`','');
      const sentences=plain.split(/[。！？\n；]/).filter(s=>!/(?:引用|示例|例如|原文|假如|如果|此前|之前|上次|上一轮|曾经|历史报错|你提到|你说的|假设)/.test(s));
      return sentences.some(s=>diagnostic.test(s) || blocked.test(s)) && !sentences.some(s=>recovered.test(s));
    }
    const last=entries.slice(index+1).findLast(e=>e.role==='assistant' || e.kind==='error' || e.kind==='tool' && (e.detail || e.summary || e.text));
    return [last?.text,last?.content,last?.summary,last?.detail,chat.state==='failed' && chat.lastError].some(matches);
  }
