# 冰箱小雷达 · 项目活交接（`docs/handoff.md`）

> 本文件承接短期版本进度、现网核实状态与待办；长期稳态硬边界统一维护在 [AGENTS.md](../AGENTS.md)。
> 最后核实时间：**2026-11-27 01:25（北京时间 GMT+8）**

---

## 1. 已核实线上、审核与工作树基线

| 对象 | 实测状态（区分线上 `main` 与 `feat/v24-ocr` 工作树） | 证据来源 |
| :--- | :--- | :--- |
| **线上小程序版本** | **`2.3.1`** 已正式上线（发布时间 `2026-11-26 17:44:58`，对应 `main` 提交 `12905b6`），审核版本为空，开发版本留存 `2.3.1`（总包 450.1 KB） | WorkBuddy 微信公众平台只读回读 + `.release/2.3.1-开发版上传.log` |
| **VPS 生产 API（`18124`）** | `lighthouse-lab`（`VM-0-3-ubuntu`，Node `v22.23.2`）：`fridge-v23-live.service` 运行中（`127.0.0.1:18124`，`/var/lib/fridge-v23-live/production.sqlite`）；Caddy `https://fridge.playgamelab.cn/fridge-api/v2/*` 指向 `18124`，`/health` 返回 `{"ok":true}`；生产代码位于 `/opt/fridge-v23-prod-612e2de/`（对应线上 `main` `2.3.1`，与本工作树严格隔离） | SSH 只读核验 + HTTPS 实测 + `sha256sum` |
| **VPS 每日提醒定时器** | 已按用户确认创建 `/etc/fridge-v23-production-active` 并启用 `fridge-v23-daily.timer`（`enabled` / `active (waiting)`，下次触发 `2026-11-27 09:00:00 CST`）；启动前已以 `fridge-v23-live` 实测微信 `stable_token` 返回 `HTTP 200 / errcode 0`（默认提前 3 天汇总） | SSH 实操与 `systemctl` / `stable_token` 实测 |
| **隔离审核服务（`18125`）** | `fridge-v23-review`（`127.0.0.1:18125`，Caddy `/fridge-review/v2/*`）当前运行**上一版**审核后端（已开 `OCR_ENABLED=true`，**尚未部署**当前工作树新增的 `backend/` 与共享 `utils/` 变更，故 Phase 2 模拟器实测 `getCapability` 返回 `INVALID_ACTION`）；同机另有 `fridge-migration-review`（`18123`）、`fridge-migration-preview`（`18122`），均与 `18124` 生产库隔离 | `systemctl` + Phase 2 模拟器请求日志 |
| **静态品牌与隐私站** | 线上 `/var/www/fridge-radar-site` 上次同步于 `2026-11-24`（对应 `main`）；本地 `feat/v24-ocr` 工作树已更新 `site/privacy/index.html`（清理 `CloudBase` 并同步腾讯云临时识别不落盘边界），**尚未部署公网** | `sha256sum`（`2026-11-24`）+ 本地 `git diff` |
| **Git 与工作树基线** | `main` 与 `feat/v24-ocr` 当前 `HEAD` 均指向 `12905b6`；本轮浅色 UI/动效收敛、安全加固与路线 B 包装 OCR 改动全部位于 **`feat/v24-ocr` 未提交工作树**，未污染 `main`；历史 CloudBase 与 V3 OCR 归档于 `feat/v3-ocr` 与 `v2.3.0-rc.1` | `git status` / `git branch -a` / `git tag` |
| **工作树门禁快照** | 前序 Phase 2 硬验收实测 `npm test` 94/94、模拟器全链路 34/34 通过；本轮终修合并后须以最新一轮全量 `npm test && npm run verify:release && git diff --check` 输出（含最新包体字节与反向分支拦截实测）为准 | 本机单测 + 模拟器硬验收报告 |

---

## 2. 当前待办与显性阻断项

1. **首轮 09:00 定时提醒实收与连续 7 天观察**
   - `fridge-v23-daily.timer` 已排期于 **`2026-11-27 09:00:00 CST`** 首次自动执行（库内当前 86 名用户有可用订阅余量，旧 CloudBase 自 `2026-08-12` 后无成功发送记录，不存在双发冲突）。
   - **后续动作**：09:00 后查看 `journalctl -u fridge-v23-daily.service` 中的 `expiry_reminder_summary` 统计并核对真机服务通知实收，随后观察连续 7 天业务送达率。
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
