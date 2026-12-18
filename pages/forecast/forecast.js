const oil = require('../../utils/oil.js');
const data = require('../../utils/data.js');

Page({
    data: {
        cycle: oil.CYCLE,
        notice: oil.NOTICE,
        adjust: {},
        kValue: oil.K_SENSITIVITY,
        literPerTon: oil.L_PER_TON.gasoline,
        sourceLabel: '',
        freshness: {},
        rBrentText: '',
        rWtiText: '',
        weightText: '',
    },

    onLoad() { this.loadData(); },
    onShow() { this.loadData(); },

    onPullDownRefresh() {
        Promise.resolve(this.loadData(true)).then(
            function () { wx.stopPullDownRefresh(); },
            function () { wx.stopPullDownRefresh(); }
        );
    },

    async loadData(force) {
        const self = this;
        try {
            const snapshot = await data.getSnapshot({ force: !!force });
            data.applyToKernel(snapshot);
            self.setData({
                sourceLabel: data.sourceLabel(snapshot),
                freshness: data.freshness(snapshot),
            });
        } catch (_) {
            self.setData({ sourceLabel: '内置示例', freshness: data.freshness(null) });
        }
        self.render();
    },

    render() {
        const c = oil.CYCLE;
        const adjust = oil.calcAdjustment(c);
        adjust.absPerTon = Math.abs(adjust.perTon).toFixed(1);
        adjust.perLiter = Number(adjust.perLiter).toFixed(3);
        const n = oil.NOTICE;
        const hold = Math.abs(n.gasPerTon) < 0.5 && Math.abs(n.dieselPerTon) < 0.5;
        const down = n.gasPerTon < 0;
        const notice = Object.assign({}, n, {
            gasPerTonAbs: Math.abs(n.gasPerTon),
            dieselPerTonAbs: Math.abs(n.dieselPerTon),
            isHold: hold,
            line: hold
                ? '本轮调价金额每吨不足 50 元，汽、柴油价格不作调整，未调金额纳入下次累加或冲抵。'
                : ('汽、柴油标准品价格每吨分别' + (down ? '下调 ' : '上调 ') +
                    Math.abs(n.gasPerTon) + ' 元、' + Math.abs(n.dieselPerTon) + ' 元。'),
        });
        const pct = function (v) { return ((v == null ? 0 : v) * 100).toFixed(2) + '%'; };
        this.setData({
            adjust: adjust,
            notice: notice,
            cycle: c,
            kValue: c.kSensitivity || oil.K_SENSITIVITY,
            rBrentText: pct(c.rBrent),
            rWtiText: pct(c.rWti),
            weightText: Math.round((c.weightBrent == null ? 0.5 : c.weightBrent) * 100) + '%',
        });
    },
});
