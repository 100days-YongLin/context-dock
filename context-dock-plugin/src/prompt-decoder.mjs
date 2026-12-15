  function extractMessageFiles(raw) {
    const start = raw.lastIndexOf('\n\n【附件文件】\n');
    if (start < 0) return { text: raw, files: [] };
    const files = [];
    for (const line of raw.slice(start).trim().split('\n').slice(1)) {
      const match = line.match(/^- \[附件 (\d+): ([^\]\n]+)\] (\/.+)$/);
      if (!match || Number(match[1]) !== files.length + 1) return { text: raw, files: [] };
      files.push({ name: match[2], path: match[3] });
    }
    return { text: raw.slice(0, start), files };
  }
  function extractMessageImages(raw) {
    const { text: withoutFiles, files } = extractMessageFiles(raw);
    const start=withoutFiles.lastIndexOf('\n\n【附图】\n');
    if (start<0) return {text:withoutFiles,images:[],files};
    const images=[];
    for (const line of withoutFiles.slice(start).trim().split('\n').slice(1)) {
      const match=line.match(/^- \[附图 (\d+): ([^\]\n]+)\] (\/.+)$/);
      if (!match || Number(match[1])!==images.length+1) return {text:withoutFiles,images:[],files};
      images.push({name:match[2],path:match[3]});
    }
    return {text:withoutFiles.slice(0,start),images,files};
  }
  function unpackPrompt(raw) {
    const {text}=extractMessageImages(raw);
    const followUp = text.match(/^【当前节点团队拓扑】\n[\s\S]*?\n\n【(?:当前节点指令|用户指令)】\n([\s\S]*)$/);
    if ((followUp?.[1] ?? text).startsWith('【MindFlow停止指令】')) return '⏹ 已请求停止当前对话';
    if (followUp) return followUp[1];
    const match = text.match(/^(?:【(?:上游\/前序节点接力背景|本节点挂载的输入上下文|当前节点团队拓扑)】\n[\s\S]*?\n)?【当前节点任务：[^\n]+】\n([\s\S]+)\n\n（注：(?:(?:若上下文较多)?可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。|若本地挂载了 context_dock MCP 可调用 get_active_context；完成后可调用 record_task_output 归档结论与产出文件。)(?:节点标识：[^\r\n）]+。)?）$/);
    return match ? extractMessageImages(match[1]).text : text;
  }

export { unpackPrompt }
