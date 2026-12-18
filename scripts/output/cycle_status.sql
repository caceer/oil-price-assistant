-- 由 update-oil-data.js 生成 @2026-12-18T02:26:59.366Z
-- 主源 新浪财经外盘期货日线收盘价 (Brent OIL / WTI CL)；EIA 现货仅作交叉校验，未用于测算
-- 今日预估：启用，2026-12-18 收盘价由实时价 2026-12-18 10:26 替换后参与本轮均价
UPDATE cycle_status SET day_index=6, total_days=10, change_rate=-0.05277, carry_over=0, next_date='2026-12-24', regulated=false, k_sensitivity=55, data_as_of='2026-12-18', quote_source='新浪财经外盘期货日线收盘价 (Brent OIL / WTI CL)', r_brent=-0.05481, r_wti=-0.05074, weight_brent=0.5, updated_at='2026-12-18 10:26' WHERE cycle_key='current';
