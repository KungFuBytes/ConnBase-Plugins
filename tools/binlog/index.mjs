// Binlog positions refer to bytes. A single event may describe several changed rows.
export function run({ text, events }) {
  const query = text.trim().toLowerCase()
  const groups = new Map()
  for (const event of events) {
    const target = [event.database, event.table].filter(Boolean).join('.') || '—'
    const action = event.operation || event.eventType
    if (query && !(target + ' ' + action).toLowerCase().includes(query)) continue
    const key = JSON.stringify([target, action])
    if (!groups.has(key)) groups.set(key, [target, action, 0, 0, event.position, event.endPosition])
    const row = groups.get(key)
    row[2]++
    row[3] += Math.max(0, event.endPosition - event.position)
    row[4] = Math.min(row[4], event.position)
    row[5] = Math.max(row[5], event.endPosition)
  }
  return {
    type: 'table',
    columns: ['对象', '操作或事件类型', '事件数', '字节数', '起始位置', '结束位置'],
    rows: Array.from(groups.values()),
  }
}
