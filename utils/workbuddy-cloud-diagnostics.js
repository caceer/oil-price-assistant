function diagnosticObject(value) {
    if (typeof value === 'string') {
        try {
            value = JSON.parse(value);
        } catch {
            return {};
        }
    }
    return value !== null && typeof value === 'object' ? value : {};
}

function diagnosticText(value) {
    return typeof value === 'string' ? value.slice(0, 512) : undefined;
}

function responseHeader(headers, name) {
    const key = Object.keys(headers || {}).find(key => key.toLowerCase() === name);
    return key ? diagnosticText(headers[key]) : undefined;
}

// 只取请求头的名字（排序、限 20 个），绝不取值：凭据头（如应用凭据、Authorization）的值不进日志。
// 服务端对缺失/无效凭据只返回统一的 invalid_client，靠这一项能直接看出请求头有没有送出去、
// 是否被展开成 `_map` 之类的畸形字段。
function requestHeaderNames(header) {
    return header !== null && typeof header === 'object' ? Object.keys(header).sort().slice(0, 20) : [];
}

// 基础库版本，便于一眼区分设备环境；取不到（自定义 wx 适配器、低版本）时留空。
function baseLibraryVersion(originalWx) {
    try {
        const info = typeof originalWx.getAppBaseInfo === 'function'
            ? originalWx.getAppBaseInfo()
            : typeof originalWx.getSystemInfoSync === 'function' ? originalWx.getSystemInfoSync() : null;
        return info ? diagnosticText(info.SDKVersion) : undefined;
    } catch {
        return undefined;
    }
}

function logFailure(options, startedAt, status, data, headers, baseLibrary) {
    const url = options.url.split(/[?#]/, 1)[0].replace(/^(https?:\/\/)[^/]*@/, '$1');
    const payload = diagnosticObject(data);
    const nestedError = typeof payload.error === 'object' ? diagnosticObject(payload.error) : {};
    let code = payload.code;
    if (typeof payload.error === 'string') code = payload.error;
    else if (nestedError.code !== undefined) code = nestedError.code;
    const rawMessage = payload.error_description || nestedError.message || payload.message;
    const message = typeof rawMessage === 'string'
        ? diagnosticText(rawMessage.split(options.url).join(url))
        : undefined;
    const login = /^https?:\/\/[^/]+\/\.cloud\/auth\/v1\/login-wechat$/.test(url)
        ? diagnosticObject(options.data)
        : {};

    // 只记录失败摘要，避免凭据、查询参数和完整响应体进入手机日志。
    console.error('[WorkBuddy Cloud] request failed', JSON.stringify({
        stage: status === 0 ? 'network' : 'http',
        method: (options.method || 'GET').toUpperCase(),
        url,
        status,
        durationMs: Date.now() - startedAt,
        appid: diagnosticText(login.appid),
        code: typeof code === 'number' ? code : diagnosticText(code),
        message: message || `HTTP ${status}`,
        requestId: responseHeader(headers, 'x-request-id'),
        traceId: responseHeader(headers, 'x-trace-id'),
        reqHeaderNames: requestHeaderNames(options.header),
        hasAccessKey: requestHeaderNames(options.header)
            .some(name => name.toLowerCase() === 'x-wb-webapp-access-key'),
        baseLibrary,
    }));
}

function createDiagnosticWx(originalWx) {
    // 自定义 wx 适配器可能只实现请求和存储接口。
    if (typeof originalWx.getAccountInfoSync === 'function') {
        const appid = originalWx.getAccountInfoSync().miniProgram.appId;
        console.info('[WorkBuddy Cloud] initialized', JSON.stringify({ appid }));
    }
    const baseLibrary = baseLibraryVersion(originalWx);

    const diagnosticWx = {
        request(options) {
            const startedAt = Date.now();
            return originalWx.request({
                ...options,
                success(result) {
                    if (result.statusCode < 200 || result.statusCode >= 300) {
                        logFailure(options, startedAt, result.statusCode, result.data, result.header, baseLibrary);
                    }
                    if (options.success) options.success.call(this, result);
                },
                fail(result) {
                    if (result.errMsg !== 'request:fail abort') {
                        logFailure(options, startedAt, 0, { message: result.errMsg }, undefined, baseLibrary);
                    }
                    if (options.fail) options.fail.call(this, result);
                },
            });
        },
    };
    // 低版本微信可能不支持 Proxy；遍历属性描述符与原型链，不依赖可枚举API白名单。
    for (let owner = originalWx; owner !== null; owner = Object.getPrototypeOf(owner)) {
        const keys = Object.getOwnPropertyNames(owner).concat(
            typeof Object.getOwnPropertySymbols === 'function' ? Object.getOwnPropertySymbols(owner) : [],
        );
        for (const key of keys) {
            if (Object.prototype.hasOwnProperty.call(diagnosticWx, key)) continue;
            const descriptor = Object.getOwnPropertyDescriptor(owner, key);
            let nativeMethod;
            let forwardedMethod;
            Object.defineProperty(diagnosticWx, key, {
                enumerable: descriptor.enumerable,
                configurable: true,
                get() {
                    // 从原始对象读取，访问器与原生方法均使用原始 wx 作为 this。
                    const value = originalWx[key];
                    if (typeof value !== 'function') return value;
                    if (value !== nativeMethod) {
                        nativeMethod = value;
                        forwardedMethod = value.bind(originalWx);
                    }
                    return forwardedMethod;
                },
                set: descriptor.set ? descriptor.set.bind(originalWx) : undefined,
            });
        }
    }
    return diagnosticWx;
}

module.exports = { createDiagnosticWx };
