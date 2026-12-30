  // Only the desktop reader may bypass the Hub. Writes and approvals keep their existing routes.
  function localChatTarget(node) {
    const snap=ui.snap,hub=snap?.hubConfig;
    return !!node?.orcaSessionId && node.runtime==='direct' && !node.planId && !isLegacyCodex(node) &&
      clientLocal(snap) && window.top===window.self && snap.hubMode==='remote-bridged' &&
      hub?.localChatHistory===true && hub.enabled!==false && !!hub.workerId &&
      hub.workerId===(node.sessionHost || node.host);
  }

  async function readInspectorHistory(node,input,previous,current) {
    if (localChatTarget(node) && (ui.hubDisconnected || !needsAnswer(node))) {
      const read=async cursor=>{
        const r=await callHub('mindflow.readLocalChat',{...input,cursor});
        if (!r?.local || r.orcaSessionId!==input.expectedSessionId || r.agent!==node.agent ||
            !Array.isArray(r.entries) || !r.epoch || !current()) return;
        return r;
      };
      let chat;
      try { chat=await read(input.cursor); } catch {}
      if (chat) {
        // A hundred tool events can collapse into one line. Fill the initial viewport with
        // actual messages, without repeatedly loading older pages on every poll.
        if (!input.cursor && (!previous || previous.epoch!==chat.epoch)) {
          for (let i=0;i<3 && chat.cursor && current();i++) {
            if (chat.entries.filter(e=>e.role==='assistant' || e.role==='user').length>=8) break;
            try {
              const older=await read(chat.cursor);
              if (!older?.entries.length || older.epoch!==chat.epoch) break;
              chat=mergeHistory(chat,older,true);
            } catch { break; }
          }
        }
        return chat;
      }
    }
    if (!current() || ui.hubDisconnected || ui.snap?.remoteUnavailable) throw Error('连接中断，等待恢复');
    return callHub('mindflow.readChat',input);
  }
