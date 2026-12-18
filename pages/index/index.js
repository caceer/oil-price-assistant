// 首页：主展示常用标号油价 + 国际油价真实历史折线（可切 Brent/WTI、7天/30天/90天/1年）
const oil = require('../../utils/oil.js');
const data = require('../../utils/data.js');

// 把历史价转成简约折线：固定 rpx 坐标系，生成线段与点，纯 WXML/CSS 渲染（无 canvas、无图表库）
function buildSpark(points, boxW, boxH) {
  const W = boxW || 670, H = boxH || 200, PAD = 16;
  if (!points || points.length < 2) return { segs: [], dots: [], W: W, H: H };
  // 均匀采样到最多 60 点，避免 1 年 250 条时 DOM 过多
  const MAX = 60;
  const step = Math.max(1, Math.ceil(points.length / MAX));
  const sampled = points.filter(function (_, i) { return i % step === 0 || i === points.length - 1; });
  const vals = sampled.map(function (p) { return p.price; });
  const min = Math.min.apply(null, vals);
  const max = Math.max.apply(null, vals);
  const range = (max - min) || 1;
  const coords = sampled.map(function (p, i) {
    return {
      x: Math.round(i / (sampled.length - 1) * W * 10) / 10,
      y: Math.round((PAD + (1 - (p.price - min) / range) * (H - 2 * PAD)) * 10) / 10,
    };
  });
  const segs = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i], b = coords[i + 1];
    const dx = b.x - a.x, dy = b.y - a.y;
    segs.push({
      left: a.x, top: a.y,
      width: Math.round(Math.sqrt(dx * dx + dy * dy) * 10) / 10,
      angle: Math.round(Math.atan2(dy, dx) * 1800 / Math.PI) / 10,
    });
  }
  const dots = [coords[0], coords[coords.length - 1]].map(function (c) {
    return { x: c.x - 4, y: c.y - 4 };
  });
  return { segs: segs, dots: dots, W: W, H: H };
}

// 时间范围档位：近 7 / 30 / 90 个交易日、近 1 年（约 250 个交易日）
const RANGES = [
  { key: '7d', label: '7天', days: 7 },
  { key: '30d', label: '30天', days: 30 },
  { key: '90d', label: '90天', days: 90 },
  { key: '1y', label: '1年', days: 250 },
];
const SERIES = [
  { key: 'brent', label: '布伦特' },
  { key: 'wti', label: '美油' },
];

Page({
    data: {
        province: '',
        provinceOptions: data.PROVINCES.map(function (p) { return p + '省'; }),
        provinceIndex: 0,
        updatedAt: '',
        main: {},
        mainInt: '',
        mainDec: '',
        isDown: false,
        isFlat: false,
        changeAbs: '',
        changePctAbs: '',
        trendText: '',
        spark: { segs: [], dots: [], H: 200 },
        others: [],
        activeKey: '',
        favoriteKey: '',
        adjust: {},
        cycle: {},
        decision: {},
        progressPercent: 0,
        sourceLabel: '',
        freshness: {},
        // 国际油价历史
        quoteHistory: { brent: [], wti: [], updatedAt: '' },
        quoteRanges: RANGES,
        quoteRangeIndex: 1,   // 默认 30 天
        quoteSeriesList: SERIES,
        quoteSeriesIndex: 0,  // 默认布伦特
        quotePrice: '',
        quoteChange: '',
        quoteChangePct: '',
        quoteIsDown: false,
        quoteIsFlat: false,
        quoteStartLabel: '',
        quoteEndLabel: '',
        quoteUpdatedAt: '',
        quoteHasData: false,
    },

    onLoad() { this.loadData(); this.loadQuoteHistory(); },
    onShow() { this.loadData(); this.loadQuoteHistory(); },

    onPullDownRefresh() {
        const self = this;
        Promise.all([this.loadData(true), this.loadQuoteHistory(true)]).then(
            function () { wx.stopPullDownRefresh(); },
            function () { wx.stopPullDownRefresh(); }
        );
    },

    // 云端优先：先用缓存/示例秒开，再拉云端刷新（force 触发重新采集）
    async loadData(force) {
        this.refresh(); // 先用当前内核（缓存或示例）立即渲染
        const self = this;
        try {
            const snapshot = await data.getSnapshot({ force: !!force });
            data.applyToKernel(snapshot);
            self.setData({
                sourceLabel: data.sourceLabel(snapshot),
                freshness: data.freshness(snapshot),
            });
            self.refresh();
        } catch (_) {
            self.setData({ sourceLabel: '内置示例', freshness: data.freshness(null) });
        }
    },

    refresh() {
        const prices = oil.PRICES;
        const fav = oil.loadFavoriteGrade();
        const active = this.data.activeKey || fav;
        const trend = oil.getTrend(active, 30);
        const priceStr = trend.last.toFixed(2);
        const parts = priceStr.split('.');
        const others = oil.GRADES.filter(function (g) { return g.key !== active; }).map(function (g) {
            return { key: g.key, label: g.label, price: g.price.toFixed(2), fav: g.key === fav };
        });
        const adjust = oil.calcAdjustment(oil.CYCLE);
        const vehicle = oil.loadVehicle();
        const decision = oil.decideRefuel(vehicle, adjust, oil.CYCLE);
        const isFlat = Math.abs(trend.change) < 0.005;
        const isDown = trend.change < 0;
        const provIdx = data.PROVINCES.indexOf(String(prices.province).replace(/省$/, ''));
        this.setData({
            province: prices.province,
            provinceIndex: provIdx >= 0 ? provIdx : 19,
            updatedAt: prices.updatedAt,
            main: trend.grade,
            mainInt: parts[0],
            mainDec: parts[1],
            isDown: isDown,
            isFlat: isFlat,
            changeAbs: Math.abs(trend.change).toFixed(2),
            changePctAbs: Math.abs(trend.changePct).toFixed(2),
            trendText: isFlat ? '挂牌价 30 天基本持平' : ('挂牌价 30 天' + (isDown ? '下跌' : '上涨')),
            others: others,
            activeKey: active,
            favoriteKey: fav,
            adjust: adjust,
            cycle: oil.CYCLE,
            decision: decision,
            progressPercent: Math.round(oil.CYCLE.dayIndex / oil.CYCLE.totalDays * 100),
        });
    },

    // 国际油价历史：真实日线，品种/时间范围切换只做本地切片，不再回源
    async loadQuoteHistory(force) {
        const self = this;
        try {
            const history = await data.getQuoteHistory({ force: !!force });
            self.setData({ quoteHistory: history }, function () { self.renderQuoteChart(); });
        } catch (_) {
            self.setData({ quoteHasData: false });
        }
    },

    renderQuoteChart() {
        const h = this.data.quoteHistory || {};
        const seriesKey = SERIES[this.data.quoteSeriesIndex].key;
        const range = RANGES[this.data.quoteRangeIndex].days;
        const points = data.sliceHistory(h[seriesKey], range);
        if (!points.length) {
            this.setData({ quoteHasData: false, spark: { segs: [], dots: [], H: 200 } });
            return;
        }
        const first = points[0].price, last = points[points.length - 1].price;
        const change = last - first;
        const changePct = first ? change / first * 100 : 0;
        const isFlat = Math.abs(changePct) < 0.05;
        this.setData({
            quoteHasData: true,
            quotePrice: last.toFixed(2),
            quoteChange: (change > 0 ? '+' : '') + change.toFixed(2),
            quoteChangePct: (changePct > 0 ? '+' : '') + changePct.toFixed(2),
            quoteIsDown: change < 0,
            quoteIsFlat: isFlat,
            quoteStartLabel: points[0].date.slice(5).replace('-', '/'),
            quoteEndLabel: points[points.length - 1].date.slice(5).replace('-', '/'),
            quoteUpdatedAt: h.updatedAt ? h.updatedAt.slice(5).replace('-', '/') : '',
            spark: buildSpark(points, 670, 200),
        });
    },

    onQuoteRangeChange(event) {
        const idx = Number(event.currentTarget.dataset.index);
        this.setData({ quoteRangeIndex: idx }, () => this.renderQuoteChart());
    },

    onQuoteSeriesChange(event) {
        const idx = Number(event.currentTarget.dataset.index);
        this.setData({ quoteSeriesIndex: idx }, () => this.renderQuoteChart());
    },

    // 轻点其他标号：临时切换主展示，不改变"常加"设置
    switchGrade(event) {
        const self = this;
        this.setData({ activeKey: event.currentTarget.dataset.key }, function () { self.refresh(); });
    },

    // 切换省份：持久化选择并按新省份强制刷新云端数据
    async onProvinceChange(event) {
        const idx = Number(event.detail.value);
        const province = data.PROVINCES[idx] + '省';
        data.saveProvince(province);
        wx.showLoading({ title: '切换中' });
        try {
            const snapshot = await data.getSnapshot({ force: true, province: province });
            data.applyToKernel(snapshot);
            this.setData({
                sourceLabel: data.sourceLabel(snapshot),
                freshness: data.freshness(snapshot),
            });
            this.refresh();
        } catch (_) {
            this.refresh();
        } finally {
            wx.hideLoading();
        }
    },

    goDecision() { wx.switchTab({ url: '/pages/decision/decision' }); },
});
