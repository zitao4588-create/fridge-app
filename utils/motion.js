// 关键交互节点的克制触感反馈封装（仅用于起拖、吸附/用掉、校验拦截等关键动作）。
// 视觉过渡的「减少动态效果」降级由 WXSS @media (prefers-reduced-motion: reduce) 负责。

function vibrateShort(type) {
  try {
    if (typeof wx !== 'undefined' && typeof wx.vibrateShort === 'function') {
      wx.vibrateShort({ type, fail() {} })
    }
  } catch (error) {
    // 忽略权限或平台不支持异常
  }
}

function hapticLight() {
  vibrateShort('light')
}

function hapticMedium() {
  vibrateShort('medium')
}

module.exports = {
  hapticLight,
  hapticMedium,
}
