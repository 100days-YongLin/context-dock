// Display names are separate from the Orca catalog and workspace paths.
export function setTabLabel(state, {key, label}) {
  if (typeof key !== 'string' || !/^(group|project|page):/.test(key) || key.length > 8192) {
    throw Error('无效的项目标识')
  }
  if (typeof label !== 'string' || label.length > 100 || /[\r\n]/.test(label)) {
    throw Error('名称必须为单行，最多 100 个字符')
  }
  state.tabLabels ??= {}
  if (label.trim()) state.tabLabels[key] = label.trim()
  else delete state.tabLabels[key]
  return state
}
