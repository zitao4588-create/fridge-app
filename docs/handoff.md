# 冰箱小雷达 · 项目活交接（`docs/handoff.md`）

> 本文件承接短期版本进度、现网核实状态与待办；长期稳态硬边界统一维护在 [AGENTS.md](../AGENTS.md)。
> 最后核实时间：**2026-11-27 12:30（北京时间 GMT+8）**

---

## 1. 已核实线上、审核与工作树基线

| 对象 | 实测状态（区分线上 `main` 与 `feat/v24-ocr` 分支） | 证据来源 |
| :--- | :--- | :--- |
| **线上小程序版本** | **`2.3.1`** 已正式上线（发布时间 `2026-11-26 17:44:58`，对应 `main` 提交 `12905b6`），审核版本为空，开发版本留存 `2.3.1`（总包 450.1 KB） | WorkBuddy 微信公众平台只读回读 + `.release/2.3.1-开发版上传.log` |
| **VPS 生产 API（`18124`）** | `lighthouse-lab`（`VM-0-3-ubuntu`，Node `v22.23.2`）：`fridge-v23-live.service` 运行中（`127.0.0.1:18124`，`/var/lib/fridge-v23-live/production.sqlite`）；Caddy `https://fridge.playgamelab.cn/fridge-api/v2/*` 指向 `18124`，`/health` 返回 `{"ok":true}`；生产代码位于 `/opt/fridge-v23-prod-612e2de/`（对应线上 `main` `2.3.1`，`OCR_ENABLED` 未开启，与 `feat/v24-ocr` 严格隔离） | SSH 只读核验 + HTTPS 实测 + `sha256sum` |
| **VPS 每日提醒定时器** | `fridge-v23-daily.timer` 已于 **`2026-11-27 09:00:00 CST`** 完成首轮自动触发：`targets: 17`、`attempted: 7`、**成功发送 `6` 人 / `22` 项食材**（`skippedNoGrant: 10`、`sentUnrecorded: 0`、`recordWriteFailures: 0`、`failedConfig: 0`、`failedTransient: 0`）；另有 1 人命中 `NO_ACTIVE_GRANT`（`refused: 1`，用户拒收/无可用订阅余量）使进程以退出码 1 结束 | `journalctl -u fridge-v23-daily.service`（`2026-11-27 09:00:05`） |
| **隔离审核服务（`18125`）** | `fridge-v23-review`（`127.0.0.1:18125`，Caddy `/fridge-review/v2/*`）已于 `2026-11-27 12:29` **全量同步 `feat/v24-ocr`（`53bf537`）全部 18 文件（13 `backend/` + 5 `utils/`）且本地与远端 SHA-256 18/18 一致**；`/etc/fridge-v23-review.env`（`0600 root:root`）已配 `OCR_INSTANCE_ROLE=review`、`OCR_MONTHLY_LIMIT=150`、`OCR_DAILY_USER_LIMIT=15`、`EXPIRY_REMINDER_TEMPLATE_ID`；真实双库 `verifyDualInstanceOcrConfig` 通过（`mode: single, combinedMonthlyLimit: 150`）；HTTPS 实测 `/health` 返回 `{"ok":true}`、`/ocr getCapability` 返回 `enabled: true, configured: true, dailyRemaining: 15`（0 扣额度，`ocrQuota` 0 行）、`/personal getReminderConfig` 返回真实模板 ID | SSH 18/18 `sha256sum` + `verifyDualInstanceOcrConfig` + HTTPS 实测 |
| **静态品牌与隐私站** | 线上 `/var/www/fridge-radar-site` 上次同步于 `2026-11-24`（对应 `main`）；本地 `feat/v24-ocr` 已更新 `site/privacy/index.html`（清理 `CloudBase` 并同步腾讯云临时识别不落盘边界），**尚未部署公网** | `sha256sum`（`2026-11-24`）+ 本地 `git diff` |
| **Git 与预览包基线** | `main` 保持 `12905b6` 未触碰；`feat/v24-ocr` 已本地提交 `53bf537`（未推远端）；微信开发者工具已生成新预览码 `.release/2.4.0-ocr-53bf537-20261127-1230-真机预览.jpg`，实测总包 **`638.8 KB`**（主包 `555.6 KB` + `/pkg-add/` `83.2 KB`，远低于 2 MB 上限）；历史 CloudBase 与 V3 OCR 归档于 `feat/v3-ocr` 与 `v2.3.0-rc.1` | `git log` + `cli preview`（`islogin: true`） |
| **离线与对抗复核快照** | `npm test` **133/133 通过**、`npm run verify:release` 通过（静态前端 `823,909` B，9 路由 / 29 JS，含 6 项运行时隐私拦截门禁）、`git diff --check` 0 报错、`main`/`unknown` + `ALLOW_PACKAGING_OCR=1` 反向拦截均退出 `1`；GPT-6.2-sol（xhigh）第 9 轮复核确认全部 P0 闭环，R9 后 2 处 P1 微修已补齐单测 | 本机单测 + 模拟器硬验 + GPT-6.2-sol R9 |

---

## 2. 当前待办与显性阻断项

1. **每日 09:00 定时提醒真机实收与连续 7 天观察**
   - 首轮自动触发已于 **`2026-11-27 09:00:00 CST`** 跑通（6 人 / 22 项成功发送，0 漏记、0 配置错）；因 1 名用户 `NO_ACTIVE_GRANT` 触发进程非 0 退出码，后续可评估是否将纯用户级 `NO_ACTIVE_GRANT` 降为告警而非失败退出码，并持续核对手机端服务通知实收与连续 7 天送达率。
2. **`2.3.1` 正式版真机回归待补齐**
   - 线上接口与旧库 2,701 条食材数据迁移一致性已在切量时核对，但手机正式版的完整手操回归（个人库存、家庭共享读写、确认新写入落 VPS、到期提醒实收）仍待验证。
3. **旧 CloudBase 环境到期收口**
   - 原 CloudBase 账期截至 `2026-11-28 23:59:59`（已确认关闭自动续费及超限转按量），线上主流量已切至 `2.3.1` + VPS。
4. **`feat/v24-ocr` 工作树：审核/生产统一部署清单、双库 OCR 额度与月中切换规范、真机终验**
   - **新版 `feat/v24-ocr` 后端完整同步与 SHA-256 校验清单（审核库 `18125` 与未来生产库 `18124` 共用同一份清单）**：
     以下全部文件缺一不可（`backend/ocr/handler.cjs` 启动即加载 `../utils` 或 `../../utils`，缺共享 `utils/` 将直接启动失败），每次部署均须**整套同步并逐文件比对本地与 VPS 的 `sha256sum`**，并在本文件分别记录各环境的部署版本、SHA-256 核对结果与接口验证结果：
     1. **后端目录 `backend/` 全部运行文件**：
        - `backend/server.cjs`
        - `backend/personal.cjs`
        - `backend/inventory.cjs`
        - `backend/sqlite-store.cjs`
        - `backend/family/collections.js`、`backend/family/domain.js`、`backend/family/handler.cjs`
        - `backend/ocr/handler.cjs`、`backend/ocr/tencent-tc3.cjs`
        - `backend/reminders/daily.cjs`、`backend/reminders/domain.js`、`backend/reminders/runner.js`、`backend/reminders/sender.cjs`
     2. **后端启动强依赖的 5 个共享纯函数文件（`utils/`）**：
        - `utils/ocrExtractor.js`
        - `utils/recognitionCandidate.js`
        - `utils/foodLexicon.js`
        - `utils/constants.js`
        - `utils/date.js`
   - **环境复用与部署记录规范**：
     - **审核库部署（`fridge-v23-review`，`127.0.0.1:18125`，`/fridge-review/v2/*`）**：严格按上述同一份「完整同步与 SHA-256 校验清单」整套同步并逐文件核对 `sha256sum`；重启后验证 `/fridge-review/v2/health` 返回 `200` 且真实 `/ocr` `getCapability` 返回完整布尔/数值结构（开启 / 关闭 / 耗尽态），记录审核环境部署提交号与核验结果。
     - **未来生产库切换（`fridge-v23-live`，`127.0.0.1:18124`，`/fridge-api/v2/*`）**：未经用户明确确认严禁触碰 `18124`；未来获准切换生产时，**必须复用上述同一份「完整同步与 SHA-256 校验清单」**整套同步并逐文件比对本地与 VPS `sha256sum`（同时核对 Caddy 上游指向 `18124`、提审切回生产数据一致性与每日提醒定时器状态），重启后验证 `/fridge-api/v2/health` 与 `/ocr` `getCapability`，并单独记录生产环境部署提交号、SHA-256 与验收结果。
   - **双库共用腾讯云 `8168` 免费 OCR 包启动门禁与月中切换核验规范（R3-P0-2）**：
     - 腾讯云免费包上限为 `1,000 次/月`，代码单实例总月限硬钳位为 `<= 850`（预留 150 次安全余量）。
     - `backend/server.cjs` 的 `resolveOcrServerConfig(env)` 已在启动期强制拦截超配，启用 `OCR_ENABLED=true` 时仅允许以下两种合规模式，不满足即直接抛错拒启：
       1. **推荐（共用受保护账本）**：审核库与生产库共同配置独立共享 `OCR_QUOTA_DB`（非空且不等于各自业务库 `FRIDGE_DB`，如 `/var/lib/fridge-v23-shared/ocr-quota.sqlite`，受保护权限），允许月限 `OCR_MONTHLY_LIMIT <= 850`，由 `BEGIN IMMEDIATE` 原子串行扣减；
       2. **独立账本硬角色拆额**：若**未**共用独立 `OCR_QUOTA_DB`，必须显式配置 `OCR_INSTANCE_ROLE`（仅接受 `review` 或 `live`，缺失或非法一律拒启）与显式正整数 `OCR_MONTHLY_LIMIT`：
          - 审核库 `OCR_INSTANCE_ROLE=review`：强制 `OCR_MONTHLY_LIMIT <= 150`；
          - 生产库 `OCR_INSTANCE_ROLE=live`：强制 `OCR_MONTHLY_LIMIT <= 700`；
          （从启动门禁保证两套独立账本并行合计恒 `<= 150 + 700 = 850`；或在生产启用前关闭审核库 `OCR_ENABLED=false`。）
       3. **上线前双实例 env 联合门禁核验**：部署或启用双库 OCR 前，必须将审核库与生产库两份真实 env 文件输入 `backend/server.cjs` 导出的 `verifyDualInstanceOcrConfig(reviewEnv, liveEnv)` 执行联合核验（含 `OCR_QUOTA_DB` 符号链接真实路径校验、防双 `live` 1,400 次及双独立账本 1,700 次绕过），确认通过后再重启服务。
     - **月中切换与账本迁移铁律（核对账本计数，而非接口月剩余）**：
       - 注意：`/ocr` `getCapability` 接口只返回个人当日剩余次数（`dailyRemaining`）与月度耗尽布尔位（`monthlyExhausted`），**不返回月剩余次数**。
       - 若在月中从审核库切换启用生产 OCR 或更换 `OCR_QUOTA_DB` 路径，**严禁直接切换至空表**丢弃本月已用次数与熔断位；必须沿用同一 `OCR_QUOTA_DB` 文件，或在切换前将 SQLite `ocrQuota` 集合（`documents` 表中 `collection = 'ocrQuota'`、`id = 'monthly:YYYY-MM'`）的 `used` 计数与 `exhausted` 熔断位完整迁入目标账本，并直接查询目标 SQLite `ocrQuota` 的 `monthly:YYYY-MM`（`used`、`exhausted`）核对无误后再放流。同时在腾讯云控制台核对免费包到期时间与后付费关闭开关。
   - **微信公众平台隐私指引与公网隐私页同步**：提审前须在微信公众平台将 `Album`、`Camera` 及「单张包装照经本服务内存转发腾讯云文字识别、原图与识别原文均不落盘、须用户确认后才入库」写入最新隐私保护指引并发布；经用户确认后再同步部署更新后的 `site/privacy/index.html`。
   - **真机闭环终验**：确认同步 TAP 手势栈订阅弹窗、首次/拒绝/再授权隐私弹窗（`getPrivacySetting` / `requirePrivacyAuthorize` fail-closed）、真机相机/相册 OCR 与字段级「撤销识别」、弱网切 Tab 与失权清屏、跨设备邀请失效/断网重试、宽窄屏与空冰箱视觉。
5. **微信 AI 后台状态（低优先级）**
   - 截至 `2026-11-24` 核验，`冰箱小雷达-v2-微信 AI 知识库.md` 已发布，但微信 AI 线上状态显示「未生效」（无开发模式代码/评测），暂不影响主流程。

---

## 3. 代码护栏状态

- **已落地于 `feat/v24-ocr` 工作树**：`scripts/verify-release.js` 已补齐：
  - `project.config.json` 忽略清单（`backend`/`docs`/`site`/`geo`/`tests`/`scripts`/`.release`）与 `< 2 MB` 包体门禁；
  - `main` / `master` / `unknown` 目标**无条件**禁止 `chooseMedia` 与 `services/ocrService.js`（不可被任何环境变量绕过，仅明确 `feat/v24-ocr` 放行表单单点 `chooseMedia`）；
  - `services/backendService.js` 缺失/抛错/畸形 `wx.getAccountInfoSync` 及未知 `envVersion` 的零请求阻断沙箱校验；
  - 五处披露文档（含必检的 `site/privacy/index.html`）的「单张 / 腾讯云 / 内存转发 / 原图与原文不保存 / 确认入库」全量一致性校验；
  - `item-form.js` 隐私拦截的**静态顺序 + 沙箱实跑双重门禁**：在 `run()` 中实际调用 `handleOcrScanTap()` 验证缺失 `wx.getPrivacySetting`、回调 `{}`、`getPrivacySetting` `fail` 回调、同步抛错、`needAuthorization: true` 且 `requirePrivacyAuthorize` 失败均保持 `chooseMediaCalls === 0`，以及授权成功时严格按 `['getPrivacySetting', 'requirePrivacyAuthorize', 'chooseMedia']` 顺序调用。
- **待按需立项的可选护栏**：新增只读巡检脚本 `scripts/check-vps-readonly.sh`，复用上述「新版 `feat/v24-ocr` 后端完整同步与 SHA-256 校验清单」，一键只读核对 `/fridge-api/v2/health`、Caddy 上游端口（防误把审核库 `18125` 当生产）、审核与生产两端 `backend/` + 5 个共享 `utils/` 的 `sha256sum`、调用 `verifyDualInstanceOcrConfig(reviewEnv, liveEnv)` 校验 `OCR_QUOTA_DB` / `OCR_INSTANCE_ROLE` / `OCR_MONTHLY_LIMIT` 配置、SQLite `ocrQuota` `monthly:YYYY-MM`（`used` 与 `exhausted`）及 `fridge-v23-daily.timer` 状态。

---

## 4. 关键历史参考

- 2.3 迁移与 15 项问题核对明细：[V23_DELIVERY.md](V23_DELIVERY.md)
- 小程序合规审计清单：[WECHAT_MINIPROGRAM_AUDIT.md](WECHAT_MINIPROGRAM_AUDIT.md)
- 无障碍整改记录：[a11y-checklist.md](a11y-checklist.md)
- 静态品牌站部署说明：[../site/server-deploy-plan.md](../site/server-deploy-plan.md)
