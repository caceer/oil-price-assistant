// 认证与用户私有数据：微信登录 + 车辆档案云端读写。
// 未登录 / 登录不可用时，调用方降级到本地存储（oil.loadVehicle/saveVehicle）。
const { cloud } = require('./cloud');

const PROFILE_TABLE = 'vehicle_profile';

async function getSession() {
    try {
        const res = await cloud.auth.getSession();
        if (res.error) return null;
        return res.data || null;
    } catch (_) {
        return null;
    }
}

async function isSignedIn() {
    return !!(await getSession());
}

// 微信登录：wx.login 取 code，交给 SDK 换会话（appid 用运行时真实值）
function signInWithWechat() {
    return new Promise(function (resolve) {
        wx.login({
            success: function (r) {
                if (!r.code) { resolve({ ok: false, msg: 'wx.login 未返回 code' }); return; }
                let appid = '';
                try { appid = wx.getAccountInfoSync().miniProgram.appId; } catch (_) {}
                if (!appid) { resolve({ ok: false, msg: '无法获取 appid' }); return; }
                cloud.auth.signInWithWechat(r.code, appid).then(function (res) {
                    resolve(res && res.error
                        ? { ok: false, msg: res.error.message || '登录失败' }
                        : { ok: true, session: res && res.data });
                }).catch(function (e) {
                    resolve({ ok: false, msg: (e && e.message) || '登录失败' });
                });
            },
            fail: function (e) {
                resolve({ ok: false, msg: (e && e.errMsg) || '微信登录失败' });
            },
        });
    });
}

async function signOut() {
    try { await cloud.auth.signOut(); } catch (_) {}
}

function profileToRow(profile) {
    const v = profile || {};
    return {
        tank_capacity: Number(v.tankCapacity) || 50,
        fuel_now: Number(v.fuelNow) || 0,
        consumption: Number(v.consumption) || 8,
        daily_km: Number(v.dailyKm) || 40,
        reserve: Number(v.reserve) || 100,
        favorite_grade: v.favoriteGrade || 'gas92',
        updated_at: new Date().toISOString().slice(0, 16).replace('T', ' '),
    };
}

function rowToProfile(row) {
    if (!row) return null;
    return {
        tankCapacity: Number(row.tank_capacity),
        fuelNow: Number(row.fuel_now),
        consumption: Number(row.consumption),
        dailyKm: Number(row.daily_km),
        reserve: Number(row.reserve),
        favoriteGrade: row.favorite_grade || 'gas92',
    };
}

// 读取当前用户车辆档案（需已登录，RLS 自动按 owner_id 隔离）
async function loadProfile() {
    const session = await getSession();
    if (!session) return null;
    try {
        const res = await cloud.database.from(PROFILE_TABLE)
            .select('tank_capacity,fuel_now,consumption,daily_km,reserve,favorite_grade')
            .limit(1)
            .maybeSingle();
        if (res.error) return null;
        return rowToProfile(res.data);
    } catch (_) {
        return null;
    }
}

// 保存当前用户车辆档案（upsert：依赖 owner_id 上的唯一约束判重）
async function saveProfile(profile) {
    const session = await getSession();
    if (!session) return { ok: false, reason: 'not_signed_in' };
    try {
        const res = await cloud.database.from(PROFILE_TABLE).upsert(profileToRow(profile));
        if (res && res.error) return { ok: false, reason: res.error.message };
        return { ok: true };
    } catch (e) {
        return { ok: false, reason: (e && e.message) || 'save_failed' };
    }
}

module.exports = {
    getSession, isSignedIn, signInWithWechat, signOut,
    loadProfile, saveProfile,
};
