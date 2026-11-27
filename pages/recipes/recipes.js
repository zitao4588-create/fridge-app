Page({
  onShow() {
    if (typeof this.getTabBar === 'function' && this.getTabBar()) {
      this.getTabBar().setData({ selected: 2, hidden: false })
    }
  },

  onShareAppMessage() {
    return {
      title: '冰箱小雷达｜微信里的冰箱食材库存管理小程序',
      path: '/pages/index/index',
      imageUrl: '/images/mascot/fridge-chef.png',
    }
  },

  onShareTimeline() {
    return {
      title: '冰箱小雷达｜微信里的冰箱食材库存管理小程序',
      query: '',
      imageUrl: '/images/mascot/fridge-chef.png',
    }
  },

  handleOpenPrivacyPage() {
    wx.navigateTo({ url: '/pages/privacy/privacy' })
  },

  handleOpenFeatures() {
    wx.navigateTo({ url: '/pages/features/features' })
  },

  handleOpenDataManagement() {
    wx.navigateTo({ url: '/pages/data-management/data-management' })
  },

  handleOpenAbout() {
    wx.navigateTo({ url: '/pages/about/about' })
  },

  handleOpenPrivacy() {
    if (wx.openPrivacyContract) {
      wx.openPrivacyContract({
        fail: () => wx.showToast({ title: '当前暂时无法打开微信官方指引，可直接阅读本页说明', icon: 'none' }),
      })
      return
    }
    wx.showToast({ title: '当前微信版本不支持查看，可直接阅读本页说明', icon: 'none' })
  },
})
