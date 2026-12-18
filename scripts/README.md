# 油价数据实时更新说明

## 更新链路（2026-12-17 起全自动）

```
GitHub Actions（工作日 08:00–23:30 北京时间，每 30 分钟）
  ├ 新浪外盘期货日线 CL / OIL（当日收盘价）  ─┐
  ├ 新浪外盘实时报价 hf_CL / hf_OIL          ─┤
  ├ 公开汇率 open.er-api.com                  ─┤
  └ 与云端最新一条比对，有变化才追加写入       ─┴─▶ 云端 market_quote（只追加）
  └ 每日 08:30 单独同步历史日线（近 3 年）    ────▶ 云端 quote_history（只追加）
                                                     │
小程序打开 / 下拉刷新 ── 读最新行情 + 历史序列 ──────┘
                        ↓
        utils/data.js 组装快照 → utils/oil.js 计算 → 四页展示
```

**CI 直接写云端，无需人工导入 SQL。** 实测确认：云端 REST 数据面 `/.cloud/database/rest` 允许用公开的 `publishableKey`（请求头 `x-wb-webapp-access-key`）做匿名 `INSERT`；为此新建了只追加的 `market_quote` 表，`anon` 仅被授予 `SELECT` / `INSERT`（**没有** `UPDATE` / `DELETE`），且 INSERT 策略带 `WITH CHECK` 约束（截至日合理、变化率在 ±100% 内、来源非空），降低被灌脏数据的风险。前端另做有效期与范围校验才采用数据。

`cycle_status` 保留为**链路中断时的兜底基线**；行情表读取失败或最新记录超过 48 小时，前端自动回退它。

## 一、数据源与为什么换源

| 角色 | 数据源 | 新鲜度 | 用途 |
|---|---|---|---|
| 主源 | 新浪财经外盘期货日线收盘价 `Brent OIL` / `WTI CL` | 当日更新 | 变化率测算 |
| 实时展示 | 新浪外盘实时报价 `hf_CL` / `hf_OIL` | 分钟级 | 界面「实时参考价」，**不参与均价测算** |
| 校验 | EIA API v2 现货日价 `RBRTE` / `RWTC` | 实测滞后约 8 天 | 仅后台交叉校验日志 |
| 汇率 | `open.er-api.com` | 当日 | `fx_rate.sql` 备份 |
| 挂牌价 | 省级发改委公告 | 按公告 | 人工维护，不自动生成 |
| 历史日线 | 新浪外盘期货日线（同一接口全量返回） | CL 自 1996、OIL 自 2016；已导入近 3 年 | `quote_history` 真实历史，首页折线 |

EIA 现货是交易日收盘后整理的官方评估价，FRED 的 `DCOILBRENTEU` / `DCOILWTICO` 与它同源同值，换平台无法改善滞后。内核用的是**变化率**而非绝对价位，改用当日双品种期货收盘价同样可算且及时得多；代价是期货价 ≠ 发改委「一揽子原油平均价格」，所以所有测算必须标注为**代理估算**并给出行情截至日、更新时间。

计算口径：由 `NEXT_ADJUST_DATE` 往前推 10 个工作日得到本轮起始日，取「本轮已过 N 个工作日均价」对比「上轮同长度 N 个工作日均价」，两个品种各自算变化率后按权重合成，再走 `Δ = k × r × 100 + 未调余额`。工作日仅排除周末，不排除法定节假日，属近似口径。

**今日预估（2026-12-18 起）**：当日正式收盘价尚未产生时，用实时报价 `hf_CL` / `hf_OIL` 替换「今天」这一条日线收盘价后参与本轮均价，历史日线与上轮均价一律不动；标记 `today_estimate=true` 与 `estimate_at` 写入 `market_quote`，页面显示「今日收盘价暂用实时价预估，收盘后由正式日线替换」。仅在「今天是本轮工作日且实时价有效」时启用。注意新浪日线本身已含当日进行中 K 线，替换带来的增量通常很小（实测变化率差 <0.01 个百分点），真正的价值是口径统一与盘中滚动更新，而非幅度突变。

## 二、`market_quote` 表与安全约束

| 项 | 说明 |
|---|---|
| 写入方式 | 匿名 REST `POST /.cloud/database/rest/market_quote`，头 `x-wb-webapp-access-key` |
| 权限 | `anon` / `authenticated`：`SELECT` + `INSERT`；**无** `UPDATE` / `DELETE` |
| RLS | `mq_select USING(true)`；`mq_insert WITH CHECK(as_of >= 2026-01-01 AND as_of <= current_date+1 AND change_rate BETWEEN -1 AND 1 AND length(source) BETWEEN 1 AND 120)` |
| 幂等 | 脚本先查最新一条：窗口/变化率/窗口日/k 未变且距上次 <20 分钟则跳过；无变动时最多 6 小时写一条心跳，避免表无限膨胀 |
| 前端校验 | 最新记录须在 48 小时内、截至日不晚于明天、变化率绝对值 ≤1，否则回退 `cycle_status` |

主要字段：`as_of`、`fetched_at`、`source`、`change_rate`、`r_brent` / `r_wti`、`day_index` / `total_days` / `next_date`、`*_mean_cur` / `*_mean_prev`（窗口均价）、`brent_live` / `wti_live`（实时参考价）、`today_estimate`（今日价是否用实时价预估）、`estimate_at`（预估时刻）、`quote_lag_days`、`collected_at`。

**风险提示**：`publishableKey` 是前端可公开的密钥（在 `utils/cloud.js` 中），因此理论上任何人都能向 `market_quote` 追加记录。上述 RLS 约束 + 前端有效期校验 + 只取最新一条，把影响限制在「最多一条可疑行情」；若发现异常，可在会话中让助手用管理工具删除最新记录。不要给这张表加 `UPDATE` / `DELETE` 权限。

## 三、EIA 密钥（可选）

主源不需要任何密钥。`EIA_API_KEY` 只用于后台交叉校验日志，**不参与测算、不写入产品数据**：

1. 注册 <https://www.eia.gov/opendata/register.php>，`sector` 个人选 `Private citizen`；用途可填 `Cross-check of crude oil spot prices for a personal fuel-price mini program. Daily batch only.`
2. 密钥只放服务端：CI 用 `Settings → Secrets and variables → Actions` 的 secret `EIA_API_KEY`。**不要写进小程序前端、不要提交到 git、不要发到公开渠道**。
3. 不配置也能正常运行，脚本会跳过校验。

EIA 条款要求署名、不得暗示背书、不得修改数据后仍称 EIA 来源。本小程序展示的行情并非 EIA 数据，因此**产品内不署 EIA 名**；个人页仅说明 EIA 用于后台校验。EIA 官网 "Daily Prices" 页的收盘价来自 CME/Refinitiv 授权转载，只可做内部比对，不要再分发。

## 四、启用定时任务

`.github/workflows/update-oil-data.yml` 已配置：工作日北京时间 08:00–23:30（UTC 00:00–15:30）每 30 分钟运行，也可在 Actions 页手动触发。运行 `node scripts/update-oil-data.js --push`，采集后自动写云端。

在仓库 `Settings → Secrets and variables → Actions` 设置：

| 类型 | 名称 | 是否必填 | 说明 |
|---|---|---|---|
| Variable | `NEXT_ADJUST_DATE` | **必填** | 发改委公布的下一轮调价窗口日，如 `2026-12-24`；窗口过后必须手动更新，否则脚本报错 |
| Secret | `CLOUD_PUBLISHABLE_KEY` | 可选 | 公开访问密钥（非机密）；未设置时脚本使用前端同源的内置值 |
| Secret | `EIA_API_KEY` | 可选 | 仅交叉校验 |
| Variable | `K_SENSITIVITY` | 可选 | 期货口径 k 校准值，默认 55（2026 全年真实调价反推） |
| Variable | `WEIGHT_BRENT` | 可选 | Brent 权重，默认 0.5 |

小程序侧：`utils/data.js` 缓存 TTL 为 5 分钟，四个页面均支持**下拉刷新**（强制回源），首页与测算页显示「更新于 MM/DD HH:MM」和实时参考价。挂牌价仍须按省级发改委公告人工维护（12-10 第 24 次调价搁浅未调，现行价仍为 11-26 24 时起执行的价格）。

## 五、离线备份与人工兜底

脚本仍生成 SQL 产物作为离线备份 / 云端直写失败时的人工兜底，**正常流程不需要导入**：

| 文件 | 内容 | 说明 |
|---|---|---|
| `cycle_status.sql` | 双品种加权变化率、本轮工作日进度、行情截至日与来源 | 仅在链路中断时让助手导入 |
| `fx_rate.sql` | 最新 CNY/USD 汇率 | 可直接导入 |

**不再生成 `price_snapshot_template.sql`**：曾经的 31 省占位示例价有误导入、污染真实挂牌价的风险，已移除。

## 六、国际油价历史同步（`update-quote-history.js`）

历史与实时来自**同一个新浪日线接口**——该接口一次返回全部历史（实测 CL 7,693 条自 1996-12-18、OIL 2,588 条自 2016-12-19），脚本默认只导入近 3 年，页面最多展示近 1 年（250 个交易日）。

| 项 | 说明 |
|---|---|
| 目标表 | `quote_history`：`(symbol, price_date)` 唯一，`anon` 仅 `SELECT` / `INSERT` |
| RLS | `qh_select USING(true)`；`qh_insert WITH CHECK(symbol IN ('CL','OIL') AND price_date 在 1990~明天 AND 0<close<500 AND source 非空)` |
| 幂等 | 先分页查云端已有 `(symbol, price_date)`，只插缺失记录；重复跑不会 409（PostgREST 的 `ignore-duplicates` 在本网关不可用） |
| 批次 | 每批 400 条 REST `POST`，实测 1,550 条约数秒完成 |
| 前端 | `utils/data.js` 的 `getQuoteHistory()` 独立缓存 30 分钟；首页可切 Brent/WTI 与 7/30/90 天、1 年折线，均为**真实日线**，非演示走势 |

```bash
node scripts/update-quote-history.js            # 增量：近 3 年，只补缺失
node scripts/update-quote-history.js --full     # 全量：CL 自 1996、OIL 自 2016
node scripts/update-quote-history.js --dry-run  # 只统计，不写云端
HISTORY_YEARS=5 node scripts/update-quote-history.js  # 自定义回溯年数
```

CI 中该脚本在每个工作日 UTC 00:30（北京 08:30）那一档运行一次，其余 30 分钟档跳过。

**注意**：国内挂牌价历史（`price_history`）目前仍是 30 天按比例生成的演示序列，界面已标「演示走势」；真实国内历史须靠每次公告后录入挂牌价逐轮积累，不能与国际油价历史混为一谈。

## 七、k 的校准口径

**当前 k=55**：用 2026 全年 24 轮真实调价公告（汽油元/吨）与本脚本同一套 10 工作日算法算出的加权变化率配对反推，过原点回归均值 50.4、中位数 55.9，市场主流预估折算区间 52~79；取 55 作量级修正。旧值 125 源于「业界 100~150 元/吨每 1%」的错误经验，会把跌幅放大约一倍（同 −5.277% 变化率下 125→−660 元/吨，55→−290 元/吨），已弃用。

**k 不是严格常数**：21 个有效样本的隐含 k 从约 25 到 128 波动，因发改委有 40/130 美元调控、一揽子品种权重不公开、吨价随油价绝对水平变化。故 55 只是量级修正，不是精确解；更稳妥的做法是每次窗口公布后，用真实调价幅度滚动回归、持续校准 k。可用 `K_SENSITIVITY` 环境变量覆盖而无需改代码。同理 `WEIGHT_BRENT` 当前 0.5/0.5 为中性假设，也应由历史回归确定。所有结果始终按「估算」展示，以官方公告为准。

## 八、本地手动运行

```bash
NEXT_ADJUST_DATE=2026-12-24 node scripts/update-oil-data.js --push   # 采集并直写云端
NEXT_ADJUST_DATE=2026-12-24 node scripts/update-oil-data.js           # 只生成 SQL，不写云端
NEXT_ADJUST_DATE=2026-12-24 node scripts/update-oil-data.js --demo    # 内置演示序列（不推送）
```

生成物在 `scripts/output/`。脚本只持有公开的 `publishableKey`，不持有数据库管理凭据。
