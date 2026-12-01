const { getDaysUntil } = require('./date')

const STATUS_META = {
  overdue: { label: '已过期', className: 'status-overdue' },
  critical: { label: '1天内过期', className: 'status-critical' },
  warning: { label: '3天内过期', className: 'status-warning' },
  soon: { label: '7天内过期', className: 'status-soon' },
  normal: { label: '正常', className: 'status-normal' },
  unknown: { label: '日期待补', className: 'status-normal' },
}

function getExpiryStatus(expireDate) {
  const days = getDaysUntil(expireDate)
  if (!Number.isFinite(days)) {
    return { key: 'unknown', days: null, hint: '未设置有效到期日', badgeText: '日期待补', ...STATUS_META.unknown }
  }
  if (days < 0) {
    const text = `已过期 ${Math.abs(days)} 天`
    return { key: 'overdue', days, hint: text, badgeText: text, ...STATUS_META.overdue }
  }
  const key = days <= 1 ? 'critical' : days <= 3 ? 'warning' : days <= 7 ? 'soon' : 'normal'
  return {
    key,
    days,
    hint: days === 0 ? '今天到期' : `还剩 ${days} 天`,
    badgeText: days === 0 ? '今天到期' : `剩 ${days} 天`,
    ...STATUS_META[key],
  }
}

module.exports = { getExpiryStatus, STATUS_META }
