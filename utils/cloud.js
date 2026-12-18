// 云服务客户端：单一实例，全应用复用。
// publicConfig 来自 WorkBuddy 云服务开通返回值（前端可公开的 config，非密钥）。
// endpoint 必须使用这里的值，不要在别处硬编码或从其它来源猜。
const { createMiniProgramWorkBuddyCloud } = require('@tencent-ai/workbuddy-cloud-sdk/miniprogram');
const { createDiagnosticWx } = require('./workbuddy-cloud-diagnostics');

const publicConfig = {
    endpoint: 'https://mp-api.app.workbuddy.host',
    publishableKey: 'wbpk_y3LlBQz9yG473mlEaVeYkN_g3roSz0Yzzj1J6zMPBAdYiYaxascwXOg',
    workBuddyOAuthClientId: 'cb_jq6QyEPkOkJXPcpz0JxS_wbapp_y3LlBQz9yG473mlEaVeYkN',
};

const cloud = createMiniProgramWorkBuddyCloud({
    endpoint: publicConfig.endpoint,
    publishableKey: publicConfig.publishableKey,
    workBuddyOAuthClientId: publicConfig.workBuddyOAuthClientId,
    wx: createDiagnosticWx(wx),
});

module.exports = { cloud, publicConfig };
