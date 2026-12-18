/**
 * 油价数据更新脚本（本地 / CI 定时运行，非小程序云函数）
 *
 * 数据源策略（2026-12-17 起「实时链路」）：
 *   主源  新浪财经外盘期货日线收盘价 Brent OIL / WTI CL —— 当日更新，用于测算
 *   实时  新浪外盘实时报价 hf_CL / hf_OIL —— 仅展示参考，绝不进入 10 日均价
 *   校验  EIA API v2 现货日价 RBRTE / RWTC —— 官方但滞后数日，仅交叉校验，不进入测算
 *   挂牌价与汇率不在此脚本处理范围：省级挂牌价须人工按公告录入，汇率另取公开源
 *
 * 更新链路（--push，CI 默认启用，无需人工导入）：
 *   采集 → 与云端 market_quote 最新一条比对（幂等）→ 匿名 REST INSERT → 小程序读最新一条
 *   market_quote 为只追加表：anon 仅可 SELECT / INSERT，不能 UPDATE / DELETE，
 *   且有 WITH CHECK 约束（截至日合理、变化率在 ±100% 内、来源非空），降低被灌脏数据的风险。
 *
 * 生成物（离线备份 / 人工兜底，非必需）：
 *   output/cycle_status.sql  双品种加权变化率 + 本轮工作日进度 + 数据截至日
 *   output/fx_rate.sql       汇率
 * 不再生成 price_snapshot_template.sql：占位示例价曾被误当作真实挂牌价，风险大于便利。
 *
 * 用法：
 *   NEXT_ADJUST_DATE=2026-12-24 node scripts/update-oil-data.js --push
 *   EIA_API_KEY=...                可选，仅用于交叉校验日志
 *   CLOUD_PUBLISHABLE_KEY=...      可选，默认使用前端同源的公开密钥（非机密）
 *   node scripts/update-oil-data.js --demo   用内置演示序列跑通流程（不推送）
 *
 * 脚本只持有公开的 publishableKey，不持有数据库管理凭据。
 */

const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'output');
const EIA_KEY = process.env.EIA_API_KEY || '';
const DEMO = process.argv.includes('--demo');
const PUSH = process.argv.includes('--push') && !DEMO;

// k 目前沿用现货口径的历史回归值；换到期货口径后应重新回归校准，可用环境变量覆盖
const K = Number(process.env.K_SENSITIVITY || 55); // 2026 全年真实调价反推；旧值 125 使跌幅翻倍
const WEIGHT_BRENT = Number(process.env.WEIGHT_BRENT || 0.5);
const TOTAL_DAYS = 10;

const FUTURES = { brent: 'OIL', wti: 'CL' };   // 新浪外盘期货代码
const EIA_SERIES = { brent: 'RBRTE', wti: 'RWTC' };
const QUOTE_SOURCE = '新浪财经外盘期货日线收盘价 (Brent OIL / WTI CL)';

// 云端 REST 数据面：与小程序 SDK 的 /.cloud/database/rest 同一入口，只需公开访问密钥
const REST = (process.env.CLOUD_ENDPOINT || 'https://mp-api.app.workbuddy.host') + '/.cloud/database/rest';
const CLOUD_KEY = process.env.CLOUD_PUBLISHABLE_KEY ||
    'wbpk_y3LlBQz9yG473mlEaVeYkN_g3roSz0Yzzj1J6zMPBAdYiYaxascwXOg';

function isoDate(d) { return d.toISOString().slice(0, 10); }
// 调价机制按北京时间计日；CI 运行在 UTC，故统一 +8 后再取日期/时间戳
function todayISO() { return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10); }
function stamp() { return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' '); }
function parseISO(s) { return new Date(s + 'T00:00:00Z'); }
function addDays(d, n) { return new Date(d.getTime() + n * 86400000); }
function isWorkday(d) { const w = d.getUTCDay(); return w >= 1 && w <= 5; }

// endISO 当日往前数 n 个工作日（含 end），返回升序数组。近似工作日：仅排除周末，不排除节假日
function workdaysBefore(endISO, n) {
    const out = [];
    let d = parseISO(endISO);
    while (out.length < n) {
        if (isWorkday(d)) out.push(isoDate(d));
        d = addDays(d, -1);
    }
    return out.reverse();
}

function meanOf(seriesByDate, dates) {
    const vals = dates.map(function (d) { return seriesByDate[d]; })
        .filter(function (v) { return typeof v === 'number' && v > 0; });
    if (!vals.length) return 0;
    return vals.reduce(function (s, v) { return s + v; }, 0) / vals.length;
}

// 主源：新浪外盘期货日线（需 Referer），返回 { 'YYYY-MM-DD': close }
async function fetchFuturesDaily(symbol) {
    const url = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_' +
        symbol + '/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=' + symbol;
    const resp = await fetch(url, {
        headers: { 'Referer': 'https://finance.sina.com.cn' },
        signal: AbortSignal.timeout(20000),
    });
    if (!resp.ok) throw new Error('行情请求失败 HTTP ' + resp.status + ' (' + symbol + ')');
    const text = await resp.text();
    const l = text.indexOf('('), r = text.lastIndexOf(')');
    if (l < 0 || r <= l) throw new Error('行情返回格式异常 (' + symbol + ')');
    const rows = JSON.parse(text.slice(l + 1, r));
    const out = {};
    rows.forEach(function (row) {
        const v = Number(row.close);
        if (row.date && v > 0) out[row.date] = v;
    });
    if (!Object.keys(out).length) throw new Error('行情数据为空 (' + symbol + ')');
    return out;
}

// 实时报价：仅用于界面展示「实时参考价」，不参与均价/变化率计算
async function fetchLiveQuotes() {
    try {
        const resp = await fetch('https://hq.sinajs.cn/list=hf_CL,hf_OIL', {
            headers: { 'Referer': 'https://finance.sina.com.cn' },
            signal: AbortSignal.timeout(12000),
        });
        if (!resp.ok) return null;
        const text = new TextDecoder('gbk').decode(await resp.arrayBuffer());
        const out = {};
        text.split('\n').forEach(function (line) {
            const m = line.match(/var hq_str_hf_(CL|OIL)="([^"]*)"/);
            if (!m) return;
            const f = m[2].split(',');
            const v = Number(f[0]);
            if (v > 0) out[m[1] === 'CL' ? 'wti' : 'brent'] = v;
        });
        return Object.keys(out).length ? out : null;
    } catch (_) { return null; }
}

// 校验源：EIA 现货日价，只输出对比日志，不参与任何计算
async function fetchEiaDaily(seriesId, start, end) {
    if (!EIA_KEY) return [];
    const params = new URLSearchParams({
        'frequency': 'daily', 'data[0]': 'value', 'facets[series][]': seriesId,
        'start': start, 'end': end, 'sort[0][column]': 'period',
        'sort[0][direction]': 'desc', 'length': '5000', 'api_key': EIA_KEY,
    });
    const resp = await fetch('https://api.eia.gov/v2/petroleum/pri/spt/data/?' + params.toString(),
        { signal: AbortSignal.timeout(20000) });
    if (!resp.ok) return [];
    const json = await resp.json();
    return ((json.response && json.response.data) || []).map(function (row) {
        return { date: row.period, usd: Number(row.value) };
    });
}

async function fetchCnyPerUsd() {
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const resp = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(15000) });
            if (!resp.ok) continue;
            const json = await resp.json();
            const rate = json && json.rates && json.rates.CNY;
            if (rate > 0) return Number(rate.toFixed(5));
        } catch (_) { /* 超时或网络抖动，重试一次 */ }
    }
    return null;
}

// ===== 云端直写 =====
function cloudHeaders() {
    return { 'x-wb-webapp-access-key': CLOUD_KEY, 'Content-Type': 'application/json' };
}

async function cloudLatestQuote() {
    const resp = await fetch(REST + '/market_quote?select=*&order=fetched_at.desc&limit=1',
        { headers: cloudHeaders(), signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw new Error('云端查询失败 HTTP ' + resp.status + ' ' + (await resp.text()).slice(0, 200));
    const rows = await resp.json();
    return rows[0] || null;
}

async function cloudInsertQuote(row) {
    const resp = await fetch(REST + '/market_quote', {
        method: 'POST',
        headers: Object.assign(cloudHeaders(), { 'Prefer': 'return=representation' }),
        body: JSON.stringify(row),
        signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) throw new Error('云端写入失败 HTTP ' + resp.status + ' ' + (await resp.text()).slice(0, 300));
    return (await resp.json())[0];
}

// 幂等：日线/窗口/变化率没变时，只在实时价有变动且距上次采集 ≥20 分钟才追加一条；
// 即使完全没有变动，最多 6 小时也会写一条心跳，让界面「更新于」保持可信的新鲜度。
function shouldPush(prev, row) {
    if (!prev) return true;
    if (prev.as_of !== row.as_of || prev.day_index !== row.day_index ||
        Math.abs(Number(prev.change_rate) - Number(row.change_rate)) > 1e-6 ||
        prev.next_date !== row.next_date || Number(prev.k_sensitivity) !== Number(row.k_sensitivity) ||
        !!prev.today_estimate !== !!row.today_estimate) return true;
    const quiet = Date.now() - new Date(prev.fetched_at).getTime();
    if (quiet < 20 * 60 * 1000) return false;
    const liveChanged =
        (row.wti_live != null && prev.wti_live != null && Math.abs(Number(row.wti_live) - Number(prev.wti_live)) > 0.01) ||
        (row.brent_live != null && prev.brent_live != null && Math.abs(Number(row.brent_live) - Number(prev.brent_live)) > 0.01);
    return liveChanged || quiet >= 6 * 3600 * 1000;
}

function demoSeries(base, startISO, days) {
    const out = {};
    let d = parseISO(startISO);
    for (let i = 0; i < days; i++) {
        out[isoDate(d)] = base + Math.sin(i * 0.9) * 1.8;
        d = addDays(d, -1);
    }
    return out;
}

function removeStalePriceTemplates() {
    ['price_snapshot_template.sql', 'price_snapshot.sql'].forEach(function (f) {
        const p = path.join(OUT_DIR, f);
        if (fs.existsSync(p)) {
            fs.unlinkSync(p);
            console.log('已清理易误导入的旧文件：' + f);
        }
    });
}

async function main() {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    removeStalePriceTemplates();

    // 调价窗口必须显式提供，不再用「今天 +9 天」瞎猜
    const nextDate = process.env.NEXT_ADJUST_DATE;
    if (!nextDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
        throw new Error('必须设置 NEXT_ADJUST_DATE=YYYY-MM-DD（发改委公布的下一轮调价窗口日）');
    }
    const today = todayISO();
    if (parseISO(nextDate) < parseISO(today)) {
        throw new Error('NEXT_ADJUST_DATE 已过期（' + nextDate + '），请先更新为最新窗口日');
    }

    // 本轮 10 个工作日：窗口日往前推 10 个工作日；已过的为 curDays
    const cycleAll = workdaysBefore(nextDate, TOTAL_DAYS);
    const cycleStart = cycleAll[0];
    const curDays = cycleAll.filter(function (d) { return d <= today; });
    const prevDays = workdaysBefore(isoDate(addDays(parseISO(cycleStart), -1)), curDays.length);

    console.log('调价窗口 ' + nextDate + ' · 本轮 ' + cycleStart + ' 起 · 已过 ' + curDays.length + '/' + TOTAL_DAYS + ' 个工作日');
    console.log('本轮工作日 ' + curDays.join(', ') + '  ↔  上轮同长度 ' + prevDays.join(', '));

    let brent, wti, cny, live;
    if (DEMO) {
        console.log('[demo] 使用内置演示行情序列');
        brent = demoSeries(85, today, 80);
        wti = demoSeries(77, today, 80);
        cny = 7.08;
        live = { brent: 85.12, wti: 77.31 };
    } else {
        const fetched = await Promise.all([
            fetchFuturesDaily(FUTURES.brent),
            fetchFuturesDaily(FUTURES.wti),
        ]);
        brent = fetched[0]; wti = fetched[1];
        [cny, live] = await Promise.all([fetchCnyPerUsd(), fetchLiveQuotes()]);
        console.log('汇率 CNY/USD：' + (cny == null ? '获取失败，跳过 fx_rate.sql' : cny));
        console.log('实时参考价：' + (live ? ('Brent ' + live.brent + ' / WTI ' + live.wti) : '获取失败，留空'));
    }

    // 今日预估：实时价只替换「今天」这一条日线收盘价，历史日线一律不动。
    // 仅当今日属于本轮已过工作日、且实时价有效时启用：本轮均价含今日最新价，上轮均价仍用正式收盘价。
    let todayEstimate = false;
    let estimateAt = null;
    if (!DEMO && live && live.brent > 0 && live.wti > 0 && curDays.indexOf(today) >= 0) {
        brent[today] = live.brent;
        wti[today] = live.wti;
        todayEstimate = true;
        estimateAt = stamp();
        console.log('今日预估：' + today + ' 日线收盘价已被实时价替换 → Brent ' + live.brent + ' / WTI ' + live.wti);
    } else {
        console.log('今日预估：未启用（' + (!live ? '实时价缺失' : (curDays.indexOf(today) < 0 ? '今日非本轮工作日' : '演示模式')) + '），沿用日线收盘价');
    }

    // 数据截至日取两品种共同的最新可用日期
    const latest = function (m) { return Object.keys(m).sort().slice(-1)[0]; };
    const dataAsOf = [latest(brent), latest(wti)].sort()[0];
    const lagDays = Math.max(0, Math.round((parseISO(today) - parseISO(dataAsOf)) / 86400000));

    const aBrent = meanOf(brent, curDays), bBrent = meanOf(brent, prevDays);
    const aWti = meanOf(wti, curDays), bWti = meanOf(wti, prevDays);
    if (!aBrent || !bBrent || !aWti || !bWti) {
        throw new Error('本轮/上轮窗口内行情数据不足，无法测算');
    }
    const rBrent = (aBrent - bBrent) / bBrent;
    const rWti = (aWti - bWti) / bWti;
    const changeRate = WEIGHT_BRENT * rBrent + (1 - WEIGHT_BRENT) * rWti;
    const perTon = Math.round(K * changeRate * 100);

    console.log('数据截至 ' + dataAsOf + '（滞后 ' + lagDays + ' 天）· 来源 ' + QUOTE_SOURCE);
    console.log('Brent 本轮 ' + aBrent.toFixed(3) + ' / 上轮 ' + bBrent.toFixed(3) + ' → ' + (rBrent * 100).toFixed(3) + '%');
    console.log('WTI   本轮 ' + aWti.toFixed(3) + ' / 上轮 ' + bWti.toFixed(3) + ' → ' + (rWti * 100).toFixed(3) + '%');
    console.log('加权变化率 ' + (changeRate * 100).toFixed(3) + '% (Brent 权重 ' + WEIGHT_BRENT + ') · k=' + K + ' · 估算 ' + perTon + ' 元/吨');

    // EIA 现货仅交叉校验，绝不进入测算或产品数据
    if (EIA_KEY && !DEMO) {
        const start = isoDate(addDays(parseISO(today), -45));
        const ends = await Promise.all([
            fetchEiaDaily(EIA_SERIES.brent, start, today),
            fetchEiaDaily(EIA_SERIES.wti, start, today),
        ]);
        const eb = ends[0][0], ew = ends[1][0];
        if (eb && ew) {
            console.log('[校验] EIA 现货最新 ' + eb.date + ' Brent ' + eb.usd + ' / WTI ' + ew.usd +
                '（现货滞后约 ' + Math.round((parseISO(today) - parseISO(eb.date)) / 86400000) + ' 天，不参与计算）');
        } else {
            console.log('[校验] EIA 现货本次未取到，跳过');
        }
    }

    // 云端行情记录（与 market_quote 表列一一对应）
    const fetchedAt = new Date().toISOString();
    const quoteRow = {
        as_of: dataAsOf,
        fetched_at: fetchedAt,
        source: QUOTE_SOURCE,
        wti_close: wti[latest(wti)],
        brent_close: brent[latest(brent)],
        wti_mean_cur: Number(aWti.toFixed(4)),
        wti_mean_prev: Number(bWti.toFixed(4)),
        brent_mean_cur: Number(aBrent.toFixed(4)),
        brent_mean_prev: Number(bBrent.toFixed(4)),
        window_days: curDays.length,
        r_wti: Number(rWti.toFixed(6)),
        r_brent: Number(rBrent.toFixed(6)),
        change_rate: Number(changeRate.toFixed(6)),
        day_index: curDays.length,
        total_days: TOTAL_DAYS,
        next_date: nextDate,
        k_sensitivity: K,
        weight_brent: WEIGHT_BRENT,
        wti_live: live ? live.wti : null,
        brent_live: live ? live.brent : null,
        live_at: live ? fetchedAt : null,
        quote_lag_days: lagDays,
        today_estimate: todayEstimate,
        estimate_at: estimateAt,
        collected_at: stamp(),
    };

    // 1) 直写云端（CI 主链路），幂等跳过
    if (PUSH) {
        const prev = await cloudLatestQuote();
        if (shouldPush(prev, quoteRow)) {
            const written = await cloudInsertQuote(quoteRow);
            console.log('\n已推送云端 market_quote #' + written.id + ' @' + quoteRow.collected_at +
                (prev ? '（窗口/实时价有更新）' : '（首条）'));
        } else {
            console.log('\n云端行情无变化（截至 ' + (prev && prev.as_of) + '），本次跳过写入，避免堆积');
        }
    }

    // 2) cycle_status.sql —— 真实双品种测算，离线备份 / 人工兜底
    const sqlCycle =
        '-- 由 update-oil-data.js 生成 @' + new Date().toISOString() + '\n' +
        '-- 主源 ' + QUOTE_SOURCE + '；EIA 现货仅作交叉校验，未用于测算\n' +
        '-- 今日预估：' + (todayEstimate ? ('启用，' + today + ' 收盘价由实时价 ' + estimateAt + ' 替换后参与本轮均价') : '未启用，沿用日线收盘价') + '\n' +
        'UPDATE cycle_status SET day_index=' + curDays.length + ', total_days=' + TOTAL_DAYS +
        ', change_rate=' + changeRate.toFixed(5) + ', carry_over=0, next_date=\'' + nextDate +
        '\', regulated=false, k_sensitivity=' + K +
        ', data_as_of=\'' + dataAsOf + '\', quote_source=\'' + QUOTE_SOURCE + '\'' +
        ', r_brent=' + rBrent.toFixed(5) + ', r_wti=' + rWti.toFixed(5) +
        ', weight_brent=' + WEIGHT_BRENT + ', updated_at=\'' + stamp() +
        '\' WHERE cycle_key=\'current\';\n';
    fs.writeFileSync(path.join(OUT_DIR, 'cycle_status.sql'), sqlCycle, 'utf8');

    // 3) fx_rate.sql —— 真实汇率
    const fxPath = path.join(OUT_DIR, 'fx_rate.sql');
    if (cny != null) {
        fs.writeFileSync(fxPath,
            '-- 由 update-oil-data.js 生成 @' + new Date().toISOString() + '\n' +
            'INSERT INTO fx_rate (rate_date, cny_per_usd, source) VALUES (\'' +
            today + '\', ' + cny + ', \'open.er-api.com 公开汇率\');\n', 'utf8');
    } else if (fs.existsSync(fxPath)) {
        fs.unlinkSync(fxPath); // 本次未取到：删除陈旧文件，避免旧值被当作真实数据导入
    }

    console.log('\n已生成离线备份 SQL：');
    console.log('  scripts/output/cycle_status.sql  （云端直写失败时人工兜底）');
    console.log(cny != null
        ? '  scripts/output/fx_rate.sql       （可直接导入）'
        : '  scripts/output/fx_rate.sql       （本次汇率获取失败，未生成/已清理旧文件）');
    if (!PUSH) console.log('\n未启用 --push：本次只生成 SQL，未写云端。');
}

main().catch(function (e) {
    console.error('更新失败：' + e.message);
    process.exit(1);
});
