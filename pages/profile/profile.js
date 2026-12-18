const oil = require('../../utils/oil.js');
const data = require('../../utils/data.js');
const auth = require('../../utils/auth.js');

Page({
    data: {
        prices: oil.PRICES,
        split: {},
        taxRows: [],
        sourceLabel: '',
        freshness: {},
        signedIn: false,
        userName: '',
        loggingIn: false,
    },

    onLoad() { this.loadData(); this.checkAuth(); },
    onShow() { this.loadData(); this.checkAuth(); },

    onPullDownRefresh() {
        Promise.resolve(this.loadData(true)).then(
            function () { wx.stopPullDownRefresh(); },
            function () { wx.stopPullDownRefresh(); }
        );
    },

    async checkAuth() {
        const session = await auth.getSession();
        const user = session && session.user;
        this.setData({
            signedIn: !!session,
            userName: (user && (user.name || user.nickName)) || '已登录用户',
        });
    },

    async onLogin() {
        this.setData({ loggingIn: true });
        const res = await auth.signInWithWechat();
        this.setData({ loggingIn: false });
        if (res.ok) {
            wx.showToast({ title: '登录成功', icon: 'success' });
            this.checkAuth();
        } else {
            wx.showToast({ title: res.msg || '登录失败', icon: 'none' });
        }
    },

    async onLogout() {
        await auth.signOut();
        this.setData({ signedIn: false, userName: '' });
        wx.showToast({ title: '已退出登录', icon: 'success' });
    },

    goDecision() { wx.switchTab({ url: '/pages/decision/decision' }); },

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
        const split = oil.splitTax(oil.PRICES.gas92, 'gasoline', oil.TAX.urbanRate);
        const taxRows = [
            { name: '消费税（从量定额）', value: split.excise },
            { name: '增值税（13%）', value: split.vat },
            { name: '城建税及教育附加', value: split.surcharge },
            { name: '油的成本与利润（倒扣）', value: split.oilPart },
        ];
        this.setData({ split: split, taxRows: taxRows, prices: oil.PRICES });
    },
});
