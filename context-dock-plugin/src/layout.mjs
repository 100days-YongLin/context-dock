// Positions are canvas units relative to the automatic tree. Neither action
// can change a node's parent, session, inputs or execution settings.
export function applyLayout(page, change) {
  if (change.reset === true) {
    for (const node of page.nodes) { delete node.offset; delete node.freePosition }
    return
  }
  const node = page.nodes.find(n => n.id === change.nodeId)
  if (!node) throw Error('找不到要移动的任务')
  if (change.siblingId) {
    const target = page.nodes.find(n => n.id === change.siblingId)
    if (!target || (target.parentId || null) !== (node.parentId || null)) {
      throw Error('只能在同一父任务下调整顺序')
    }
    if (node === target) return
    page.nodes.splice(page.nodes.indexOf(node), 1)
    page.nodes.splice(page.nodes.indexOf(target) + (change.after === true ? 1 : 0), 0, node)
    return
  }
  const {x, y} = change
  if (![x,y].every(v => Number.isFinite(v) && Math.abs(v) <= 100000)) throw Error('无效的节点位置')
  if (node.freePosition && page.nodes.filter(n=>n.upstreamIds?.includes(node.id) || n.downstreamIds?.includes(node.id)).length===1) delete node.freePosition
  node.offset = {x:Math.round(x), y:Math.round(y)}
}

// The destination is the final zero-based index, including when moving down.
export function reorderMessageQueue(queue, {itemId, toIndex, dir}) {
  const from = queue.findIndex(item => item.id === itemId)
  if (from < 0 || queue.length < 2) return
  const to = Number.isInteger(toIndex)
    ? Math.max(0, Math.min(queue.length - 1, toIndex))
    : from + (dir === 'up' ? -1 : 1)
  if (to < 0 || to >= queue.length || to === from) return
  const [item] = queue.splice(from, 1)
  queue.splice(to, 0, item)
}
