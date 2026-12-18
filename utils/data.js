// 数据源层：云端最新行情 → 本地缓存（TTL）→ 失败降级到内置兜底值。
// 页面只依赖 getSnapshot()，不直接碰 SDK；这样数据源切换对页面透明。
//
// 实时链路（2026-12-17）：CI 每 30 分钟把行情追加写入 market_quote（只追加表），
// 小程序打开时读取 fetched_at 最新的一条并覆盖周期字段；无需人工导入 SQL。
const { cloud } = require('./cloud');
const oil = require('./oil');

const CACHE_KEY = 'oil_cloud_snapshot_v4'; // v4：接入 market_quote 实时行情，旧缓存强制失效
const PROVINCE_KEY = 'oil_province';
const CACHE_TTL = 5 * 60 * 1000; // 5 分钟，配合 CI 30 分钟推送
const HISTORY_CACHE_KEY = 'oil_quote_history_v1'; // 国际油价历史（quote_history）
const HISTORY_TTL = 30 * 60 * 1000; // 30 分钟：日线每日更新，无需高频拉取

// 31 省（示例种子数据覆盖，均为「XX省」命名；内蒙古/广西等在此示例里也统一用「省」后缀）
const PROVINCES = [
    '北京', '天津', '河北', '山西', '内蒙古', '辽宁', '吉林', '黑龙江', '上海', '江苏',
    '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南', '广东', '广西',
    '海南', '重庆', '四川', '贵州', '云南', '西藏', '陕西', '甘肃', '青海', '宁夏', '新疆',
];
const DEFAULT_PROVINCE = '广东省';

function loadProvince() {
    try {
        const p = wx.getStorageSync(PROVINCE_KEY);
        if (p) return p;
    } catch (_) {}
    return DEFAULT_PROVINCE;
}

function saveProvince(province) {
    try { wx.setStorageSync(PROVINCE_KEY, province); } catch (_) {}
}

function isFresh(cache) {
    return !!(cache && cache.savedAt && (Date.now() - cache.savedAt) < CACHE_TTL);
}

function fmtDate(dateStr) {
    // '2026-12-16' 或 ISO 时间戳 -> '12/16'
    const s = String(dateStr || '').slice(0, 10);
    const parts = s.split('-');
    return parts.length === 3 ? (parts[1] + '/' + parts[2]) : s;
}

// '2026-12-17 11:15' / ISO 时间戳 -> '12/17 11:15'（北京时间）
function fmtStamp(v) {
    const s = String(v || '');
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s)) {
        return s.slice(5, 7) + '/' + s.slice(8, 10) + ' ' + s.slice(11, 16);
    }
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    const b = new Date(d.getTime() + 8 * 3600000).toISOString();
    return b.slice(5, 7) + '/' + b.slice(8, 10) + ' ' + b.slice(11, 16);
}

function dateOnly(v) {
    return v ? String(v).slice(0, 10) : '';
}

function lagDaysOf(dataAsOf) {
    if (!dataAsOf) return null;
    const d = new Date(dateOnly(dataAsOf) + 'T00:00:00Z');
    const bjToday = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    const today = new Date(bjToday + 'T00:00:00Z');
    if (isNaN(d.getTime())) return null;
    return Math.max(0, Math.round((today - d) / 86400000));
}

// 行情表是公开可写（仅 INSERT）的只追加表，前端必须校验，防止脏数据或超旧记录被采用
function validQuote(q) {
    if (!q || !q.as_of || q.change_rate == null) return false;
    const rate = Number(q.change_rate);
    if (!isFinite(rate) || Math.abs(rate) > 1) return false;
    const bjToday = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    if (new Date(dateOnly(q.as_of) + 'T00:00:00Z').getTime() >
        new Date(bjToday + 'T00:00:00Z').getTime() + 86400000) return false;
    const fetched = new Date(q.fetched_at).getTime();
    if (!isFinite(fetched)) return false;
    if (Date.now() - fetched > 48 * 3600000) return false; // 超过 48 小时视为链路中断
    return true;
}

// 把云端多表结果组装成统一快照；quote 优先于 cycle_status（后者仅作链路中断时的兜底基线）
function assemble(pricesRows, historyRows, cycleRow, noticeRow, fxRow, province, quoteRow) {
    const prices = {};
    (pricesRows || []).forEach(function (r) {
        prices[r.grade] = Number(r.price);
    });

    const history = { gas92: [], gas95: [], gas98: [], diesel0: [] };
    (historyRows || []).forEach(function (r) {
        if (!history[r.grade]) history[r.grade] = [];
        history[r.grade].push({ date: fmtDate(r.price_date), price: Number(r.price) });
    });

    const q = validQuote(quoteRow) ? quoteRow : null;
    const base = q || cycleRow;
    const cycle = base ? {
        dayIndex: Number(q ? q.day_index : base.day_index),
        totalDays: Number(q ? q.total_days : base.total_days),
        changeRate: Number(q ? q.change_rate : base.change_rate),
        carryOver: Number((cycleRow && cycleRow.carry_over) || 0),
        nextDate: q ? q.next_date : base.next_date,
        regulated: !!(cycleRow && cycleRow.regulated),
        kSensitivity: Number(q ? q.k_sensitivity : base.k_sensitivity),
        dataAsOf: dateOnly(q ? q.as_of : base.data_as_of),
        quoteSource: (q ? q.source : base.quote_source) || '',
        rBrent: (q ? q.r_brent : base.r_brent) == null ? null : Number(q ? q.r_brent : base.r_brent),
        rWti: (q ? q.r_wti : base.r_wti) == null ? null : Number(q ? q.r_wti : base.r_wti),
        weightBrent: (q ? q.weight_brent : base.weight_brent) == null ? 0.5 : Number(q ? q.weight_brent : base.weight_brent),
        // 行情表专属字段：窗口均价、实时参考价、采集时间
        windowDays: q && q.window_days != null ? Number(q.window_days) : null,
        brentMeanCur: q && q.brent_mean_cur != null ? Number(q.brent_mean_cur) : null,
        brentMeanPrev: q && q.brent_mean_prev != null ? Number(q.brent_mean_prev) : null,
        wtiMeanCur: q && q.wti_mean_cur != null ? Number(q.wti_mean_cur) : null,
        wtiMeanPrev: q && q.wti_mean_prev != null ? Number(q.wti_mean_prev) : null,
        brentLive: q && q.brent_live != null ? Number(q.brent_live) : null,
        wtiLive: q && q.wti_live != null ? Number(q.wti_live) : null,
        liveAt: q ? q.live_at : null,
        fetchedAt: q ? q.fetched_at : null,
        collectedAt: q ? (q.collected_at || q.fetched_at) : '',
        lagDays: q && q.quote_lag_days != null ? Number(q.quote_lag_days) : null,
        quoteIsLive: !!q,
        todayEstimate: q ? !!q.today_estimate : false,
        estimateAt: q ? q.estimate_at : null,
    } : null;

    const notice = noticeRow ? {
        title: noticeRow.title,
        date: noticeRow.publish_date,
        source: noticeRow.source,
        gasPerTon: Number(noticeRow.gas_per_ton),
        dieselPerTon: Number(noticeRow.diesel_per_ton),
        summary: noticeRow.summary,
    } : null;

    const fx = fxRow ? { rateDate: fmtDate(fxRow.rate_date), cnyPerUsd: Number(fxRow.cny_per_usd) } : null;

    return {
        province: province || DEFAULT_PROVINCE,
        prices: prices,
        history: history,
        cycle: cycle,
        notice: notice,
        fx: fx,
        kSensitivity: cycle && cycle.kSensitivity ? cycle.kSensitivity : oil.K_SENSITIVITY,
        meta: {
            source: 'cloud',
            updatedAt: q ? (q.collected_at || q.fetched_at || '') : ((cycleRow && cycleRow.updated_at) || ''),
            quoteIsLive: !!q,
        },
    };
}

// 从云数据库并行读取所有公开表（按省份）；行情表单独容错，失败时静默回退 cycle_status
async function fetchFromCloud(province) {
    const prov = province || loadProvince();
    const db = cloud.database;
    const [pricesRes, historyRes, cycleRes, noticeRes, fxRes, quoteRes] = await Promise.all([
        db.from('price_snapshot').select('*').eq('province', prov),
        db.from('price_history').select('*').eq('province', prov).order('price_date', { ascending: true }),
        db.from('cycle_status').select('*').eq('cycle_key', 'current').maybeSingle(),
        db.from('ndrc_notice').select('*').order('publish_date', { ascending: false }).limit(1).maybeSingle(),
        db.from('fx_rate').select('*').order('rate_date', { ascending: false }).limit(1).maybeSingle(),
        Promise.resolve().then(function () {
            return db.from('market_quote').select('*').order('fetched_at', { ascending: false }).limit(1).maybeSingle();
        }).catch(function () { return { data: null, error: null }; }),
    ]);

    const err = pricesRes.error || historyRes.error || cycleRes.error || noticeRes.error || fxRes.error;
    if (err) throw err;

    // 当前价为空视为数据未就绪
    if (!pricesRes.data || pricesRes.data.length === 0) throw new Error('empty price snapshot');

    return assemble(pricesRes.data, historyRes.data, cycleRes.data, noticeRes.data, fxRes.data, prov,
        quoteRes && quoteRes.data);
}

// 降级：用内核内置兜底值构造同结构快照
function buildFallback() {
    const p = oil.PRICES;
    const c = oil.CYCLE;
    const prices = { gas92: p.gas92, gas95: p.gas95, gas98: p.gas98, diesel0: p.diesel0 };
    const history = {};
    oil.GRADES.forEach(function (g) {
        history[g.key] = oil.getTrend(g.key, 30).points;
    });
    return {
        province: loadProvince(),
        prices: prices,
        history: history,
        cycle: {
            dayIndex: c.dayIndex, totalDays: c.totalDays,
            changeRate: c.changeRate, carryOver: c.carryOver,
            nextDate: c.nextDate, regulated: c.regulated,
            kSensitivity: oil.K_SENSITIVITY,
            dataAsOf: c.dataAsOf, quoteSource: c.quoteSource,
            rBrent: c.rBrent, rWti: c.rWti, weightBrent: c.weightBrent,
            windowDays: null, brentMeanCur: null, brentMeanPrev: null,
            wtiMeanCur: null, wtiMeanPrev: null,
            brentLive: null, wtiLive: null, liveAt: null, fetchedAt: null,
            collectedAt: '', lagDays: null, quoteIsLive: false,
            todayEstimate: false, estimateAt: null,
        },
        notice: {
            title: oil.NOTICE.title, date: oil.NOTICE.date, source: oil.NOTICE.source,
            gasPerTon: oil.NOTICE.gasPerTon, dieselPerTon: oil.NOTICE.dieselPerTon,
            summary: oil.NOTICE.summary,
        },
        fx: null,
        kSensitivity: oil.K_SENSITIVITY,
        meta: { source: 'local', updatedAt: '', quoteIsLive: false },
    };
}

/**
 * 获取油价快照。永远 resolve 一个 snapshot，不 reject。
 * @param {object} opts  { force: boolean, province: string }
 */
function cacheKeyFor(province) {
    return CACHE_KEY + '_' + province;
}

async function getSnapshot(opts) {
    const force = !!(opts && opts.force);
    const province = (opts && opts.province) || loadProvince();
    const ck = cacheKeyFor(province);
    let raw = null;
    try { raw = wx.getStorageSync(ck); } catch (_) {}
    const cache = raw && raw.snapshot ? raw : null;

    if (!force && isFresh(cache)) {
        return withSource(cache.snapshot, 'cache');
    }

    try {
        const snapshot = await fetchFromCloud(province);
        try { wx.setStorageSync(ck, { savedAt: Date.now(), snapshot: snapshot }); } catch (_) {}
        return snapshot;
    } catch (e) {
        // 云端失败：有缓存用缓存（哪怕过期），否则用内置兜底值
        if (cache && cache.snapshot) return withSource(cache.snapshot, 'cache');
        const fb = buildFallback();
        fb.province = province;
        return fb;
    }
}

function withSource(snapshot, source) {
    const copy = Object.assign({}, snapshot);
    copy.meta = Object.assign({}, snapshot.meta, { source: source });
    return copy;
}

// 把快照注入内核，驱动所有计算（价格 / 周期 / 公告 / 历史）
function applyToKernel(snapshot) {
    if (!snapshot) return;
    if (snapshot.prices) {
        if (snapshot.province) oil.PRICES.province = snapshot.province;
        oil.GRADES.forEach(function (g) {
            if (snapshot.prices[g.key] != null) g.price = snapshot.prices[g.key];
        });
        oil.PRICES.gas92 = snapshot.prices.gas92 != null ? snapshot.prices.gas92 : oil.PRICES.gas92;
        oil.PRICES.gas95 = snapshot.prices.gas95 != null ? snapshot.prices.gas95 : oil.PRICES.gas95;
        oil.PRICES.gas98 = snapshot.prices.gas98 != null ? snapshot.prices.gas98 : oil.PRICES.gas98;
        oil.PRICES.diesel0 = snapshot.prices.diesel0 != null ? snapshot.prices.diesel0 : oil.PRICES.diesel0;
        if (snapshot.meta && snapshot.meta.updatedAt) oil.PRICES.updatedAt = snapshot.meta.updatedAt;
    }
    if (snapshot.cycle) Object.assign(oil.CYCLE, snapshot.cycle);
    if (snapshot.notice) {
        oil.NOTICE.title = snapshot.notice.title || oil.NOTICE.title;
        oil.NOTICE.date = snapshot.notice.date || oil.NOTICE.date;
        oil.NOTICE.source = snapshot.notice.source || oil.NOTICE.source;
        if (snapshot.notice.gasPerTon != null) oil.NOTICE.gasPerTon = snapshot.notice.gasPerTon;
        if (snapshot.notice.dieselPerTon != null) oil.NOTICE.dieselPerTon = snapshot.notice.dieselPerTon;
        if (snapshot.notice.summary) oil.NOTICE.summary = snapshot.notice.summary;
    }
    oil.setRuntimeHistory(snapshot.history);
}

function sourceLabel(snapshot) {
    if (!snapshot || !snapshot.meta) return '';
    if (snapshot.meta.source === 'cloud') return snapshot.meta.quoteIsLive ? '云端实时' : '云端基线';
    if (snapshot.meta.source === 'cache') return '本地缓存';
    return '内置示例';
}

// 数据新旧标注：行情截至日、滞后天数、更新时间、实时参考价、本轮数据是否完整
function freshness(snapshot) {
    const c = (snapshot && snapshot.cycle) || {};
    const asOf = c.dataAsOf || '';
    const lag = lagDaysOf(asOf);
    const short = fmtDate(asOf);
    const collected = c.collectedAt || (snapshot && snapshot.meta && snapshot.meta.updatedAt) || '';
    const updatedAtText = collected ? ('更新于 ' + fmtStamp(collected)) : '';
    const liveText = (c.brentLive != null || c.wtiLive != null)
        ? ('实时参考 Brent ' + (c.brentLive != null ? Number(c.brentLive).toFixed(2) : '—') +
           ' / WTI ' + (c.wtiLive != null ? Number(c.wtiLive).toFixed(2) : '—') + ' 美元/桶')
        : '';
    const base = asOf
        ? ('行情截至 ' + short + (lag === 0 ? ' · 当日' : (lag == null ? '' : ' · 滞后 ' + lag + ' 天')))
        : '行情截至日未知';
    const estimateText = c.todayEstimate
        ? ('今日收盘价暂用实时价预估（' + fmtStamp(c.estimateAt || c.fetchedAt || '') + '），收盘后由正式日线替换')
        : '';
    return {
        dataAsOf: asOf,
        shortDate: short,
        lagDays: lag,
        quoteSource: c.quoteSource || '',
        updatedAtText: updatedAtText,
        liveText: liveText,
        estimateText: estimateText,
        text: base + (updatedAtText ? ' · ' + updatedAtText : ''),
        incomplete: (c.dayIndex || 0) < (c.totalDays || 10),
        quoteIsLive: !!c.quoteIsLive,
        todayEstimate: !!c.todayEstimate,
    };
}

// ===== 国际油价历史（quote_history，真实日线）=====
// 返回 { brent: [{date, price}], wti: [{date, price}], updatedAt, source }
// 只保留合理记录；前端按时间范围切片画折线，不依赖演示走势。
function normalizeHistoryRows(rows) {
    const out = { brent: [], wti: [], updatedAt: '', source: 'quote_history' };
    (rows || []).forEach(function (r) {
        const key = r.symbol === 'CL' ? 'wti' : (r.symbol === 'OIL' ? 'brent' : null);
        const price = Number(r.close);
        const iso = dateOnly(r.price_date);
        if (!key || !iso || !isFinite(price) || price <= 0 || price >= 500) return;
        out[key].push({ date: iso, label: fmtDate(iso), price: price });
    });
    out.brent.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
    out.wti.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
    const dB = out.brent.length ? out.brent[out.brent.length - 1].date : '';
    const dW = out.wti.length ? out.wti[out.wti.length - 1].date : '';
    out.updatedAt = dB > dW ? dB : dW; // ISO 日期串可直接字典序比较，不可用 Math.max
    return out;
}

async function fetchQuoteHistory() {
    const res = await cloud.database.from('quote_history')
        .select('symbol,price_date,close')
        .order('price_date', { ascending: false }).limit(1000);
    if (res.error) throw res.error;
    return normalizeHistoryRows(res.data);
}

/**
 * 获取国际油价历史序列。云端失败时回退缓存；无缓存返回空序列（页面据此隐藏折线）。
 * @param {object} opts { force: boolean }
 */
async function getQuoteHistory(opts) {
    const force = !!(opts && opts.force);
    let raw = null;
    try { raw = wx.getStorageSync(HISTORY_CACHE_KEY); } catch (_) {}
    const cache = raw && raw.data ? raw : null;
    if (!force && cache && cache.savedAt && (Date.now() - cache.savedAt) < HISTORY_TTL) {
        return cache.data;
    }
    try {
        const result = await fetchQuoteHistory();
        if (!result.brent.length && !result.wti.length) throw new Error('empty quote history');
        try { wx.setStorageSync(HISTORY_CACHE_KEY, { savedAt: Date.now(), data: result }); } catch (_) {}
        return result;
    } catch (e) {
        if (cache) return cache.data;
        return normalizeHistoryRows([]);
    }
}

// 按天数从历史序列尾部切片（days <= 0 表示全部）
function sliceHistory(series, days) {
    if (!series || !series.length) return [];
    if (!days || days <= 0) return series;
    return series.slice(-days);
}

module.exports = {
    getSnapshot, applyToKernel, sourceLabel, freshness, fetchFromCloud, buildFallback,
    getQuoteHistory, sliceHistory,
    PROVINCES, DEFAULT_PROVINCE, loadProvince, saveProvince,
};
