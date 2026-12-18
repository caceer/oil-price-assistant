// 油价计算内核：价税分离 + 调价测算 + 加油决策
// 说明：云端快照经 utils/data.js 注入本模块；下列常量为与云数据库一致的兜底值，
// 云端不可用时可离线展示，不应随意替换成编造的示例数字。

const VEHICLE_KEY = 'oil_vehicle_profile';
const FAVORITE_GRADE_KEY = 'oil_favorite_grade';

// 法定税费常量（来源见文档第四章）
const TAX = {
  exciseGasoline: 1.52, // 消费税 汽油 元/升 财税〔2015〕11号
  exciseDiesel: 1.20,   // 消费税 柴油 元/升
  vatRate: 0.13,        // 增值税 13% 公告2019年第39号
  urbanRate: 0.07,      // 城建税 市区 7%（县镇5%，其他1%）
  eduRate: 0.03,        // 教育费附加 3%
  localEduRate: 0.02,   // 地方教育附加 2%
};

// 升吨换算系数（汽油约1385，柴油约1176，随密度浮动）
const L_PER_TON = { gasoline: 1385, diesel: 1176 };

// 敏感度系数 k：由历史调价公告反向回归得到。2026 全年 21 轮有效样本回归均值约 50、中位数约 56，
// 量级 50~70 元/吨 每 1% 变化率（按市场主流预估折算区间 52~79）；旧值 125 会使跌幅翻倍，已弃用。
const K_SENSITIVITY = 55;

// 调价周期状态（云端快照注入；下列为与云数据库一致的兜底值，非编造示例）
const CYCLE = {
  dayIndex: 5,            // 本轮已过工作日
  totalDays: 10,
  changeRate: -0.0546,    // Brent/WTI 期货加权变化率（负为跌）
  carryOver: 0,           // 上轮未调余额 元/吨
  nextDate: '2026-12-24',
  regulated: false,       // 是否处于临时调控 / 40-130 区间外
  kSensitivity: 55,
  dataAsOf: '2026-12-17',
  quoteSource: '新浪财经外盘期货日线收盘价 (Brent OIL / WTI CL)',
  rBrent: -0.05375,
  rWti: -0.05545,
  weightBrent: 0.5,
};

// 官方公告（云端 ndrc_notice 最新一条的兜底值：2026-12-10 第24次调价搁浅）
const NOTICE = {
  title: '2026年12月10日国内成品油价格不作调整',
  date: '2026-12-10',
  gasPerTon: 0,
  dieselPerTon: 0,
  source: '国家发展改革委',
  summary: '本轮为2026年第24次调价。前10个工作日平均价格与上次调价前10个工作日平均价格相比，调价金额每吨不足50元，按《石油价格管理办法》第七条规定汽、柴油价格不作调整，未调金额纳入下次调价累加或冲抵。下一轮调价窗口12月24日24时。',
};

// 当前挂牌价示例（元/升）
const PRICES = {
  province: '示例省份',
  gas92: 8.31,
  gas95: 8.82,
  gas98: 9.68,
  diesel0: 7.95,
  updatedAt: '2026-12-16 20:00',
  source: '省级发改委最高零售价（示例）',
};

// 油品标号：名称、价格字段、升吨系数（影响每升降幅）
const GRADES = [
  { key: 'gas92', label: '92#', name: '92号汽油', price: 8.31, lPerTon: 1385 },
  { key: 'gas95', label: '95#', name: '95号汽油', price: 8.82, lPerTon: 1385 },
  { key: 'gas98', label: '98#', name: '98号汽油', price: 9.68, lPerTon: 1385 },
  { key: 'diesel0', label: '0#', name: '0号柴油', price: 7.95, lPerTon: 1176 },
];

// 常用用车场景：名称、说明、建议里程（用于快速设定未来里程）
const SCENES = [
  { key: 'parked', label: '基本停着', desc: '几乎不开', km: 10 },
  { key: 'weekend', label: '周末用车', desc: '平时停公司', km: 60 },
  { key: 'commute', label: '日常通勤', desc: '每天往返', km: 160 },
  { key: 'trip', label: '频繁出差', desc: '连续长途', km: 400 },
];

// 运行时历史数据：由云端快照注入；未注入时用内置示例序列
let RUNTIME_HISTORY = null;
function setRuntimeHistory(history) {
  if (history && typeof history === 'object' && Object.keys(history).length > 0) {
    RUNTIME_HISTORY = history;
  }
}

// 示例历史价：以当前挂牌价为终点，向前生成确定性波动序列（离线预览用，云端接入后替换为真实历史）
function buildHistory(grade, days) {
  days = days || 30;
  const out = [];
  const base = grade.price;
  const today = new Date('2026-12-16T00:00:00');
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(today.getTime() - i * 86400000);
    const t = (days - 1 - i) / (days - 1);          // 0..1
    const wave = Math.sin(i * 1.7) * 0.03 + Math.cos(i * 0.6) * 0.02;
    const price = round(base + (1 - t) * 0.14 + wave, 2);
    out.push({ date: (d.getMonth() + 1) + '/' + d.getDate(), price: price });
  }
  out[out.length - 1].price = base;
  return out;
}

// 趋势：历史点 + 区间涨跌额/涨跌幅 + 极值（供大数字与简约折线使用）
function getTrend(gradeKey, days) {
  const grade = GRADES.find(function (g) { return g.key === gradeKey; }) || GRADES[0];
  const n = days || 30;
  const cloudSeries = RUNTIME_HISTORY && RUNTIME_HISTORY[gradeKey];
  const points = (cloudSeries && cloudSeries.length > 1)
    ? cloudSeries.slice(-n)
    : buildHistory(grade, n);
  const first = points[0].price;
  const last = points[points.length - 1].price;
  const values = points.map(function (p) { return p.price; });
  return {
    grade: { key: grade.key, label: grade.label, name: grade.name },
    points: points,
    last: last,
    change: round(last - first, 2),
    changePct: round((last - first) / first * 100, 2),
    min: Math.min.apply(null, values),
    max: Math.max.apply(null, values),
  };
}

// 价税分离：返回含税价里四项税费的精确拆分
function splitTax(priceInclVat, oilType, urbanRate) {
  const urban = typeof urbanRate === 'number' ? urbanRate : TAX.urbanRate;
  const excise = oilType === 'diesel' ? TAX.exciseDiesel : TAX.exciseGasoline;
  const vat = priceInclVat * TAX.vatRate / (1 + TAX.vatRate);
  const surcharge = (vat + excise) * (urban + TAX.eduRate + TAX.localEduRate);
  const totalTax = excise + vat + surcharge;
  return {
    excise: round(excise),
    vat: round(vat),
    surcharge: round(surcharge),
    totalTax: round(totalTax),
    ratio: Math.round(totalTax / priceInclVat * 1000) / 10,
    oilPart: round(priceInclVat - totalTax),
  };
}

// 调价幅度测算（元/吨 -> 元/升）
function calcAdjustment(cycle) {
  const c = cycle || CYCLE;
  if (c.regulated) {
    return { regulated: true, perTon: 0, perLiter: 0, direction: 'hold', text: '政策调控中，以官方公告为准' };
  }
  const k = c.kSensitivity || K_SENSITIVITY;       // 云端校准值优先，降级时用内置常量
  const raw = k * c.changeRate * 100; // 变化率转百分比后乘系数
  const perTonRaw = raw + c.carryOver;
  if (Math.abs(perTonRaw) < 50) {
    return {
      regulated: false, belowThreshold: true, perTon: 0, perLiter: 0,
      direction: 'hold', carryOver: round(perTonRaw),
      text: '变化不足50元/吨，本轮搁浅，金额并入下轮',
    };
  }
  const perTon = round(perTonRaw);
  const perLiter = round(perTon / L_PER_TON.gasoline, 3);
  const direction = perTon > 0 ? 'up' : 'down';
  return {
    regulated: false, belowThreshold: false, perTon, perLiter, direction,
    text: perTon > 0 ? '预计上调' : '预计下调', carryOver: 0,
  };
}

// 加油时机决策：续航约束 + 调价方向
function decideRefuel(vehicle, adjustment, cycle) {
  const v = vehicle || {};
  const capacity = toNum(v.tankCapacity, 50);
  const fuelNow = toNum(v.fuelNow, 15);
  const consumption = toNum(v.consumption, 8);      // L/100km
  const dailyKm = toNum(v.dailyKm, 30);
  const reserve = toNum(v.reserve, 100);            // 安全余量 km

  const range = consumption > 0 ? Math.round(fuelNow / consumption * 100) : 0;
  const daysToChange = Math.max(0, (cycle ? cycle.totalDays : 10) - (cycle ? cycle.dayIndex : 8));
  const needKm = daysToChange * dailyKm + reserve;
  const canWait = range >= needKm;

  const adj = adjustment || calcAdjustment(cycle);
  const direction = adj.direction; // up / down / hold

  let action, reason;
  if (range < reserve) {
    action = '现在加满';
    reason = '剩余续航低于安全余量，跳过等待逻辑，先加油保证出行。';
  } else if (direction === 'hold') {
    action = '按需加油';
    reason = '本轮预计搁浅或无变化，等待没有收益，按实际需要加即可。';
  } else if (canWait && direction === 'down') {
    action = '等调价后加满';
    reason = '续航可以撑到调价日，且预计下调，等到调价后加油更省。';
  } else if (canWait && direction === 'up') {
    action = '现在加满';
    reason = '预计上调，提前锁定当前较低价格，建议现在加满。';
  } else if (!canWait && direction === 'down') {
    action = '先加少量应急，调价后补满';
    reason = '预计下调但续航撑不到调价日，先加够用的量，别为省钱冒抛锚风险。';
  } else {
    action = '现在加满';
    reason = '预计上调且续航不足，既属刚需又能避开涨价。';
  }

  // 收益估算
  let saving = 0;
  if (adj.perLiter && direction === 'down' && canWait) {
    saving = Math.round(Math.abs(adj.perLiter) * capacity * 100) / 100;
  } else if (adj.perLiter && direction === 'up') {
    saving = Math.round(Math.abs(adj.perLiter) * capacity * 100) / 100;
  }

  return { range, daysToChange, needKm, canWait, action, reason, saving, direction };
}

// 双方案对比：现在加 vs 等调价后加，给出差价与各自可行性，由用户自行决策
// 说明：
// - 差价按「同样加满 topUp 升」这一共同基准计算 = (调价后单价 - 当前单价) × 加满升数
// - 「本次支出」两方案不同，是因为等待方案要多补回调价前已消耗的那部分油，属正常现象
function compareRefuelPlans(vehicle, adjustment, cycle, tripKmBefore, gradeKey) {
  const v = vehicle || {};
  const cap = toNum(v.tankCapacity, 50);
  const fuel = toNum(v.fuelNow, 15);
  const cons = toNum(v.consumption, 8);
  const reserve = toNum(v.reserve, 100);
  const c = cycle || CYCLE;

  const days = Math.max(0, Math.round(toNum(c.totalDays, 10) - toNum(c.dayIndex, 8)));
  const planKm = Math.max(0, toNum(tripKmBefore, days * toNum(v.dailyKm, 40)));

  const adj = adjustment || calcAdjustment(c);
  // 按所选标号分别折算每升降幅：汽油除以1385，柴油除以1176
  const grade = GRADES.find(function (g) { return g.key === gradeKey; }) || GRADES[0];
  const perLiter = adj.perTon ? round(adj.perTon / grade.lPerTon, 3) : (adj.perLiter || 0);
  const priceNow = grade.price;
  const priceNext = round(priceNow + perLiter, 3);
  const direction = adj.direction;                 // up / down / hold

  const range = cons > 0 ? Math.round(fuel / cons * 100) : 0;
  const needKm = Math.round(planKm + reserve);
  const canWait = range >= needKm;

  const topUp = round(Math.max(0, cap - fuel), 1);          // 现在加满需加的升数
  const useBefore = round(planKm * cons / 100, 1);          // 调价前将消耗的升数
  const leftAtChange = round(Math.max(0, fuel - useBefore), 1);
  const addAfter = round(Math.max(0, cap - leftAtChange), 1);

  const costNow = round(topUp * priceNow, 2);
  const costWait = round(addAfter * priceNext, 2);
  const fullRange = cons > 0 ? Math.round(cap / cons * 100) : 0;

  const diff = round(perLiter * topUp, 2);                  // 调后价-现在价 的每箱差额：<0 调后更便宜(等待省)，>0 现在更便宜
  const cheaper = diff < -0.005 ? 'wait' : (diff > 0.005 ? 'now' : 'flat');

  // 软性参考建议：涨价提前锁价；降价且撑得到就等；降价但撑不到则提示应急策略
  let suggest = 'either', suggestReason = '';
  if (direction === 'hold' || Math.abs(perLiter) < 0.005) {
    suggest = 'either';
    suggestReason = '本轮预计变化很小，等待收益有限，按出行安排加油即可。';
  } else if (direction === 'up') {
    suggest = 'now';
    suggestReason = '下轮预计上调 ' + Math.abs(perLiter).toFixed(2) + ' 元/升，现在加满可锁定当前价格，按同样加满 ' + topUp + ' 升约省 ' + Math.abs(diff).toFixed(2) + ' 元。';
  } else if (canWait) {
    suggest = 'wait';
    suggestReason = '下轮预计下调 ' + Math.abs(perLiter).toFixed(2) + ' 元/升，且当前续航能撑到调价后，等待加满按同样 ' + topUp + ' 升约省 ' + Math.abs(diff).toFixed(2) + ' 元。';
  } else {
    suggest = 'now';
    suggestReason = '虽预计下调 ' + Math.abs(perLiter).toFixed(2) + ' 元/升，但续航 ' + range + ' km 撑不到调价前需行驶的 ' + needKm + ' km。若必须现在加油，建议只加够应急量，调价后再补满更划算。';
  }

  const planNow = {
    label: '现在加满', unitPrice: priceNow, addLiters: topUp, cost: costNow,
    range: fullRange, feasible: true, risk: '低',
    pro: direction === 'up' ? '锁定当前较低价格' : '不受出行计划变化影响，续航最稳',
    con: direction === 'down' ? '调价后这部分油相当于买贵了' : '若后续继续下跌则少省一点',
  };
  const planWait = {
    label: '等调价后加满', unitPrice: priceNext, addLiters: addAfter, cost: costWait,
    range: fullRange, feasible: canWait, risk: canWait ? '低' : '高',
    pro: direction === 'down' ? '每升便宜 ' + Math.abs(perLiter).toFixed(2) + ' 元' : '暂无价格优势',
    con: canWait ? '需按计划出行，里程超出会增加风险' : '续航 ' + range + ' km < 需跑 ' + needKm + ' km，中途可能被迫加油',
  };

  return {
    days, planKm, priceNow, priceNext, perLiter, direction,
    grade: { key: grade.key, label: grade.label, name: grade.name },
    range, needKm, canWait, reserve, topUp, useBefore, leftAtChange, addAfter,
    planNow, planWait, diff, diffAbs: Math.abs(diff), cheaper, suggest, suggestReason,
  };
}

function round(n, digits) {
  const d = digits === undefined ? 2 : digits;
  const f = Math.pow(10, d);
  return Math.round(n * f) / f;
}

function toNum(v, fallback) {
  const n = Number(v);
  return (v === '' || v === null || v === undefined || isNaN(n)) ? fallback : n;
}

// 车辆档案：本地存储
function loadVehicle() {
  try {
    const raw = wx.getStorageSync(VEHICLE_KEY);
    if (raw && typeof raw === 'object') return raw;
  } catch (_) {}
  return {
    tankCapacity: 50, fuelNow: 15, consumption: 8, dailyKm: 30, reserve: 100,
  };
}

function saveVehicle(profile) {
  try {
    wx.setStorageSync(VEHICLE_KEY, profile);
    return true;
  } catch (_) {
    return false;
  }
}

// 常用油标号：记住用户常加的 92/95/98/柴油
function loadFavoriteGrade() {
  try {
    const key = wx.getStorageSync(FAVORITE_GRADE_KEY);
    if (key && GRADES.some(function (g) { return g.key === key; })) return key;
  } catch (_) {}
  return 'gas92';
}

function saveFavoriteGrade(key) {
  try {
    wx.setStorageSync(FAVORITE_GRADE_KEY, key);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  TAX, L_PER_TON, K_SENSITIVITY, CYCLE, NOTICE, PRICES, GRADES, SCENES,
  splitTax, calcAdjustment, decideRefuel, compareRefuelPlans, loadVehicle, saveVehicle,
  loadFavoriteGrade, saveFavoriteGrade, getTrend, setRuntimeHistory, toNum,
};
