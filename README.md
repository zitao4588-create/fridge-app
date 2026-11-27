# 冰箱小雷达 · Fridge Radar（微信小程序）

冰箱小雷达是一个**家庭冰箱食材库存管理**微信小程序：记录食材、按 6 个分区存放、跟踪保质期、提醒临期与过期，并支持同住家人共同维护私有库存。

> **当前主线与线上状态（2026-11-26）**：日常开发统一在 `main` 分支（单一根目录源码，`miniprogramRoot: "./"`），前端为纯原生小程序组件（零第三方 npm / 无 TDesign 依赖），数据面接入自有 VPS（`backend/`，Node.js + SQLite，HTTPS `https://fridge.playgamelab.cn/fridge-api/v2`），拍照识别与 AI 能力保持关闭。当前线上版本为 **`2.3.1`**（2026-11-26 17:44:58 发布）；详细现网状态与待办见 [docs/handoff.md](docs/handoff.md)，历史 CloudBase 与未发布 V3 OCR 实现保留在分支 `feat/v3-ocr` 与标签 `v2.3.0-rc.1`。

## 截图

<table>
  <tr>
    <td align="center">
      <img src="docs/screenshots/home-fridge-v2.png" width="220" alt="Fridge inventory home screen" />
      <br /><sub>6 分区库存首页</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/item-form-v2.png" width="220" alt="Add food form with optional quantity" />
      <br /><sub>可选数量与常温分区</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/calendar-overview-v2.png" width="220" alt="Expiry calendar overview" />
      <br /><sub>到期日历 + 开饭雷达</sub>
    </td>
    <td align="center">
      <img src="docs/screenshots/family-sharing-v2.png" width="220" alt="Private family inventory sharing" />
      <br /><sub>私有家庭共享</sub>
    </td>
  </tr>
</table>

> 截图为 v2 系列界面示例，不包含用户账号、邀请口令或库存备注等敏感信息。

## 核心功能

底部三个 Tab：**冰箱（首页）· 日历 · 菜谱**（共 9 条页面路由：8 个主包页 + `pkg-add/item-form` 录入分包）。

**首页**
- 6 个固定分区：冷藏区、冷冻区、门上储物格、果蔬抽屉、变温区、常温储物。
- 每个分区显示「库存 · 临期 · 过期」统计 + 横向食材卡片，支持搜索、点击查看详情 / 编辑 / 删除。
- 可选是否记录数量；记录时仅显示 `×N`，不填写或展示单位。
- 支持详情内快捷「用掉」及长按卡片拖到餐盘消耗（有数量减 1，无数量或减到 0 移出），支持短时撤销。
- 内置 484 条本地食材词库（支持拼音首字母匹配）、最近常加与空冰箱样板批量建库。

**日历**
- 月历视图标记到期日；总库存 / 临期 / 过期统计卡可展开清单。
- **开饭雷达**：基于库存量、品类多样性、临期与过期风险的纯本地评分算法，无云端 AI。

**菜谱与关于**
- 菜谱页维持「菜谱搭配，敬请期待」占位，不提供生成式 AI。
- 收口隐私说明、微信隐私保护指引（`wx.openPrivacyContract`）、功能说明、关于页原生问题反馈（`open-type="feedback"`）及数据管理（二次确认清空）。

**私有家庭共享**
- 一人仅加入一个家庭；通过微信一对一转发一次性邀请码加入，不收集头像、昵称、手机号，无公开社区或信息流。
- 读写均经 VPS 鉴权（`wx.login` 换会话令牌）与 SQLite `BEGIN IMMEDIATE` 事务 + `expectedUpdatedAt` 乐观锁保护。

## 技术栈

- **前端**：微信小程序原生开发（JavaScript / WXML / WXSS），零第三方 npm 运行时依赖，总包约 450 KB。
- **后端**：`backend/`（Node.js ≥ 22 内置 `node:sqlite` + 原生 `node:http`，零外部依赖），经 Caddy 反向代理提供 HTTPS 接口，包含个人库存、家庭共享与每日临期汇总提醒入口（`backend/reminders/daily.cjs`）。
- **品牌与隐私站**：`site/`（纯静态 HTML/CSS，部署于 `https://fridge.playgamelab.cn/`）。

> 公开配置标识：AppID `wx328e2b87665508e7`（非可复用密钥）。Fork 自建时请替换为自己的 AppID、服务端域名及后端环境变量（`FRIDGE_DB`、`PORT`、`SESSION_SECRET`、`WX_APPSECRET`、`EXPIRY_REMINDER_TEMPLATE_ID`）。

## 仓库结构

```text
.
├── app.js / app.json / app.wxss      # 启动入口、页面/分包/Tab 配置、全局样式
├── custom-tab-bar/                   # 自定义底部 TabBar（冰箱/日历/菜谱）
├── pages/                            # 首页、日历、菜谱、家庭、功能说明、隐私、关于、数据管理
├── pkg-add/item-form/                # 分包：添加 / 编辑食材表单
├── services/                         # backendService / itemService / familyService / reminderService
├── utils/                            # constants / date / status / inventory / foodLexicon / mealRadar / visualAssets
├── styles/                           # 全局视觉 tokens
├── images/                           # 本地食材写实图、吉祥物与 TabBar 图标
├── backend/                          # VPS 后端服务（server.cjs / personal.cjs / family / reminders / sqlite-store）
├── scripts/                          # 发布前校验脚本（verify-release.js）
├── tests/                            # 前端与领域单元测试（node:test）
├── site/                             # 静态品牌与公开隐私政策站
├── docs/                             # 活交接、版本验收、合规审计与无障碍文档
└── project.config.json               # 微信开发者工具配置（已忽略非小程序目录）
```

## 本地运行与验证

1. 打开微信开发者工具，直接导入仓库根目录（`miniprogramRoot: "./"`），**无需**执行 `npm install` 或「构建 npm」。
2. 离线全量测试与发布前校验（需 Node.js ≥ 22，无外网/微信调用）：

```bash
npm test
npm run verify:release
```

## 当前线上 `main`（`2.3.1`）边界（个人主体工具类）

- 不做登录页、不收集头像 / 昵称 / 手机号。
- 当前线上 `main`（`2.3.1`）不开放拍照识别 / OCR、条码商品库、生成式 AI、支付 / 会员或公开 UGC；菜谱能力后置到企业主体阶段评估（单件包装日期与名称辅助识别路线 B 在独立分支 `feat/v24-ocr` 推进验证，合入前须通过微信隐私指引与发布门禁核验）。
- `WX_APPSECRET`、`SESSION_SECRET` 等服务端密钥仅保存在服务器受保护环境文件中，严禁写入前端或提交入仓。

## 文档索引

- [AGENTS.md](AGENTS.md)：项目协作边界与交付验收硬规则
- [docs/handoff.md](docs/handoff.md)：当前版本进度、VPS 现网状态与待办
- [docs/V23_DELIVERY.md](docs/V23_DELIVERY.md)：2.3 迁移验收与 15 项问题核对记录
- [docs/WECHAT_MINIPROGRAM_AUDIT.md](docs/WECHAT_MINIPROGRAM_AUDIT.md)：微信小程序提审与合规自查清单
- [docs/a11y-checklist.md](docs/a11y-checklist.md)：无障碍整改清单（WCAG 2.1 AA）
- [docs/handoff-index.md](docs/handoff-index.md)：UI 交付规格
- [CONTRIBUTING.md](CONTRIBUTING.md) · [SECURITY.md](SECURITY.md) · [CHANGELOG.md](CHANGELOG.md)

## Contributing & Security

- 贡献说明见 [CONTRIBUTING.md](CONTRIBUTING.md)；安全问题请按 [SECURITY.md](SECURITY.md) 报告，勿在公开 Issue 披露凭据或越权细节。
- MIT License，详见 [LICENSE](LICENSE)。
