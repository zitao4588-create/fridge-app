# 冰箱小雷达（fridge-app）项目协作与验收规则

微信小程序「冰箱小雷达」（AppID `wx328e2b87665508e7`）单根源码仓（`main`，`miniprogramRoot: "./"`，9 条路由），含纯原生前端、VPS 后端（`backend/`）与静态品牌站（`site/`）。CloudBase 与 V3 OCR 仅归档于 `feat/v3-ocr` 分支及 `v2.3.0-rc.1` 标签；禁读写 `../fridge-radar-promo` 及 VPS 非 `fridge-*` 服务/Caddy 站点块。少用未解释术语，改代码前先说明文件与原因。

## 1. 本机与平台硬边界
- **零第三方依赖**：前端纯原生 WXML/WXSS/JS（无 npm / TDesign / `wx.cloud`）；`backend/` 仅用 Node ≥ 22 内置 `node:sqlite` 与标准库（Mac 与 `lighthouse-lab` 已实测）。
- **微信 CLI 退出码陷阱**：`/Applications/wechatwebdevtools.app/Contents/MacOS/cli` 登录过期（code 10）时退出码仍可为 `0`，须校验返回 JSON（`login: true`）与真实包体/二维码产物。
- **后台与真机边界**：`mp.weixin.qq.com` 禁自动化绕过，只读核验走 WorkBuddy 或人工截图；Mac iPhone 镜像偶发 WebView 点击失灵，真机复现前勿据此改代码；临时 `miniprogram-automator` 只放 `/private/tmp/`，不入 `package.json`；重打预览码须换新文件名防缓存。
- **VPS 双库隔离与提审铁律**：`lighthouse-lab` 并跑审核库（`fridge-v23-review`，`18125`）与生产库（`fridge-v23-live`，`18124`，`/var/lib/fridge-v23-live/production.sqlite`）。提审期若 `/fridge-api/v2/*` 指审核库，提审必选「审核通过后暂不发布（手动发布）」，切回生产并比对数据后再发布；禁测试流量写生产库。

## 2. 业务合规与前端质量硬门槛
- **个人主体红线（工具-日历）**：`main` 禁拍照/相册/OCR、条码、生成式 AI、支付会员、登录页、头像/昵称/手机号与公开 UGC；菜谱页维持占位；反馈仅留 `open-type="feedback"`（未确认值守前不加 `open-type="contact"`）。
- **分享与隐私**：`pages/index`、`pages/calendar` 禁声明 `onShareTimeline`（朋友圈单页无登录态）；好友转发不带库存参数；禁向客户端返回或在客户端落盘 `_openid`、`parseRawText`、`imageCaptureId`（服务端 SQLite 既有 `_openid` 仅作现网 2,701 条存量与内部归属查询列，响应与撤销快照均须剥离 `parseRawText`/`imageCaptureId` 且不向客户端暴露 `_openid`）。
- **并发与权限清屏**：读写须走 `expectedUpdatedAt` 乐观锁与 SQLite `BEGIN IMMEDIATE` 事务；家庭权限失效或无法确认（`NOT_IN_FAMILY`/`FAMILY_UNAVAILABLE`/超时）立即清屏，禁留过期快照；清空库存保二次确认。
- **克制迭代与样式避坑**：未获要求不叠加多余功能（如深色模式、多冰箱 DIY、本地菜谱）；小按钮用 `<view>` 防原生 `<button>` 撑宽；`custom-tab-bar` 样式域独立不继承 `page` 变量；禁 `transition: all`，拖拽用 `translate3d`；包体严控 2 MB 内，`project.config.json` 持续忽略 `backend/`、`docs/`、`site/`、`geo/`、`tests/`、`scripts/`、`.release/`。

## 3. 配置隔离、提醒与安全防线
- **密钥零入仓（区分公开模板标识）**：`WX_APPSECRET`、`SESSION_SECRET` 及腾讯云 OCR 密钥仅存 VPS `/etc/fridge-v23-live.env`（`UMask=0077`），禁入仓、前端或文档；`EXPIRY_REMINDER_TEMPLATE_ID` 为可经服务端环境变量覆写的公开微信订阅模板标识，不属于密钥。
- **每日提醒闸门**：`backend/reminders/daily.cjs` 由 `fridge-v23-daily.timer`（09:00 `Asia/Shanghai`）触发并受 `ConditionPathExists=/etc/fridge-v23-production-active` 保护；未经确认禁开生产群发或手工全量触发。

## 4. 交付验收与活文档同步
- **离线门禁**：提交/预览/上传前必过 `npm test && npm run verify:release` 与 `git diff --check`；改 `backend/` 须核本地与 VPS SHA-256 一致。
- **实感终验**：UI/交互改动须经开发者工具模拟器（Console 0 报错、看截图）与真机闭环；严分「本地通过 / 开发版上传 / 已提审 / 已发布 / 真机回归」，禁拿单测冒充上线。
- **活文档分工**：版本进度、VPS 现网状态与待办记入 [docs/handoff.md](docs/handoff.md)（历史复盘见 [docs/V23_DELIVERY.md](docs/V23_DELIVERY.md)）；架构或运行方式变更同轮更新 [README.md](README.md)。
