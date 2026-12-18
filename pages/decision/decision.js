const oil = require('../../utils/oil.js');
const data = require('../../utils/data.js');
const auth = require('../../utils/auth.js');

Page({
    data: {
        form: {},
        grades: oil.GRADES.map(function (g) {
            return { key: g.key, label: g.label, name: g.name, price: g.price.toFixed(2) };
        }),
        scenes: oil.SCENES,
        gradeKey: 'gas92',      // 当前选择标号
        favoriteGrade: 'gas92', // 已记住的常用标号
        sceneKey: 'weekend',    // 当前场景
        planKmInput: '',        // 调价前预计里程（文本）
        plan: {},
        chosen: '',             // 用户最终选择：now / wait
        sourceLabel: '',
        freshness: {},
        profileSynced: false,   // 车辆档案是否已上云
    },

    onLoad() {
        const vehicle = oil.loadVehicle();
        const fav = oil.loadFavoriteGrade();
        const cycle = oil.CYCLE;
        const days = Math.max(0, cycle.totalDays - cycle.dayIndex);
        const weekend = oil.SCENES.find(function (s) { return s.key === 'weekend'; });
        this.setData({
            form: vehicle,
            gradeKey: fav,
            favoriteGrade: fav,
            sceneKey: 'weekend',
            planKmInput: String(weekend.km),
            days: days,
        }, function () {
            this.recalc();
            this.loadCloud();
            this.loadProfile();
        }.bind(this));
    },

    onPullDownRefresh() {
        Promise.resolve(this.loadCloud(true)).then(
            function () { wx.stopPullDownRefresh(); },
            function () { wx.stopPullDownRefresh(); }
        );
    },

    // 已登录则拉云端档案覆盖本地，实现跨设备同步
    async loadProfile() {
        const self = this;
        try {
            const signedIn = await auth.isSignedIn();
            if (!signedIn) { self.setData({ profileSynced: false }); return; }
            const remote = await auth.loadProfile();
            if (remote) {
                oil.saveVehicle(remote); // 同步回本地缓存
                oil.saveFavoriteGrade(remote.favoriteGrade);
                self.setData({
                    form: remote,
                    gradeKey: remote.favoriteGrade,
                    favoriteGrade: remote.favoriteGrade,
                    profileSynced: true,
                }, function () { self.recalc(); }.bind(self));
            } else {
                self.setData({ profileSynced: true });
            }
        } catch (_) {
            self.setData({ profileSynced: false });
        }
    },

    // 云端刷新价格/周期，注入内核后重算方案
    async loadCloud(force) {
        const self = this;
        try {
            const snapshot = await data.getSnapshot({ force: !!force });
            data.applyToKernel(snapshot);
            self.setData({
                sourceLabel: data.sourceLabel(snapshot),
                freshness: data.freshness(snapshot),
            });
            self.recalc();
            // 云端周期天数可能变化，同步 days
            const c = oil.CYCLE;
            self.setData({ days: Math.max(0, Math.round(c.totalDays - c.dayIndex)) });
        } catch (_) {
            self.setData({ sourceLabel: '内置示例', freshness: data.freshness(null) });
        }
    },

    onInput(event) {
        const key = event.currentTarget.dataset.key;
        const form = Object.assign({}, this.data.form);
        form[key] = event.detail.value;
        this.setData({ form: form }, function () { this.recalc(); }.bind(this));
    },

    onPlanKmInput(event) {
        this.setData({ planKmInput: event.detail.value, sceneKey: '' }, function () { this.recalc(); }.bind(this));
    },

    onKmSlider(event) {
        this.setData({ planKmInput: String(event.detail.value), sceneKey: '' }, function () { this.recalc(); }.bind(this));
    },

    applyScene(event) {
        const key = event.currentTarget.dataset.key;
        const scene = oil.SCENES.find(function (s) { return s.key === key; });
        if (!scene) return;
        this.setData({ sceneKey: key, planKmInput: String(scene.km) }, function () { this.recalc(); }.bind(this));
    },

    chooseGrade(event) {
        const key = event.currentTarget.dataset.key;
        this.setData({ gradeKey: key }, function () { this.recalc(); }.bind(this));
    },

    setFavorite() {
        const key = this.data.gradeKey;
        const ok = oil.saveFavoriteGrade(key);
        this.setData({ favoriteGrade: key });
        this.persistFavorite(key);
        const g = oil.GRADES.find(function (x) { return x.key === key; });
        wx.showToast({
            title: ok ? ('已记住常加 ' + g.label) : '保存失败',
            icon: ok ? 'success' : 'none',
        });
    },

    recalc() {
        const adjust = oil.calcAdjustment(oil.CYCLE);
        const p = oil.compareRefuelPlans(this.data.form, adjust, oil.CYCLE, this.data.planKmInput, this.data.gradeKey);
        const f2 = function (n) { return Number(n).toFixed(2); };
        const f1 = function (n) { return Number(n).toFixed(1); };
        const plan = {
            days: p.days, planKm: p.planKm, direction: p.direction,
            grade: p.grade,
            priceNow: f2(p.priceNow), priceNext: f2(p.priceNext),
            perLiterAbs: f2(Math.abs(p.perLiter)),
            range: p.range, needKm: p.needKm, canWait: p.canWait,
            topUp: f1(p.topUp), useBefore: f1(p.useBefore), leftAtChange: f1(p.leftAtChange),
            diffAbs: f2(p.diffAbs), cheaper: p.cheaper,
            cheaperText: p.cheaper === 'wait' ? '等调价后更省' : (p.cheaper === 'now' ? '现在加更省' : '两者接近'),
            planNow: Object.assign({}, p.planNow, {
                unitPrice: f2(p.planNow.unitPrice), addLiters: f1(p.planNow.addLiters), cost: f2(p.planNow.cost),
            }),
            planWait: Object.assign({}, p.planWait, {
                unitPrice: f2(p.planWait.unitPrice), addLiters: f1(p.planWait.addLiters), cost: f2(p.planWait.cost),
            }),
            suggest: p.suggest, suggestReason: p.suggestReason,
        };
        let chosen = this.data.chosen;
        if (chosen === 'wait' && !plan.planWait.feasible) chosen = '';
        this.setData({ plan: plan, chosen: chosen });
    },

    choosePlan(event) {
        const key = event.currentTarget.dataset.key;
        if (key === 'wait' && !this.data.plan.planWait.feasible) {
            wx.showToast({ title: '续航不足，暂不建议等待', icon: 'none' });
            return;
        }
        this.setData({ chosen: key });
        wx.showToast({ title: key === 'now' ? '已记录：现在加油' : '已记录：等调价后', icon: 'success' });
    },

    async saveProfile() {
        const ok = oil.saveVehicle(this.data.form); // 始终写本地作为兜底
        const profile = Object.assign({}, this.data.form, { favoriteGrade: this.data.favoriteGrade });
        let title = ok ? '已保存到本机' : '保存失败';
        if (await auth.isSignedIn()) {
            const res = await auth.saveProfile(profile);
            if (res.ok) {
                this.setData({ profileSynced: true });
                title = '已同步到云端';
            } else {
                title = '已存本机，云端同步失败';
            }
        }
        wx.showToast({ title: title, icon: ok ? 'success' : 'none' });
    },

    // 常用标号变化时，若已登录同步到云端档案
    async persistFavorite(key) {
        if (!(await auth.isSignedIn())) return;
        const profile = Object.assign({}, this.data.form, { favoriteGrade: key });
        const res = await auth.saveProfile(profile);
        if (res.ok) this.setData({ profileSynced: true });
    },
});
