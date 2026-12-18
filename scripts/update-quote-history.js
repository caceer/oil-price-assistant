/**
 * 国际油价历史同步脚本（本地 / CI 定时运行，非小程序云函数）
 *
 * 数据源：新浪财经外盘期货日线收盘价 —— WTI(CL) 1996 年起、Brent(OIL) 2016 年起，
 *         实测今日 10:03 已含当日进行中 K 线，故历史与实时来自同一接口。
 * 目标表：quote_history（只追加，symbol + price_date 唯一）
 *   anon 仅 SELECT / INSERT，INSERT 策略限制品种、日期与价格区间；
 *   幂等策略 = 先查云端已有 (symbol, price_date)，只插入缺失记录，避免 409 冲突。
 *
 * 用法：
 *   node scripts/update-quote-history.js            # 增量：默认近 3 年，只补缺失
 *   node scripts/update-quote-history.js --full     # 全量：CL 自 1996、OIL 自 2016
 *   node scripts/update-quote-history.js --dry-run  # 只统计，不写云端
 *   CLOUD_PUBLISHABLE_KEY / CLOUD_ENDPOINT 可选，默认取前端同源公开密钥。
 *
 * 脚本只持有公开的 publishableKey，不持有数据库管理凭据。
 */

const path = require('path');

const FULL = process.argv.includes('--full');
const DRY = process.argv.includes('--dry-run');
const YEARS = Number(process.env.HISTORY_YEARS || 3);
const SOURCE = '新浪财经外盘期货日线收盘价 (Brent OIL / WTI CL)';

const SYMBOLS = [
    { symbol: 'CL', name: 'WTI' },
    { symbol: 'OIL', name: 'Brent' },
];

const REST = (process.env.CLOUD_ENDPOINT || 'https://mp-api.app.workbuddy.host') + '/.cloud/database/rest';
const CLOUD_KEY = process.env.CLOUD_PUBLISHABLE_KEY ||
    'wbpk_y3LlBQz9yG473mlEaVeYkN_g3roSz0Yzzj1J6zMPBAdYiYaxascwXOg';
const BATCH = 400; // 单批插入条数，控制请求体大小

function headers(extra) {
    return Object.assign({ 'x-wb-webapp-access-key': CLOUD_KEY, 'Content-Type': 'application/json' }, extra || {});
}

function todayISO() { return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10); }

// 主源：新浪外盘期货日线，返回 [{date, close}, ...]
async function fetchDaily(symbol) {
    const url = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_' +
        symbol + '/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=' + symbol;
    const resp = await fetch(url, {
        headers: { 'Referer': 'https://finance.sina.com.cn' },
        signal: AbortSignal.timeout(30000),
    });
    if (!resp.ok) throw new Error('行情请求失败 HTTP ' + resp.status + ' (' + symbol + ')');
    const text = await resp.text();
    const l = text.indexOf('('), r = text.lastIndexOf(')');
    if (l < 0 || r <= l) throw new Error('行情返回格式异常 (' + symbol + ')');
    const rows = JSON.parse(text.slice(l + 1, r));
    const out = [];
    rows.forEach(function (row) {
        const v = Number(row.close);
        if (row.date && v > 0) out.push({ date: row.date, close: Number(v.toFixed(3)) });
    });
    if (!out.length) throw new Error('行情数据为空 (' + symbol + ')');
    return out;
}

// 分页读取云端已有的 (symbol, price_date)，PostgREST 默认有返回上限，故按 range 翻页
async function fetchExisting(symbol) {
    const seen = new Set();
    const pageSize = 1000;
    for (let start = 0; ; start += pageSize) {
        const url = REST + '/quote_history?select=symbol,price_date&symbol=eq.' + symbol +
            '&order=price_date.asc&limit=' + pageSize + '&offset=' + start;
        const resp = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(20000) });
        if (!resp.ok) throw new Error('云端查询失败 HTTP ' + resp.status + ' ' + (await resp.text()).slice(0, 200));
        const rows = await resp.json();
        rows.forEach(function (r) { seen.add(String(r.price_date).slice(0, 10)); });
        if (rows.length < pageSize) break;
    }
    return seen;
}

async function insertBatch(rows) {
    const resp = await fetch(REST + '/quote_history', {
        method: 'POST',
        headers: headers({ 'Prefer': 'return=representation' }),
        body: JSON.stringify(rows),
        signal: AbortSignal.timeout(25000),
    });
    if (!resp.ok) throw new Error('云端写入失败 HTTP ' + resp.status + ' ' + (await resp.text()).slice(0, 300));
    const out = await resp.json();
    return Array.isArray(out) ? out.length : 0;
}

async function main() {
    const cutoff = FULL ? '1900-01-01' :
        new Date(Date.now() - YEARS * 365 * 86400000).toISOString().slice(0, 10);
    console.log('历史同步 ' + (FULL ? '全量' : ('近 ' + YEARS + ' 年，自 ' + cutoff)) +
        (DRY ? ' [dry-run]' : '') + ' · 今日 ' + todayISO());

    let grandTotal = 0;
    for (const item of SYMBOLS) {
        const rows = await fetchDaily(item.symbol);
        const filtered = rows.filter(function (r) { return r.date >= cutoff && r.date <= todayISO(); });
        const existing = DRY ? new Set() : await fetchExisting(item.symbol);
        const pending = filtered.filter(function (r) { return !existing.has(r.date); });

        console.log(item.name + ' (' + item.symbol + ')：源 ' + rows.length + ' 条 · 范围内 ' +
            filtered.length + ' 条 · 云端已有 ' + existing.size + ' 条 · 待插 ' + pending.length + ' 条 · 最新 ' +
            (filtered.length ? filtered[filtered.length - 1].date : '—'));

        if (!DRY) {
            for (let i = 0; i < pending.length; i += BATCH) {
                const chunk = pending.slice(i, i + BATCH).map(function (r) {
                    return { symbol: item.symbol, price_date: r.date, close: r.close, source: SOURCE };
                });
                const n = await insertBatch(chunk);
                grandTotal += n;
            }
        }
    }

    console.log(DRY ? 'dry-run 完成，未写云端。' : ('历史同步完成，本次新增 ' + grandTotal + ' 条。'));
}

main().catch(function (e) {
    console.error('历史同步失败：' + e.message);
    process.exit(1);
});
