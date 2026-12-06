(function () {
  "use strict";

  let DATA = window.INFLATION_DATA;
  if (!DATA || !DATA.series) {
    document.body.innerHTML =
      '<div style="padding:40px;font-family:sans-serif;color:#b91c1c;">未加载到数据文件 <code>data/inflation_data.js</code>，请先运行 <code>python3 update_data.py</code>。</div>';
    return;
  }

  const COLORS = {
    blue: "#1d4ed8",
    navy: "#1e3a8a",
    red: "#dc2626",
    green: "#059669",
    amber: "#d97706",
    cyan: "#0891b2",
    purple: "#7c3aed",
    slate: "#64748b",
    rose: "#e11d48",
    teal: "#0d9488",
  };

  const state = {
    activeTarget: "all",
    range: "5Y", // 1Y | 3Y | 5Y | 10Y | MAX
    heatmapYear: null, // defaults to latest available year (current year)
    heatmapCollapsed: new Set(["CUSR0000SAS4"]), // default: show 5 levels (depth 0..4), fold level-6 items under Transportation Services
    compCollapsed: new Set(["CUSR0000SAS4"]), // default: show 5 levels in CPI panorama monitor table
    momentumSid: "CPILFESL",
    drilldownSid: "CPILFESL",
    precovidMonths: 36, // 18 | 36 | 60 | 0 (since 2015-01)
    breakevenFreq: "monthly", // monthly | daily
    housingShift: true,
    attrMode: "all", // all | summary | sticky_only | flex_only
    attrEnabled: {
      sticky_shelter: true,
      sticky_other_svc: true,
      sticky_medical: true,
      sticky_food_away: true,
      sticky_motor_ins: true,
      flex_energy_comm: true,
      flex_energy_svc: true,
      flex_food_home: true,
      flex_new_veh: true,
      flex_used_veh: true,
      flex_apparel: true,
      flex_airfare: true,
      flex_other_goods: true,
    },
    forecast: {
      shelter: 0.28,
      supercore: 0.25,
      goods: 0.05,
      foodEnergy: 0.15,
      sigma: 1.0,
    },
    lastForecastRows: [],
  };

  const charts = {};

  // Helpers
  function getSeries(sid) {
    return DATA.series[sid] || null;
  }

  function latestValidPoint(s, field = "yoy") {
    if (!s || !s.points || !s.points.length) return null;
    for (let i = s.points.length - 1; i >= 0; i--) {
      const v = s.points[i][field];
      if (v !== null && v !== undefined && !Number.isNaN(v)) return s.points[i];
    }
    return null;
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(() => el.classList.remove("show"), 2000);
  }

  function calcPercentile5Y(s, field = "yoy") {
    if (!s || !s.points || !s.points.length) return null;
    const recent = s.points.slice(-60).map((p) => p[field]).filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
    if (recent.length < 6) return null;
    const cur = recent[recent.length - 1];
    const le = recent.filter((v) => v <= cur).length;
    return Math.round((le / recent.length) * 100);
  }

  function renderMetricPillHtml({ name, valStr, chgStr = "", chgCls = "flat", subStr = "", pct = null }) {
    let pctHtml = "";
    if (pct !== null && pct !== undefined) {
      const badgeCls = pct >= 70 ? "pct-high" : pct <= 30 ? "pct-low" : "pct-mid";
      pctHtml = `
        <div class="pct-wrap">
          <div class="pct-track">
            <div class="pct-fill" style="width:${pct}%"></div>
            <div class="pct-dot" style="left:${pct}%"></div>
          </div>
          <span class="pct-badge ${badgeCls}">5Y ${pct}%分位</span>
        </div>
      `;
    }
    return `
      <div class="metric-pill">
        <div class="m-name">${name}</div>
        <div class="m-main">
          <span class="m-close">${valStr}</span>
          ${chgStr ? `<span class="m-wow ${chgCls}">${chgStr}</span>` : ""}
        </div>
        ${subStr ? `<div class="m-sub">${subStr}</div>` : ""}
        ${pctHtml}
      </div>
    `;
  }

  function fmt(v, digits = 2, suffix = "%") {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    return Number(v).toFixed(digits) + suffix;
  }

  function fmtSigned(v, digits = 2, suffix = "%") {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    const n = Number(v);
    const sign = n > 0 ? "+" : "";
    return sign + n.toFixed(digits) + suffix;
  }

  function rangeMonths(rangeKey) {
    if (rangeKey === "1Y") return 13;
    if (rangeKey === "3Y") return 37;
    if (rangeKey === "5Y") return 61;
    if (rangeKey === "10Y") return 121;
    return 9999;
  }

  function sliceByRange(points, rangeKey = state.range) {
    if (!points || !points.length) return [];
    const n = rangeMonths(rangeKey);
    return n >= points.length ? points : points.slice(points.length - n);
  }

  function addMonths(ym, delta) {
    const [y, m] = ym.split("-").map(Number);
    const total = y * 12 + (m - 1) + delta;
    const ny = Math.floor(total / 12);
    const nm = (total % 12) + 1;
    return `${String(ny).padStart(4, "0")}-${String(nm).padStart(2, "0")}`;
  }

  function alignSeries(sids, extractor, rangeKey = state.range) {
    const dateSet = new Set();
    const maps = {};
    sids.forEach((sid) => {
      const s = getSeries(sid);
      const m = {};
      if (s && s.points) {
        s.points.forEach((p) => {
          const val = extractor(p, sid);
          if (val !== null && val !== undefined) {
            m[p.date] = val;
            dateSet.add(p.date);
          }
        });
      }
      maps[sid] = m;
    });
    let dates = Array.from(dateSet).sort();
    const n = rangeMonths(rangeKey);
    if (n < dates.length) dates = dates.slice(dates.length - n);
    const aligned = {};
    sids.forEach((sid) => {
      aligned[sid] = dates.map((d) => (d in maps[sid] ? maps[sid][d] : null));
    });
    return { dates, aligned };
  }

  function getChart(id) {
    const el = document.getElementById(id);
    if (!el) return null;
    if (!charts[id]) {
      charts[id] = echarts.init(el, null, { renderer: "canvas" });
    }
    return charts[id];
  }

  function baseChartOption({ dates, series, yName = "%", targetLine = null, targetLabel = null, dualY = null, showZoom = true }) {
    const yAxes = [
      {
        type: "value",
        name: yName,
        nameGap: 12,
        nameTextStyle: { color: "#64748b", fontSize: 11, align: "left" },
        axisLabel: { color: "#64748b", fontSize: 11 },
        splitLine: { lineStyle: { color: "#eef2f6", type: "dashed" } },
      },
    ];
    if (dualY) {
      yAxes.push({
        type: "value",
        name: dualY,
        nameGap: 12,
        nameTextStyle: { color: "#64748b", fontSize: 11, align: "right" },
        axisLabel: { color: "#64748b", fontSize: 11 },
        splitLine: { show: false },
      });
    }

    const hasLineSeries = series.some((s) => !s.type || s.type === "line");
    const enrichedSeries = series.map((s, idx) => {
      const copy = Object.assign(
        {
          type: "line",
          smooth: 0.15,
          showSymbol: false,
          symbolSize: 5,
          connectNulls: false,
          lineStyle: { width: 2 },
        },
        s
      );
      if (copy.type === "line" && copy.endLabel === undefined) {
        const lineColor = (copy.itemStyle && copy.itemStyle.color) || (copy.lineStyle && copy.lineStyle.color) || "#334155";
        const isRightAxis = copy.yAxisIndex === 1;
        const unitStr = isRightAxis ? String(dualY || "") : String(yName || "");
        const fmtEndVal = (val) => {
          if (val === null || val === undefined || Number.isNaN(Number(val))) return "";
          const n = Number(val);
          if (unitStr.includes("$")) return `$${n.toFixed(1)}`;
          if (unitStr.includes("千套")) return `${Math.round(n)}`;
          return `${n.toFixed(2)}%`;
        };
        copy.endLabel = {
          show: true,
          distance: dualY ? -4 : 6,
          align: dualY ? "right" : "left",
          verticalAlign: dualY ? "bottom" : "middle",
          fontSize: 10.5,
          fontWeight: 600,
          color: lineColor,
          backgroundColor: "rgba(255, 255, 255, 0.88)",
          padding: [1, 3],
          borderRadius: 3,
          formatter: (params) => {
            const v = Array.isArray(params.value) ? params.value[1] : params.value;
            return fmtEndVal(v);
          },
        };
        copy.labelLayout = { moveOverlap: "shiftY" };
      }
      if (idx === 0 && targetLine !== null) {
        const refLabel = targetLabel || (targetLine === 2.0 ? "Fed 2% Target" : `参考线 ${targetLine}%`);
        copy.markLine = {
          silent: true,
          symbol: "none",
          z: 1,
          lineStyle: { color: "#94a3b8", type: "dashed", width: 1.2 },
          label: {
            formatter: refLabel,
            position: "insideStartTop",
            distance: 4,
            color: "#64748b",
            fontWeight: 500,
            fontSize: 9.5,
            backgroundColor: "rgba(255, 255, 255, 0.85)",
            padding: [1, 4],
            borderRadius: 3,
          },
          data: [{ yAxis: targetLine }],
        };
      }
      return copy;
    });

    return {
      animationDuration: 350,
      tooltip: {
        trigger: "axis",
        backgroundColor: "rgba(15, 23, 42, 0.94)",
        borderColor: "#334155",
        borderWidth: 1,
        textStyle: { color: "#f8fafc", fontSize: 12 },
        axisPointer: { type: "cross", lineStyle: { color: "#94a3b8", type: "dashed" } },
      },
      legend: {
        type: "plain",
        top: 0,
        left: 0,
        right: 8,
        itemGap: 10,
        icon: "roundRect",
        itemWidth: 11,
        itemHeight: 3,
        textStyle: { color: "#334155", fontSize: 11 },
      },
      grid: {
        left: 52,
        right: dualY ? 60 : hasLineSeries ? 62 : 18,
        top:
          series.length >= 10
            ? 78
            : series.length >= 4 || series.reduce((a, s) => a + (s.name ? s.name.length : 0), 0) > 34
            ? 70
            : 52,
        bottom: showZoom ? 48 : 28,
      },
      xAxis: {
        type: "category",
        data: dates,
        axisLine: { lineStyle: { color: "#cbd5e1" } },
        axisLabel: { color: "#64748b", fontSize: 11 },
      },
      yAxis: yAxes,
      dataZoom: showZoom
        ? [
            { type: "inside", throttle: 50 },
            {
              type: "slider",
              height: 18,
              bottom: 6,
              borderColor: "#e2e8f0",
              backgroundColor: "#f8fafc",
              fillerColor: "rgba(29, 78, 216, 0.12)",
              handleStyle: { color: "#1d4ed8" },
              textStyle: { color: "#64748b", fontSize: 10 },
            },
          ]
        : [],
      series: enrichedSeries,
    };
  }

  // 1. Header, Executive Summary & 4x2 KPI Grid
  function renderHeaderAndKpis() {
    const elCpi = document.getElementById("metaLatestCpi");
    const elPce = document.getElementById("metaLatestPce");
    const elUpd = document.getElementById("metaUpdatedAt");
    const elPill = document.getElementById("execStatusPill");
    const elExecPeriod = document.getElementById("execPeriod");
    if (elCpi) elCpi.textContent = DATA.latest_cpi_month || "—";
    if (elPce) elPce.textContent = DATA.latest_pce_month || "—";
    if (elUpd) elUpd.textContent = DATA.generated_at_local || "—";
    if (elPill) elPill.textContent = `FRED ${DATA.ok_count}/${DATA.total_count} 正常`;
    if (elExecPeriod) {
      elExecPeriod.textContent = `· 最新发布：CPI ${DATA.latest_cpi_month || "—"} / PCE ${DATA.latest_pce_month || "—"}`;
    }

    // Helper to get latest non-null yoy point
    const latestYoyPt = (sid) => {
      const s = getSeries(sid);
      if (!s || !s.points) return null;
      const pts = s.points.filter((p) => p.yoy !== null && p.yoy !== undefined);
      return pts.length ? pts[pts.length - 1] : null;
    };

    // Populate Executive Summary (4 cards)
    const execGrid = document.getElementById("execGrid");
    if (execGrid) {
      const core = getSeries("CPILFESL");
      const sh = getSeries("CUSR0000SAH1");
      const sup = getSeries("CUSR0000SASL2RS");
      const t5y5y = getSeries("T5YIFR");
      const tips10 = getSeries("DFII10");
      const wage = getSeries("CES0500000003");
      const cpiYoy = latestYoyPt("CPIAUCSL");
      const coreYoy = latestYoyPt("CPILFESL");
      const pceYoy = latestYoyPt("PCEPILFE");

      const coreDt = (core && core.latest && core.latest.date) || "—";
      const shDt = (sh && sh.latest && sh.latest.date) || "—";
      const supDt = (sup && sup.latest && sup.latest.date) || "—";
      const wageDt = (wage && wage.latest && wage.latest.date) || "—";
      const t5Dt = (t5y5y && t5y5y.latest && t5y5y.latest.date) || "—";
      const tipsDt = (tips10 && tips10.latest && tips10.latest.date) || "—";

      execGrid.innerHTML = `
        <div class="exec-item">
          <span class="tag">核心主线</span>
          <strong>${coreDt}</strong> 核心 CPI 环比 <strong>${fmtSigned(core && core.latest && core.latest.mom, 2)}</strong>（3M年化 <strong>${fmt(core && core.latest && core.latest.saar_3m, 2)}</strong>，${(coreYoy && coreYoy.date) || "—"} 同比 <strong>${fmt(coreYoy && coreYoy.yoy, 2)}</strong>）；Fed 锚定的 <strong>${(pceYoy && pceYoy.date) || "—"}</strong> 核心 PCE 同比 <strong>${fmt(pceYoy && pceYoy.yoy, 2)}</strong>，${(cpiYoy && cpiYoy.date) || "—"} 总体 CPI 同比 <strong>${fmt(cpiYoy && cpiYoy.yoy, 2)}</strong>。
        </div>
        <div class="exec-item">
          <span class="tag">结构拆解</span>
          <strong>${shDt}</strong> 房租 Shelter 环比 <strong>${fmtSigned(sh && sh.latest && sh.latest.mom, 2)}</strong>（3M年化 <strong>${fmt(sh && sh.latest && sh.latest.saar_3m, 2)}</strong>）；<strong>${supDt}</strong> 超级核心服务 Supercore 环比 <strong>${fmtSigned(sup && sup.latest && sup.latest.mom, 2)}</strong>（3M年化 <strong>${fmt(sup && sup.latest && sup.latest.saar_3m, 2)}</strong>），仍是服务通胀黏性的核心来源。
        </div>
        <div class="exec-item">
          <span class="tag">市场预期</span>
          5Y5Y 远期通胀预期报 <strong>${fmt(t5y5y && t5y5y.latest && t5y5y.latest.value, 2)}</strong>（${t5Dt}），10Y TIPS 实际利率报 <strong>${fmt(tips10 && tips10.latest && tips10.latest.value, 2)}</strong>（${tipsDt}），金融条件对中长期通胀预期维持锚定约束。
        </div>
        <div class="exec-item">
          <span class="tag">先行传导</span>
          <strong>${wageDt}</strong> 非农平均时薪环比 <strong>${fmtSigned(wage && wage.latest && wage.latest.mom, 2)}</strong>（3M年化 <strong>${fmt(wage && wage.latest && wage.latest.saar_3m, 2)}</strong>，同比 <strong>${fmt(wage && wage.latest && wage.latest.yoy, 2)}</strong>）；结合房价领先 16M 路径与多户住宅供给周期跟踪后续去通胀斜率。
        </div>
      `;
    }

    // 4x2 KPI Grid (8 cards)
    const kpiDefs = [
      { sid: "CPIAUCSL", title: "总体 CPI (YoY)", kind: "index", accent: false },
      { sid: "CPILFESL", title: "核心 CPI (YoY)", kind: "index", accent: true },
      { sid: "PCEPI", title: "总体 PCE (YoY)", kind: "index", accent: false },
      { sid: "PCEPILFE", title: "核心 PCE (YoY)", kind: "index", accent: true },
      { sid: "CUSR0000SASL2RS", title: "超级核心 Supercore (YoY)", kind: "index", accent: false },
      { sid: "CUSR0000SAH1", title: "房租 Shelter (YoY)", kind: "index", accent: false },
      { sid: "CES0500000003", title: "非农平均时薪 (YoY)", kind: "index", accent: false },
      { sid: "DCOILWTICO", title: "WTI 原油 ($/桶)", kind: "daily_level", accent: false },
    ];

    const wrap = document.getElementById("kpiGrid");
    if (!wrap) return;
    wrap.innerHTML = "";

    kpiDefs.forEach((def) => {
      const s = getSeries(def.sid);
      const card = document.createElement("div");
      card.className = "kpi" + (def.accent ? " accent" : "");

      let mainVal = "—";
      let deltaText = "—";
      let deltaCls = "flat";
      let dateStr = "—";
      let subHtml = "";

      if (s && s.status === "ok" && s.latest) {
        if (def.kind === "index") {
          const cur = s.latest;
          const yoyPts = s.points.filter((p) => p.yoy !== null && p.yoy !== undefined);
          const yoyCur = yoyPts.length ? yoyPts[yoyPts.length - 1] : null;
          const yoyPrev = yoyPts.length >= 2 ? yoyPts[yoyPts.length - 2] : null;

          dateStr = yoyCur ? yoyCur.date : cur.date;
          mainVal = yoyCur ? fmt(yoyCur.yoy, 2, "%") : "—";
          if (yoyCur && yoyPrev) {
            const diff = yoyCur.yoy - yoyPrev.yoy;
            deltaText = (diff > 0 ? "▲" : diff < 0 ? "▼" : "—") + Math.abs(diff * 100).toFixed(0) + "bp";
            deltaCls = diff > 0.02 ? "up" : diff < -0.02 ? "down" : "flat";
          }
          const momLabel = cur.yoy === null ? `${cur.date.slice(5)}月MoM` : "MoM";
          subHtml = `
            <span>${momLabel} <strong>${fmtSigned(cur.mom, 2, "%")}</strong></span>
            <span>3M <strong>${fmt(cur.saar_3m, 2, "%")}</strong></span>
            <span>6M <strong>${fmt(cur.saar_6m, 2, "%")}</strong></span>
          `;
        } else if (def.kind === "daily_level") {
          const cur = s.latest;
          const daily = s.latest_daily || cur;
          dateStr = daily.date;
          mainVal = daily.level !== null && daily.level !== undefined ? `$${Number(daily.level).toFixed(2)}` : "—";
          if (cur.yoy !== null && cur.yoy !== undefined) {
            deltaText = `YoY ${fmtSigned(cur.yoy, 1, "%")}`;
            deltaCls = cur.yoy > 1.0 ? "up" : cur.yoy < -1.0 ? "down" : "flat";
          }
          const srcTag = s.latest_source && s.latest_source.includes("NYMEX") ? "NYMEX期货" : "EIA现货";
          subHtml = `
            <span>月均 <strong>$${cur.level !== null ? Number(cur.level).toFixed(1) : "—"}</strong></span>
            <span>月环比 <strong>${fmtSigned(cur.mom, 1, "%")}</strong></span>
            <span>源 <strong>${srcTag}</strong></span>
          `;
        } else {
          const cur = s.latest;
          const prev = s.prev;
          dateStr = cur.date;
          mainVal = fmt(cur.value, 2, "%");
          if (cur.value !== null && prev && prev.value !== null) {
            const diff = cur.value - prev.value;
            deltaText = (diff > 0 ? "▲" : diff < 0 ? "▼" : "—") + Math.abs(diff * 100).toFixed(0) + "bp";
            deltaCls = diff > 0.01 ? "up" : diff < -0.01 ? "down" : "flat";
          }
          const preMean = s.pre_covid ? s.pre_covid.mean : null;
          subHtml = `
            <span>15–19均值 <strong>${fmt(preMean, 2, "%")}</strong></span>
            <span>TIPS市场</span>
          `;
        }
      }

      card.innerHTML = `
        <div class="label-row">
          <span class="label">${def.title}</span>
          <span class="dt">${dateStr}</span>
        </div>
        <div class="val-row">
          <span class="val">${mainVal}</span>
          <span class="chg ${deltaCls}">${deltaText}</span>
        </div>
        <div class="sub">${subHtml}</div>
      `;
      wrap.appendChild(card);
    });
  }

  // 2. Module 1: Overview & Momentum
  function renderOverviewTab() {
    const core = getSeries("CPILFESL");
    const pce = getSeries("PCEPILFE");
    const hl = document.getElementById("overviewHeadline");
    if (hl && core && core.latest) {
      const cYoyPts = core.points.filter((p) => p.yoy !== null && p.yoy !== undefined);
      const pYoyPts = pce && pce.points ? pce.points.filter((p) => p.yoy !== null && p.yoy !== undefined) : [];
      const cYoy = cYoyPts.length ? cYoyPts[cYoyPts.length - 1] : null;
      const pYoy = pYoyPts.length ? pYoyPts[pYoyPts.length - 1] : null;
      hl.innerHTML = `最新核心 CPI（${core.latest.date}）季调环比 ${fmtSigned(core.latest.mom, 2)}，3M 年化 ${fmt(core.latest.saar_3m, 2)}，6M 年化 ${fmt(core.latest.saar_6m, 2)}，最近有效同比 ${fmt(cYoy && cYoy.yoy, 2)}（${(cYoy && cYoy.date) || "—"}）；核心 PCE 同比 ${fmt(pYoy && pYoy.yoy, 2)}（${(pYoy && pYoy.date) || "—"}），距 Fed 2.0% 目标仍有 ${pYoy ? fmt(pYoy.yoy - 2.0, 2, "pp") : "—"}。`;
    }

    // Chart 1: CPI vs PCE YoY (CPI = Blue, PCE = Orange; Headline = Solid, Core = Dashed)
    const yoyData = alignSeries(["CPIAUCSL", "CPILFESL", "PCEPI", "PCEPILFE"], (p) => p.yoy);
    getChart("chart-overview-yoy").setOption(
      baseChartOption({
        dates: yoyData.dates,
        targetLine: 2.0,
        series: [
          { name: "总体 CPI 同比", data: yoyData.aligned.CPIAUCSL, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.3, type: "solid" } },
          { name: "核心 CPI 同比", data: yoyData.aligned.CPILFESL, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.1, type: "dashed" } },
          { name: "总体 PCE 同比", data: yoyData.aligned.PCEPI, itemStyle: { color: "#ea580c" }, lineStyle: { width: 2.3, type: "solid" } },
          { name: "核心 PCE 同比", data: yoyData.aligned.PCEPILFE, itemStyle: { color: "#ea580c" }, lineStyle: { width: 2.1, type: "dashed" } },
        ],
      }),
      true
    );

    renderMomentumChart();
    renderHeatmapChart();
  }

  function renderMomentumChart() {
    const s = getSeries(state.momentumSid);
    if (!s || !s.points) return;
    const titleEl = document.getElementById("momentumChartTitle");
    if (titleEl) {
      titleEl.textContent = `${s.meta.name} 短期年化动能 (3M / 6M SAAR %)`;
    }
    const pts = sliceByRange(s.points);
    const dates = pts.map((p) => p.date);
    getChart("chart-overview-momentum").setOption(
      baseChartOption({
        dates,
        targetLine: 2.0,
        series: [
          { name: "3个月年化 (3M SAAR)", data: pts.map((p) => p.saar_3m), itemStyle: { color: COLORS.red }, lineStyle: { width: 2.3 } },
          { name: "6个月年化 (6M SAAR)", data: pts.map((p) => p.saar_6m), itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.3 } },
        ],
      }),
      true
    );
  }

  function renderHeatmapChart() {
    // Official BLS CPI-U hierarchical tree (depths 0..5 -> 6 levels total; default displays 5 levels)
    const heatmapTree = [
      { sid: "CPIAUCSL", parent: null, level: 0, label: "总体 CPI (All items)" },
      { sid: "CPILFESL", parent: "CPIAUCSL", level: 1, label: "核心 CPI (Core)" },
      { sid: "CUSR0000SASLE", parent: "CPILFESL", level: 2, label: "核心服务" },
      { sid: "CUSR0000SAH1", parent: "CUSR0000SASLE", level: 3, label: "房租 Shelter" },
      { sid: "CUSR0000SEHC", parent: "CUSR0000SAH1", level: 4, label: "业主等价租金 OER" },
      { sid: "CUSR0000SEHA", parent: "CUSR0000SAH1", level: 4, label: "主要居所租金 RPR" },
      { sid: "CUSR0000SASL2RS", parent: "CUSR0000SASLE", level: 3, label: "超级核心 Supercore" },
      { sid: "CUSR0000SAS4", parent: "CUSR0000SASL2RS", level: 4, label: "交通服务" },
      { sid: "CUSR0000SETE", parent: "CUSR0000SAS4", level: 5, label: "汽车保险" },
      { sid: "CUSR0000SETG01", parent: "CUSR0000SAS4", level: 5, label: "机票" },
      { sid: "CUSR0000SAM2", parent: "CUSR0000SASL2RS", level: 4, label: "医疗服务" },
      { sid: "CUSR0000SACL1E", parent: "CPILFESL", level: 2, label: "核心商品" },
      { sid: "CUSR0000SETA01", parent: "CUSR0000SACL1E", level: 3, label: "新车" },
      { sid: "CUSR0000SETA02", parent: "CUSR0000SACL1E", level: 3, label: "二手车" },
      { sid: "CPIUFDSL", parent: "CPIAUCSL", level: 1, label: "食品 (Food)" },
      { sid: "CUSR0000SAF11", parent: "CPIUFDSL", level: 2, label: "居家食品" },
      { sid: "CUSR0000SAF115", parent: "CUSR0000SAF11", level: 3, label: "其他居家食品" },
      { sid: "CUSR0000SAF112", parent: "CUSR0000SAF11", level: 3, label: "肉禽鱼蛋" },
      { sid: "CUSR0000SAF113", parent: "CUSR0000SAF11", level: 3, label: "果蔬" },
      { sid: "CUSR0000SAF111", parent: "CUSR0000SAF11", level: 3, label: "谷物与烘焙" },
      { sid: "CUSR0000SAF114", parent: "CUSR0000SAF11", level: 3, label: "非酒精饮料" },
      { sid: "CUSR0000SEFJ", parent: "CUSR0000SAF11", level: 3, label: "乳制品" },
      { sid: "CUUR0000SEFV", parent: "CPIUFDSL", level: 2, label: "外出就餐" },
      { sid: "CUUR0000SEFV02", parent: "CUUR0000SEFV", level: 3, label: "快餐与简餐" },
      { sid: "CUUR0000SEFV01", parent: "CUUR0000SEFV", level: 3, label: "全服务餐厅" },
      { sid: "CPIENGSL", parent: "CPIAUCSL", level: 1, label: "能源 (Energy)" },
      { sid: "CUSR0000SEHF", parent: "CPIENGSL", level: 2, label: "能源服务" },
      { sid: "CUSR0000SEHF01", parent: "CUSR0000SEHF", level: 3, label: "电力" },
      { sid: "CUSR0000SEHF02", parent: "CUSR0000SEHF", level: 3, label: "管道燃气服务" },
      { sid: "CUSR0000SACE", parent: "CPIENGSL", level: 2, label: "能源商品" },
      { sid: "CUSR0000SETB01", parent: "CUSR0000SACE", level: 3, label: "汽油（全部类型）" },
      { sid: "CUUR0000SEHE01", parent: "CUSR0000SACE", level: 3, label: "取暖油" },
    ].filter((node) => getSeries(node.sid) && getSeries(node.sid).status === "ok");

    const refCore = getSeries("CPILFESL");
    if (!refCore || !refCore.points.length) return;

    // Identify parent nodes that have children
    const hasChildren = new Set();
    const nodeBySid = {};
    heatmapTree.forEach((n) => {
      nodeBySid[n.sid] = n;
      if (n.parent) hasChildren.add(n.parent);
    });

    const isVisible = (node) => {
      let cur = node.parent;
      while (cur) {
        if (state.heatmapCollapsed.has(cur)) return false;
        cur = nodeBySid[cur] ? nodeBySid[cur].parent : null;
      }
      return true;
    };

    // Collect available years (latest year + past 5 years = 6 choices)
    const allYears = Array.from(new Set(refCore.points.map((p) => p.date.slice(0, 4)))).sort().reverse();
    const selectableYears = allYears.slice(0, 6);
    const latestYear = selectableYears[0];
    if (!state.heatmapYear || !selectableYears.includes(state.heatmapYear)) {
      state.heatmapYear = latestYear;
    }

    // Filter months to selected year and reverse so LATEST month is on the LEFT
    const months = refCore.points
      .map((p) => p.date)
      .filter((d) => d.startsWith(state.heatmapYear + "-"))
      .sort()
      .reverse();

    const titleEl = document.getElementById("heatmapChartTitle");
    if (titleEl) {
      const yearTag = state.heatmapYear === latestYear ? `${state.heatmapYear} 年（当年）` : `${state.heatmapYear} 年`;
      titleEl.textContent = `CPI 主要分项月度环比热力矩阵（${yearTag} · 红涨绿跌 · 点击父项可展开/收起）`;
    }

    // Cell background/text color: strictly centered at 0 (>0 red, <0 green), uniform dark text
    const isIntl = document.body.classList.contains("scheme-intl");
    const cellStyle = (v) => {
      if (v === null || v === undefined || Math.abs(v) < 0.005) {
        return "background:#f8fafc;color:#0f172a;";
      }
      const mag = Math.min(1, Math.pow(Math.abs(v) / 1.0, 0.62));
      const alpha = Number((0.10 + mag * 0.42).toFixed(2));
      const isUp = v > 0;
      const useRed = isIntl ? !isUp : isUp;
      const bg = useRed ? `rgba(220,38,38,${alpha})` : `rgba(22,163,74,${alpha})`;
      return `background:${bg};color:#0f172a;`;
    };

    const visibleNodes = heatmapTree.filter(isVisible);

    const headerCells = months.map((m) => `<th>${m}</th>`).join("");
    const bodyRows = visibleNodes
      .map((node) => {
        const s = getSeries(node.sid);
        const meta = s.meta;
        const w = meta.cpi_weight;
        const wStr = w !== null && w !== undefined ? `(${w.toFixed(1)}%)` : "";
        const mean = s.pre_covid && s.pre_covid.mom_mean !== null ? s.pre_covid.mom_mean : null;
        const byDate = {};
        s.points.forEach((p) => (byDate[p.date] = p.mom));

        const isParent = hasChildren.has(node.sid);
        const collapsed = state.heatmapCollapsed.has(node.sid);
        const indentPx = node.level * 14;
        const iconHtml = isParent
          ? `<span class="hm-toggle" aria-label="展开或收起">${collapsed ? "▸" : "▾"}</span>`
          : `<span class="hm-leaf-dot">•</span>`;

        const dataTds = months
          .map((m) => {
            const v = byDate[m];
            if (v === null || v === undefined) {
              return `<td class="hm-cell empty">—</td>`;
            }
            const tip = `${meta.name} (${m})\n官方 BLS 权重：${w !== null && w !== undefined ? w.toFixed(2) + "%" : "—"}\n月环比 MoM：${fmtSigned(v, 2, "%")}\n15–19 月均：${fmtSigned(mean, 2, "%")}`;
            return `<td class="hm-cell" style="${cellStyle(v)}" title="${tip}">${fmtSigned(v, 2, "")}</td>`;
          })
          .join("");

        return `
          <tr class="hm-row lvl-${node.level}${isParent ? " is-parent" : ""}" data-sid="${node.sid}">
            <td class="hm-name" data-toggle="${isParent ? node.sid : ""}">
              <div class="hm-tree-cell" style="padding-left:${indentPx}px">
                ${iconHtml}
                <span class="hm-label-text">${node.label}</span>
                <span class="hm-wt">${wStr}</span>
              </div>
            </td>
            ${dataTds}
          </tr>
        `;
      })
      .join("");

    const container = document.getElementById("chart-overview-heatmap");
    if (container) {
      container.innerHTML = `
        <table class="hm-table">
          <thead>
            <tr>
              <th class="hm-col-name">分项层级（BLS 权重）</th>
              ${headerCells}
            </tr>
          </thead>
          <tbody>
            ${bodyRows}
          </tbody>
        </table>
      `;

      container.querySelectorAll("td.hm-name[data-toggle]").forEach((td) => {
        const sid = td.dataset.toggle;
        if (!sid) return;
        td.addEventListener("click", () => {
          if (state.heatmapCollapsed.has(sid)) {
            state.heatmapCollapsed.delete(sid);
          } else {
            state.heatmapCollapsed.add(sid);
          }
          renderHeatmapChart();
        });
      });
    }

    // Sync Default 5-Level / Expand All / Top-Level button active state
    const btnDef5 = document.getElementById("btnHeatmapDefault5");
    const btnExp = document.getElementById("btnHeatmapExpandAll");
    const btnCol = document.getElementById("btnHeatmapCollapseSub");
    if (btnDef5 && btnExp && btnCol) {
      const isDef5 = state.heatmapCollapsed.size === 1 && state.heatmapCollapsed.has("CUSR0000SAS4");
      const isAll = state.heatmapCollapsed.size === 0;
      btnDef5.classList.toggle("active", isDef5);
      btnExp.classList.toggle("active", isAll);
      btnCol.classList.toggle("active", !isDef5 && !isAll);
    }

    // Render Year Selector Bar below the heatmap (Current year + Past 5 years)
    const yearBar = document.getElementById("heatmapYearBar");
    if (yearBar) {
      yearBar.innerHTML = `
        <span class="year-selector-label">查看历史年度（当年及过去 5 年，最新月份靠左）：</span>
        <div class="year-selector-pills">
          ${selectableYears
            .map(
              (yr) =>
                `<button class="year-pill${yr === state.heatmapYear ? " active" : ""}" data-year="${yr}">${yr}${yr === latestYear ? " (当年)" : ""}</button>`
            )
            .join("")}
        </div>
      `;
      yearBar.querySelectorAll(".year-pill").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.heatmapYear = btn.dataset.year;
          renderHeatmapChart();
        });
      });
    }
  }

  // 3. Tab 02: CPI Components & Attribution
  function renderComponentsTab() {
    renderAttributionChart();
    renderComponentsTable();
    renderComponentDrilldown(state.drilldownSid);
  }

  function renderAttributionChart() {
    const raw = DATA.cpi_attribution || [];
    if (!raw.length) return;
    const pts = sliceByRange(raw);
    const dates = pts.map((p) => p.date);

    const defs = [
      { key: "sticky_shelter", group: "sticky", name: "[黏性] 房租", color: "#1d4ed8" },
      { key: "sticky_other_svc", group: "sticky", name: "[黏性] 其他核心服务", color: "#4f46e5" },
      { key: "sticky_medical", group: "sticky", name: "[黏性] 医疗服务", color: "#7c3aed" },
      { key: "sticky_food_away", group: "sticky", name: "[黏性] 外出就餐", color: "#0284c7" },
      { key: "sticky_motor_ins", group: "sticky", name: "[黏性] 汽车保险", color: "#0ea5e9" },
      { key: "flex_energy_comm", group: "flex", name: "[弹性] 能源商品", color: "#dc2626" },
      { key: "flex_energy_svc", group: "flex", name: "[弹性] 能源服务", color: "#ea580c" },
      { key: "flex_food_home", group: "flex", name: "[弹性] 居家食品", color: "#f59e0b" },
      { key: "flex_new_veh", group: "flex", name: "[弹性] 新车", color: "#d97706" },
      { key: "flex_used_veh", group: "flex", name: "[弹性] 二手车", color: "#e11d48" },
      { key: "flex_apparel", group: "flex", name: "[弹性] 服装", color: "#db2777" },
      { key: "flex_airfare", group: "flex", name: "[弹性] 机票", color: "#f97316" },
      { key: "flex_other_goods", group: "flex", name: "[弹性] 其他核心商品", color: "#14b8a6" },
    ];

    let series = [];
    if (state.attrMode === "summary") {
      series = [
        {
          name: "黏性 CPI 合计 (65.3%)",
          type: "bar",
          stack: "cpi",
          barMaxWidth: 22,
          itemStyle: { color: "#1d4ed8" },
          data: pts.map((p) => p.sticky_total),
        },
        {
          name: "弹性 CPI 合计 (34.7%)",
          type: "bar",
          stack: "cpi",
          barMaxWidth: 22,
          itemStyle: { color: "#ea580c" },
          data: pts.map((p) => p.flex_total),
        },
      ];
    } else {
      const enabledDefs = defs.filter((d) => state.attrEnabled[d.key]);
      series = enabledDefs.map((d) => ({
        name: d.name,
        type: "bar",
        stack: "cpi",
        barMaxWidth: 22,
        itemStyle: { color: d.color },
        data: pts.map((p) => p[d.key]),
      }));

      // If user selected a subset of items, plot their combined sum as a clear dashed line
      if (enabledDefs.length > 0 && enabledDefs.length < defs.length) {
        const sumData = pts.map((p) => {
          const s = enabledDefs.reduce((acc, d) => acc + (p[d.key] || 0), 0);
          return Number(s.toFixed(3));
        });
        const sumLabel =
          state.attrMode === "sticky_only"
            ? "黏性 CPI 贡献合计 (pp)"
            : state.attrMode === "flex_only"
            ? "弹性 CPI 贡献合计 (pp)"
            : "已选分项贡献合计 (pp)";
        series.push({
          name: sumLabel,
          type: "line",
          smooth: 0.15,
          showSymbol: false,
          itemStyle: { color: state.attrMode === "flex_only" ? "#ea580c" : "#1d4ed8" },
          lineStyle: { width: 2.0, type: "dashed", color: state.attrMode === "flex_only" ? "#ea580c" : "#1d4ed8" },
          data: sumData,
          z: 9,
        });
      }
    }

    series.push({
      name: "总体 CPI 实际环比 (%)",
      type: "line",
      smooth: 0.15,
      showSymbol: true,
      symbolSize: 4,
      itemStyle: { color: "#0f172a" },
      lineStyle: { width: 2.2, color: "#0f172a" },
      data: pts.map((p) => p.headline_mom),
      z: 10,
    });

    getChart("chart-core-attribution").setOption(
      baseChartOption({ dates, series, yName: "百分点 pp / %", showZoom: true }),
      true
    );
  }

  // Official BLS CPI-U hierarchical tree (depths 0..5 -> 6 levels total; matches BLS Table 1 & Relative Importance)
  const BLS_CPI_TREE = [
    { sid: "CPIAUCSL", parent: null, level: 0, label: "总体 CPI (All items)" },
    { sid: "CPILFESL", parent: "CPIAUCSL", level: 1, label: "核心 CPI (All items less food and energy)" },
    { sid: "CUSR0000SASLE", parent: "CPILFESL", level: 2, label: "核心服务 (Services less energy services)" },
    { sid: "CUSR0000SAH1", parent: "CUSR0000SASLE", level: 3, label: "房租 (Shelter)" },
    { sid: "CUSR0000SEHC", parent: "CUSR0000SAH1", level: 4, label: "业主等价租金 (OER)" },
    { sid: "CUSR0000SEHA", parent: "CUSR0000SAH1", level: 4, label: "主要居所租金 (Rent of primary residence)" },
    { sid: "CUSR0000SASL2RS", parent: "CUSR0000SASLE", level: 3, label: "超级核心服务 (Services less rent of shelter)" },
    { sid: "CUSR0000SAS4", parent: "CUSR0000SASL2RS", level: 4, label: "交通服务 (Transportation services)" },
    { sid: "CUSR0000SETE", parent: "CUSR0000SAS4", level: 5, label: "汽车保险 (Motor vehicle insurance)" },
    { sid: "CUSR0000SETG01", parent: "CUSR0000SAS4", level: 5, label: "机票 (Airline fares)" },
    { sid: "CUSR0000SAM2", parent: "CUSR0000SASL2RS", level: 4, label: "医疗服务 (Medical care services)" },
    { sid: "CUSR0000SACL1E", parent: "CPILFESL", level: 2, label: "核心商品 (Commodities less food and energy)" },
    { sid: "CUSR0000SETA01", parent: "CUSR0000SACL1E", level: 3, label: "新车 (New vehicles)" },
    { sid: "CUSR0000SETA02", parent: "CUSR0000SACL1E", level: 3, label: "二手车与卡车 (Used cars and trucks)" },
    { sid: "CPIAPPSL", parent: "CUSR0000SACL1E", level: 3, label: "服装 (Apparel)" },
    { sid: "CPIUFDSL", parent: "CPIAUCSL", level: 1, label: "食品 (Food)" },
    { sid: "CUSR0000SAF11", parent: "CPIUFDSL", level: 2, label: "居家食品 (Food at home)" },
    { sid: "CUSR0000SAF115", parent: "CUSR0000SAF11", level: 3, label: "其他居家食品 (Other food at home)" },
    { sid: "CUSR0000SAF112", parent: "CUSR0000SAF11", level: 3, label: "肉禽鱼蛋 (Meats, poultry, fish, and eggs)" },
    { sid: "CUSR0000SAF113", parent: "CUSR0000SAF11", level: 3, label: "果蔬 (Fruits and vegetables)" },
    { sid: "CUSR0000SAF111", parent: "CUSR0000SAF11", level: 3, label: "谷物与烘焙 (Cereals and bakery products)" },
    { sid: "CUSR0000SAF114", parent: "CUSR0000SAF11", level: 3, label: "非酒精饮料 (Nonalcoholic beverages)" },
    { sid: "CUSR0000SEFJ", parent: "CUSR0000SAF11", level: 3, label: "乳制品 (Dairy and related products)" },
    { sid: "CUUR0000SEFV", parent: "CPIUFDSL", level: 2, label: "外出就餐 (Food away from home)" },
    { sid: "CUUR0000SEFV02", parent: "CUUR0000SEFV", level: 3, label: "快餐与简餐 (Limited service meals)" },
    { sid: "CUUR0000SEFV01", parent: "CUUR0000SEFV", level: 3, label: "全服务餐厅 (Full service meals)" },
    { sid: "CPIENGSL", parent: "CPIAUCSL", level: 1, label: "能源 (Energy)" },
    { sid: "CUSR0000SEHF", parent: "CPIENGSL", level: 2, label: "能源服务 (Energy services)" },
    { sid: "CUSR0000SEHF01", parent: "CUSR0000SEHF", level: 3, label: "电力 (Electricity)" },
    { sid: "CUSR0000SEHF02", parent: "CUSR0000SEHF", level: 3, label: "管道燃气服务 (Utility piped gas service)" },
    { sid: "CUSR0000SACE", parent: "CPIENGSL", level: 2, label: "能源商品 (Energy commodities)" },
    { sid: "CUSR0000SETB01", parent: "CUSR0000SACE", level: 3, label: "汽油（全部类型）(Gasoline, all types)" },
    { sid: "CUUR0000SEHE01", parent: "CUSR0000SACE", level: 3, label: "取暖油 (Fuel oil)" },
  ];

  function renderComponentsTable(filterText = "") {
    const tbody = document.getElementById("componentsTbody");
    if (!tbody) return;
    tbody.innerHTML = "";

    const tree = BLS_CPI_TREE.filter((node) => {
      const s = getSeries(node.sid);
      return s && s.status === "ok" && s.latest;
    });

    const hasChildren = new Set();
    const nodeBySid = {};
    tree.forEach((n) => {
      nodeBySid[n.sid] = n;
      if (n.parent) hasChildren.add(n.parent);
    });

    const q = filterText.trim().toLowerCase();

    const isVisible = (node) => {
      if (q) return true;
      let cur = node.parent;
      while (cur) {
        if (state.compCollapsed.has(cur)) return false;
        cur = nodeBySid[cur] ? nodeBySid[cur].parent : null;
      }
      return true;
    };

    tree.forEach((node) => {
      const sid = node.sid;
      const s = getSeries(sid);
      const meta = s.meta;
      if (q) {
        const hay = `${node.label} ${meta.name} ${meta.en} ${sid}`.toLowerCase();
        if (!hay.includes(q)) return;
      }
      if (!isVisible(node)) return;

      const cur = s.latest;
      const prev = s.prev || {};
      const preMean = s.pre_covid ? s.pre_covid.mom_mean : null;
      const yoyPt = cur.yoy !== null && cur.yoy !== undefined ? cur : latestValidPoint(s, "yoy");
      const yoyVal = yoyPt ? yoyPt.yoy : null;
      const yoyTag = cur.yoy === null && yoyPt ? `<span class="sa-tag" title="因2025-10缺数，展示最近有效同比 ${yoyPt.date}">${yoyPt.date.slice(2)}</span>` : "";

      const tr = document.createElement("tr");
      if (sid === state.drilldownSid) tr.className = "selected";

      const isParent = hasChildren.has(sid);
      const isFolded = state.compCollapsed.has(sid);
      const padLeft = 8 + node.level * 16;
      const toggleHtml = isParent && !q
        ? `<button type="button" class="hm-toggle" data-sid="${sid}" title="${isFolded ? "展开下级" : "收起下级"}">${isFolded ? "▸" : "▾"}</button>`
        : `<span class="hm-leaf-dot">${node.level > 0 ? "└" : ""}</span>`;
      const weightStyle = node.level <= 1 ? "font-weight:700;color:var(--brand);" : node.level === 2 ? "font-weight:600;color:#1e293b;" : "font-weight:400;color:#334155;";

      const momCls = cur.mom !== null && preMean !== null ? (cur.mom > preMean + 0.12 ? "up" : cur.mom < preMean - 0.12 ? "down" : "") : "";
      const yoyCls = yoyVal !== null ? (yoyVal >= 3.2 ? "up" : yoyVal <= 1.8 ? "down" : "") : "";
      const pct5y = calcPercentile5Y(s, "yoy");
      const pctCls = pct5y !== null ? (pct5y >= 70 ? "pct-high" : pct5y <= 30 ? "pct-low" : "pct-mid") : "";

      tr.innerHTML = `
        <td style="padding-left:${padLeft}px;${weightStyle}">${toggleHtml}${node.label}<span class="sa-tag">${meta.sa}</span></td>
        <td class="num">${meta.cpi_weight !== null && meta.cpi_weight !== undefined ? meta.cpi_weight.toFixed(1) + "%" : "—"}</td>
        <td class="num ${momCls}">${fmtSigned(cur.mom, 2, "%")}</td>
        <td class="num">${fmtSigned(prev.mom, 2, "%")}</td>
        <td class="num">${fmt(cur.saar_3m, 2, "%")}</td>
        <td class="num">${fmt(cur.saar_6m, 2, "%")}</td>
        <td class="num ${yoyCls}">${fmt(yoyVal, 2, "%")}${yoyTag}</td>
        <td class="num">${fmtSigned(preMean, 2, "%")}</td>
        <td class="num">${pct5y !== null ? `<span class="pct-badge ${pctCls}">${pct5y}%</span>` : "—"}</td>
      `;

      const tBtn = tr.querySelector(".hm-toggle");
      if (tBtn) {
        tBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (state.compCollapsed.has(sid)) {
            state.compCollapsed.delete(sid);
          } else {
            state.compCollapsed.add(sid);
          }
          document.querySelectorAll("#compTreeBtns .range-pill").forEach((b) => b.classList.remove("active"));
          renderComponentsTable(filterText);
        });
      }

      tr.addEventListener("click", () => {
        state.drilldownSid = sid;
        tbody.querySelectorAll("tr").forEach((r) => r.classList.remove("selected"));
        tr.classList.add("selected");
        renderComponentDrilldown(sid);
      });
      tbody.appendChild(tr);
    });
  }

  function renderComponentDrilldown(sid) {
    const s = getSeries(sid);
    if (!s || !s.points) return;
    const elTitle = document.getElementById("drilldownTitle");
    if (elTitle) elTitle.textContent = `${s.meta.name} (${sid}) · 对比 2015–2019 疫情前常态`;

    const cur = s.latest || {};
    const pre = s.pre_covid || {};
    const yoyPt = cur.yoy !== null && cur.yoy !== undefined ? cur : latestValidPoint(s, "yoy");
    const yoyVal = yoyPt ? yoyPt.yoy : null;
    const yoySuffix = cur.yoy === null && yoyPt ? ` (${yoyPt.date.slice(2)})` : "";

    const makeDiffMeta = (val, base) => {
      if (val === null || val === undefined || base === null || base === undefined) {
        return { chgStr: "", chgCls: "flat" };
      }
      const d = val - base;
      const chgStr = `较疫情前 ${d >= 0 ? "+" : ""}${d.toFixed(2)}pp`;
      const chgCls = d > 0.05 ? "up" : d < -0.05 ? "down" : "flat";
      return { chgStr, chgCls };
    };

    const elStats = document.getElementById("drilldownStats");
    if (elStats) {
      const dMom = makeDiffMeta(cur.mom, pre.mom_mean);
      const d3m = makeDiffMeta(cur.saar_3m, pre.yoy_mean);
      const d6m = makeDiffMeta(cur.saar_6m, pre.yoy_mean);
      const dYoy = makeDiffMeta(yoyVal, pre.yoy_mean);
      elStats.innerHTML = [
        renderMetricPillHtml({
          name: `最新单月 MoM (${cur.date || "—"})`,
          valStr: fmtSigned(cur.mom, 2, "%"),
          chgStr: dMom.chgStr,
          chgCls: dMom.chgCls,
          subStr: `15–19 月均 ${fmtSigned(pre.mom_mean, 2, "%")} · ±1σ ${fmt(pre.mom_std, 2, "%")}`,
        }),
        renderMetricPillHtml({
          name: "3M 年化 (短期动能)",
          valStr: fmt(cur.saar_3m, 2, "%"),
          chgStr: d3m.chgStr,
          chgCls: d3m.chgCls,
          subStr: `15–19 同比均值 ${fmt(pre.yoy_mean, 2, "%")}`,
        }),
        renderMetricPillHtml({
          name: "6M 年化 (中期动能)",
          valStr: fmt(cur.saar_6m, 2, "%"),
          chgStr: d6m.chgStr,
          chgCls: d6m.chgCls,
          subStr: `15–19 同比均值 ${fmt(pre.yoy_mean, 2, "%")}`,
        }),
        renderMetricPillHtml({
          name: `最新同比 YoY${yoySuffix}`,
          valStr: fmt(yoyVal, 2, "%"),
          chgStr: dYoy.chgStr,
          chgCls: dYoy.chgCls,
          subStr: `15–19 同比均值 ${fmt(pre.yoy_mean, 2, "%")}`,
          pct: calcPercentile5Y(s, "yoy"),
        }),
      ].join("");
    }

    // Left Chart: YoY & 3M/6M SAAR vs Pre-COVID YoY Mean reference line
    const pts = sliceByRange(s.points);
    const dates = pts.map((p) => p.date);
    const preYoy = pre.yoy_mean !== null && pre.yoy_mean !== undefined ? pre.yoy_mean : null;
    const leftSeries = [
      {
        name: "同比 YoY",
        data: pts.map((p) => p.yoy),
        itemStyle: { color: COLORS.blue },
        lineStyle: { width: 2.5 },
        markLine:
          preYoy !== null
            ? {
                silent: true,
                symbol: "none",
                lineStyle: { color: "#059669", type: "dashed", width: 1.5 },
                label: {
                  formatter: `疫情前均值 ${preYoy.toFixed(2)}%`,
                  position: "insideStartTop",
                  distance: 4,
                  fontSize: 9.5,
                  color: "#047857",
                  fontWeight: 600,
                  backgroundColor: "rgba(255, 255, 255, 0.88)",
                  padding: [1, 4],
                  borderRadius: 3,
                },
                data: [{ yAxis: preYoy }],
              }
            : undefined,
      },
      { name: "3M 年化", data: pts.map((p) => p.saar_3m), itemStyle: { color: COLORS.red }, lineStyle: { width: 2.0 } },
      { name: "6M 年化", data: pts.map((p) => p.saar_6m), itemStyle: { color: COLORS.purple }, lineStyle: { width: 2.0 } },
    ];
    getChart("chart-component-drilldown").setOption(
      baseChartOption({
        dates,
        targetLine: null,
        series: leftSeries,
      }),
      true
    );

    // Right Chart: Monthly MoM Bars vs Pre-COVID Mean ± 1σ Normal Band (selectable horizon)
    const validMomPts = s.points.filter((p) => p.mom !== null && p.mom !== undefined);
    const recentPts =
      state.precovidMonths > 0
        ? validMomPts.slice(-state.precovidMonths)
        : validMomPts.filter((p) => p.date >= "2015-01");
    const rDates = recentPts.map((p) => p.date);
    const preMom = pre.mom_mean !== null && pre.mom_mean !== undefined ? pre.mom_mean : 0;
    const preStd = pre.mom_std !== null && pre.mom_std !== undefined ? pre.mom_std : 0.08;
    const bandLow = Number((preMom - preStd).toFixed(3));
    const bandHigh = Number((preMom + preStd).toFixed(3));

    const barData = recentPts.map((p) => ({
      value: p.mom,
      itemStyle: {
        color: p.mom > preMom ? "rgba(220, 38, 38, 0.82)" : "rgba(5, 150, 105, 0.82)",
        borderRadius: p.mom >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3],
      },
    }));

    getChart("chart-component-precovid").setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: "rgba(15, 23, 42, 0.94)",
          borderColor: "#334155",
          textStyle: { color: "#f8fafc", fontSize: 12 },
          formatter: (params) => {
            if (!params || !params.length) return "";
            const p0 = params[0];
            const v = Number(p0.value);
            const diff = v - preMom;
            const status = v > bandHigh ? "显著高于疫情前常态" : v < bandLow ? "低于疫情前常态" : "处于疫情前常态带内";
            return `
              <div style="font-weight:600;margin-bottom:4px;">${p0.axisValue}</div>
              <div>当月 MoM：<strong>${v >= 0 ? "+" : ""}${v.toFixed(2)}%</strong></div>
              <div>疫情前月均：${preMom >= 0 ? "+" : ""}${preMom.toFixed(2)}%（较疫情前 <strong>${diff >= 0 ? "+" : ""}${diff.toFixed(2)}pp</strong>）</div>
              <div style="color:#94a3b8;margin-top:2px;">状态：${status}</div>
            `;
          },
        },
        grid: { left: 48, right: 86, top: 44, bottom: 28 },
        legend: {
          type: "plain",
          top: 0,
          left: 0,
          textStyle: { color: "#334155", fontSize: 11 },
          data: ["单月 MoM（红=高于疫情前均值，绿=低于）"],
        },
        xAxis: {
          type: "category",
          data: rDates,
          axisLine: { lineStyle: { color: "#cbd5e1" } },
          axisLabel: { color: "#64748b", fontSize: 10.5 },
        },
        yAxis: {
          type: "value",
          name: "单月 MoM (%)",
          nameTextStyle: { color: "#64748b", fontSize: 11 },
          splitLine: { lineStyle: { color: "#eef2f6", type: "dashed" } },
          axisLabel: { color: "#64748b", fontSize: 11, formatter: "{value}%" },
        },
        series: [
          {
            name: "单月 MoM（红=高于疫情前均值，绿=低于）",
            type: "bar",
            barMaxWidth: 20,
            data: barData,
            markArea: {
              silent: true,
              itemStyle: { color: "rgba(16, 185, 129, 0.14)" },
              label: {
                show: true,
                position: "insideTopRight",
                formatter: "15–19 常态带 (±1σ)",
                fontSize: 10,
                color: "#047857",
              },
              data: [[{ yAxis: bandLow }, { yAxis: bandHigh }]],
            },
            markLine: {
              silent: true,
              symbol: "none",
              lineStyle: { color: "#059669", type: "dashed", width: 1.5 },
              label: {
                formatter: `疫情前 ${preMom >= 0 ? "+" : ""}${preMom.toFixed(2)}%`,
                position: "end",
                distance: 6,
                fontSize: 9.5,
                color: "#047857",
                fontWeight: 600,
              },
              data: [{ yAxis: preMom }],
            },
          },
        ],
      },
      true
    );

    const labelFull = s.meta.name.includes(s.meta.en) ? s.meta.name : `${s.meta.name} (${s.meta.en})`;
    const elNote = document.getElementById("drilldownNote");
    if (elNote) {
      const aboveCnt = recentPts.filter((p) => p.mom > preMom).length;
      const horizonLabel =
        state.precovidMonths === 18
          ? "近 18 个月"
          : state.precovidMonths === 36
          ? "近 3 年"
          : state.precovidMonths === 60
          ? "近 5 年"
          : "2015 年至今";
      elNote.innerHTML = `
        <strong>${labelFull}（对比疫情前解读）：</strong>
        2015–2019 疫情前月均环比 <strong>${fmtSigned(pre.mom_mean, 2, "%")}</strong>（常态带 ${fmtSigned(bandLow, 2, "%")} ~ ${fmtSigned(bandHigh, 2, "%")}），同期平均同比 <strong>${fmt(pre.yoy_mean, 2, "%")}</strong>；
        ${horizonLabel}共 <strong>${aboveCnt} / ${recentPts.length} 个月</strong>高于疫情前均值。来源：${s.meta.source}。
      `;
    }
  }

  // 4. Module 3: Underlying Trend & Stickiness
  function renderTrendTab() {
    const buildPill = (sid, label) => {
      const s = getSeries(sid);
      const cur = s && s.latest ? s.latest.value : null;
      const prev = s && s.prev ? s.prev.value : null;
      const diff = cur !== null && prev !== null ? cur - prev : null;
      const chgStr = diff !== null ? `${diff > 0 ? "▲" : diff < 0 ? "▼" : "—"}${Math.abs(diff * 100).toFixed(0)}bp` : "";
      const chgCls = diff !== null ? (diff > 0.02 ? "up" : diff < -0.02 ? "down" : "flat") : "flat";
      const dt = s && s.latest ? s.latest.date : "—";
      const pre = s && s.pre_covid ? fmt(s.pre_covid.mean, 2, "%") : "—";
      return renderMetricPillHtml({
        name: label,
        valStr: fmt(cur, 2, "%"),
        chgStr,
        chgCls,
        subStr: `最新 ${dt} · 15–19均值 ${pre}`,
        pct: calcPercentile5Y(s, "value"),
      });
    };

    // Upper Part KPI strips (Cleveland Fed & Dallas Fed)
    const clvStrip = document.getElementById("trendClevelandStrip");
    if (clvStrip) {
      clvStrip.innerHTML = [
        buildPill("MEDCPIM158SFRBCLE", "中位数 CPI (1M年化)"),
        buildPill("TRMMEANCPIM158SFRBCLE", "16% 截尾均值 CPI (1M年化)"),
      ].join("");
    }

    const dalStrip = document.getElementById("trendDallasStrip");
    if (dalStrip) {
      dalStrip.innerHTML = [
        buildPill("PCETRIM12M159SFRBDAL", "截尾均值 PCE (12M同比)"),
        buildPill("PCETRIM6M680SFRBDAL", "截尾均值 PCE (6M年化)"),
      ].join("");
    }

    // Upper Left Chart: Cleveland Fed Median & Trimmed-Mean CPI (1M Ann)
    const clv = alignSeries(["MEDCPIM158SFRBCLE", "TRMMEANCPIM158SFRBCLE", "CPILFESL"], (p, sid) =>
      sid === "CPILFESL" ? p.mom_ann : p.value
    );
    getChart("chart-trend-cleveland").setOption(
      baseChartOption({
        dates: clv.dates,
        targetLine: 2.0,
        series: [
          { name: "中位数 CPI (1M年化)", data: clv.aligned.MEDCPIM158SFRBCLE, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.5 } },
          { name: "16% 截尾均值 CPI (1M年化)", data: clv.aligned.TRMMEANCPIM158SFRBCLE, itemStyle: { color: COLORS.teal }, lineStyle: { width: 2.2 } },
          { name: "核心 CPI (1M年化对比)", data: clv.aligned.CPILFESL, itemStyle: { color: "#64748b" }, lineStyle: { width: 1.6, type: "dashed" } },
        ],
      }),
      true
    );

    // Upper Right Chart: Dallas Fed Trimmed-Mean PCE (12M & 6M) vs Core PCE YoY
    const dal = alignSeries(["PCETRIM12M159SFRBDAL", "PCETRIM6M680SFRBDAL", "PCEPILFE"], (p, sid) =>
      sid === "PCEPILFE" ? p.yoy : p.value
    );
    const dalSeries = [
      { name: "截尾均值 PCE (12M同比)", data: dal.aligned.PCETRIM12M159SFRBDAL, itemStyle: { color: "#ea580c" }, lineStyle: { width: 2.6 } },
    ];
    if (getSeries("PCETRIM6M680SFRBDAL") && getSeries("PCETRIM6M680SFRBDAL").status === "ok") {
      dalSeries.push({ name: "截尾均值 PCE (6M年化)", data: dal.aligned.PCETRIM6M680SFRBDAL, itemStyle: { color: COLORS.purple }, lineStyle: { width: 2.1 } });
    }
    dalSeries.push({ name: "核心 PCE (12M同比对比)", data: dal.aligned.PCEPILFE, itemStyle: { color: "#64748b" }, lineStyle: { width: 1.6, type: "dashed" } });
    getChart("chart-trend-dallas").setOption(
      baseChartOption({ dates: dal.dates, targetLine: 2.0, series: dalSeries }),
      true
    );

    // Lower Part KPI strip: Sticky Inflation Deep Dive (Atlanta Fed)
    const stickyStrip = document.getElementById("trendStickyStrip");
    if (stickyStrip) {
      stickyStrip.innerHTML = [
        buildPill("CORESTICKM159SFRBATL", "核心黏性 CPI (12M同比)"),
        buildPill("STICKCPIXSHLTRM159SFRBATL", "黏性 CPI 剔除房租 (12M)"),
        buildPill("CORESTICKM158SFRBATL", "核心黏性 CPI (1M年化)"),
        buildPill("FLEXCPIM159SFRBATL", "弹性价格 CPI (12M同比)"),
      ].join("");
    }

    // Lower Left Chart: Atlanta Fed Sticky vs Flexible CPI (12M YoY)
    const atl = alignSeries(["CORESTICKM159SFRBATL", "STICKCPIXSHLTRM159SFRBATL", "FLEXCPIM159SFRBATL"], (p) => p.value);
    getChart("chart-trend-atlanta").setOption(
      baseChartOption({
        dates: atl.dates,
        targetLine: 2.0,
        showZoom: true,
        series: [
          { name: "核心黏性 CPI (12M同比)", data: atl.aligned.CORESTICKM159SFRBATL, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.6 } },
          { name: "黏性 CPI 剔除房租 (12M)", data: atl.aligned.STICKCPIXSHLTRM159SFRBATL, itemStyle: { color: COLORS.teal }, lineStyle: { width: 2.2 } },
          { name: "弹性价格 CPI (12M对比)", data: atl.aligned.FLEXCPIM159SFRBATL, itemStyle: { color: "#ea580c" }, lineStyle: { width: 1.8, type: "dashed" } },
        ],
      }),
      true
    );

    // Lower Right Chart: Sticky CPI Marginal Momentum — 1M Ann Bars (Red=Accelerating > 12M, Green=Cooling <= 12M) + 12M YoY Line
    const stkMom = alignSeries(["CORESTICKM158SFRBATL", "CORESTICKM159SFRBATL"], (p) => p.value);
    const stkBarData = stkMom.dates.map((_, i) => {
      const m1 = stkMom.aligned.CORESTICKM158SFRBATL[i];
      const y12 = stkMom.aligned.CORESTICKM159SFRBATL[i];
      if (m1 === null || m1 === undefined) return null;
      const hot = y12 !== null && y12 !== undefined ? m1 > y12 : m1 > 2.0;
      return {
        value: m1,
        itemStyle: {
          color: hot ? "rgba(220, 38, 38, 0.72)" : "rgba(5, 150, 105, 0.72)",
          borderRadius: m1 >= 0 ? [3, 3, 0, 0] : [0, 0, 3, 3],
        },
      };
    });
    getChart("chart-trend-sticky-mom").setOption(
      baseChartOption({
        dates: stkMom.dates,
        targetLine: 2.0,
        showZoom: true,
        series: [
          {
            name: "核心黏性 1M年化（红=高于12M加速 / 绿=低于减速）",
            type: "bar",
            barMaxWidth: 16,
            data: stkBarData,
            itemStyle: { color: "rgba(220, 38, 38, 0.72)" },
            z: 2,
          },
          {
            name: "核心黏性 CPI (12M同比)",
            type: "line",
            data: stkMom.aligned.CORESTICKM159SFRBATL,
            itemStyle: { color: COLORS.blue },
            lineStyle: { width: 2.6 },
            z: 5,
          },
        ],
      }),
      true
    );
  }

  // 5. Module 4: Expectations & Market Pricing
  function renderExpectationsTab() {
    const miniDefs = [
      { sid: "T5YIE", label: "5Y Breakeven" },
      { sid: "T10YIE", label: "10Y Breakeven" },
      { sid: "T5YIFR", label: "5Y5Y 远期预期" },
      { sid: "MICH", label: "密歇根 1Y 预期" },
      { sid: "EXPINF1YR", label: "克利夫兰模型 1Y" },
      { sid: "EXPINF10YR", label: "克利夫兰模型 10Y" },
      { sid: "DFII10", label: "10Y TIPS 实际利率" },
      { sid: "FEDFUNDS", label: "联邦基金有效利率" },
    ];

    const grid = document.getElementById("expMetricsStrip");
    if (grid) {
      grid.innerHTML = miniDefs
        .map((d) => {
          const s = getSeries(d.sid);
          const cur = s && s.latest ? s.latest.value : null;
          const prev = s && s.prev ? s.prev.value : null;
          const diff = cur !== null && prev !== null ? cur - prev : null;
          const chgStr = diff !== null ? `${diff > 0 ? "▲" : diff < 0 ? "▼" : "—"}${Math.abs(diff * 100).toFixed(0)}bp` : "";
          const chgCls = diff !== null ? (diff > 0.01 ? "up" : diff < -0.01 ? "down" : "flat") : "flat";
          const dt = s && s.latest ? s.latest.date : "—";
          const pre = s && s.pre_covid ? fmt(s.pre_covid.mean, 2, "%") : "—";
          return renderMetricPillHtml({
            name: d.label,
            valStr: fmt(cur, 2, "%"),
            chgStr,
            chgCls,
            subStr: `最新 ${dt} · 15–19均值 ${pre}`,
            pct: calcPercentile5Y(s, "value"),
          });
        })
        .join("");
    }

    renderBreakevenChart();

    const surv = alignSeries(["MICH", "EXPINF1YR", "EXPINF5YR", "EXPINF10YR"], (p) => p.value);
    getChart("chart-exp-survey").setOption(
      baseChartOption({
        dates: surv.dates,
        targetLine: 2.0,
        series: [
          { name: "密歇根消费者 1Y", data: surv.aligned.MICH, itemStyle: { color: COLORS.red }, lineStyle: { width: 2.2 } },
          { name: "克利夫兰模型 1Y", data: surv.aligned.EXPINF1YR, itemStyle: { color: COLORS.amber }, lineStyle: { width: 2.0 } },
          { name: "克利夫兰模型 5Y", data: surv.aligned.EXPINF5YR, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.0 } },
          { name: "克利夫兰模型 10Y", data: surv.aligned.EXPINF10YR, itemStyle: { color: COLORS.teal }, lineStyle: { width: 2.0, type: "dashed" } },
        ],
      }),
      true
    );

    const pol = alignSeries(["FEDFUNDS", "DFII10", "PCEPILFE"], (p, sid) => (sid === "PCEPILFE" ? p.yoy : p.value));
    getChart("chart-exp-policy").setOption(
      baseChartOption({
        dates: pol.dates,
        targetLine: 2.0,
        series: [
          { name: "联邦基金有效利率", data: pol.aligned.FEDFUNDS, itemStyle: { color: COLORS.navy }, lineStyle: { width: 2.4 } },
          { name: "10Y TIPS 实际利率", data: pol.aligned.DFII10, itemStyle: { color: COLORS.purple }, lineStyle: { width: 2.2 } },
          { name: "核心 PCE 同比", data: pol.aligned.PCEPILFE, itemStyle: { color: COLORS.red }, lineStyle: { width: 2.0, type: "dashed" } },
        ],
      }),
      true
    );
  }

  function renderBreakevenChart() {
    if (state.breakevenFreq === "daily") {
      const sids = ["T5YIE", "T10YIE", "T5YIFR"];
      const dateSet = new Set();
      const maps = {};
      sids.forEach((sid) => {
        const s = getSeries(sid);
        maps[sid] = {};
        if (s && s.daily) {
          s.daily.forEach((p) => {
            maps[sid][p.date] = p.value;
            dateSet.add(p.date);
          });
        }
      });
      const dates = Array.from(dateSet).sort();
      getChart("chart-exp-market").setOption(
        baseChartOption({
          dates,
          targetLine: 2.0,
          series: [
            { name: "5Y Breakeven (日频)", data: dates.map((d) => maps.T5YIE[d] ?? null), itemStyle: { color: COLORS.blue } },
            { name: "10Y Breakeven (日频)", data: dates.map((d) => maps.T10YIE[d] ?? null), itemStyle: { color: COLORS.teal } },
            { name: "5Y5Y 远期 (日频)", data: dates.map((d) => maps.T5YIFR[d] ?? null), itemStyle: { color: COLORS.red } },
          ],
        }),
        true
      );
    } else {
      const mkt = alignSeries(["T5YIE", "T10YIE", "T5YIFR"], (p) => p.value);
      getChart("chart-exp-market").setOption(
        baseChartOption({
          dates: mkt.dates,
          targetLine: 2.0,
          series: [
            { name: "5Y Breakeven", data: mkt.aligned.T5YIE, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.2 } },
            { name: "10Y Breakeven", data: mkt.aligned.T10YIE, itemStyle: { color: COLORS.teal }, lineStyle: { width: 2.0 } },
            { name: "5Y5Y 远期通胀", data: mkt.aligned.T5YIFR, itemStyle: { color: COLORS.red }, lineStyle: { width: 2.4 } },
          ],
        }),
        true
      );
    }
  }

  // 6. Tab 05: Transmission & Leading Indicators
  function renderLeadingTab() {
    // PPI -> CPI/PCE
    const ppi = alignSeries(["PPIFIS", "PPIFES", "CPILFESL", "PCEPILFE"], (p) => p.yoy);
    getChart("chart-lead-ppi").setOption(
      baseChartOption({
        dates: ppi.dates,
        targetLine: 2.0,
        series: [
          { name: "PPI 最终需求同比", data: ppi.aligned.PPIFIS, itemStyle: { color: COLORS.amber }, lineStyle: { width: 1.8, type: "dashed" } },
          { name: "核心 PPI 同比", data: ppi.aligned.PPIFES, itemStyle: { color: COLORS.purple }, lineStyle: { width: 2.2 } },
          { name: "核心 CPI 同比", data: ppi.aligned.CPILFESL, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.2 } },
          { name: "核心 PCE 同比", data: ppi.aligned.PCEPILFE, itemStyle: { color: COLORS.red }, lineStyle: { width: 2.2 } },
        ],
      }),
      true
    );

    // Wages -> Supercore
    const wage = alignSeries(["CES0500000003", "CUSR0000SASL2RS"], (p) => p.yoy);
    const wage3m = alignSeries(["CES0500000003"], (p) => p.saar_3m);
    getChart("chart-lead-wage").setOption(
      baseChartOption({
        dates: wage.dates,
        targetLine: 3.5,
        targetLabel: "合意时薪上限 3.5%",
        series: [
          { name: "非农平均时薪同比", data: wage.aligned.CES0500000003, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.4 } },
          { name: "平均时薪 3M年化", data: wage.dates.map((d) => {
              const idx = wage3m.dates.indexOf(d);
              return idx >= 0 ? wage3m.aligned.CES0500000003[idx] : null;
            }), itemStyle: { color: "#93c5fd" }, lineStyle: { width: 1.5, type: "dotted" } },
          { name: "超级核心服务 Supercore 同比", data: wage.aligned.CUSR0000SASL2RS, itemStyle: { color: COLORS.red }, lineStyle: { width: 2.4 } },
        ],
      }),
      true
    );

    // Energy
    const eng = alignSeries(["CPIENGSL", "DCOILWTICO", "GASREGW"], (p, sid) => (sid === "CPIENGSL" ? p.yoy : p.level));
    getChart("chart-lead-energy").setOption(
      baseChartOption({
        dates: eng.dates,
        yName: "CPI 能源 YoY (%)",
        dualY: "WTI ($/桶)",
        series: [
          { name: "CPI 能源同比 (%)", data: eng.aligned.CPIENGSL, yAxisIndex: 0, itemStyle: { color: COLORS.red }, lineStyle: { width: 2.2 } },
          { name: "WTI 原油 ($/桶, 右轴)", data: eng.aligned.DCOILWTICO, yAxisIndex: 1, itemStyle: { color: COLORS.navy }, lineStyle: { width: 2.2 } },
        ],
      }),
      true
    );

    renderHousingLeadChart();

    // Multifamily supply
    const sup = alignSeries(["HOUST5F", "UNDCON5MUSA"], (p) => p.value);
    getChart("chart-lead-supply").setOption(
      baseChartOption({
        dates: sup.dates,
        yName: "千套 (Thousands)",
        series: [
          { name: "多户住宅开工 (5+户, SAAR)", data: sup.aligned.HOUST5F, itemStyle: { color: COLORS.cyan }, lineStyle: { width: 2.2 } },
          { name: "多户住宅在建规模 (5+户)", data: sup.aligned.UNDCON5MUSA, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.5 }, areaStyle: { color: "rgba(29,78,216,0.08)" } },
        ],
      }),
      true
    );

    // Dynamic Leading Watch Box
    const watchBox = document.getElementById("leadingWatchBox");
    if (watchBox) {
      const cs = getSeries("CSUSHPINSA");
      const csYoy = latestValidPoint(cs, "yoy");
      const h5 = getSeries("HOUST5F");
      const uc5 = getSeries("UNDCON5MUSA");
      const w = getSeries("CES0500000003");
      const wti = getSeries("DCOILWTICO");
      const wtiSrc = wti && wti.latest_source && wti.latest_source.includes("NYMEX") ? "NYMEX/CME" : "EIA";
      const wtiPx = wti && wti.latest_daily ? `$${wti.latest_daily.level.toFixed(2)}/桶（${wti.latest_daily.date}，${wtiSrc}）` : "—";
      watchBox.innerHTML = `
        <strong>重点关注：</strong>
        Case-Shiller 房价最新同比 <strong>${fmt(csYoy && csYoy.yoy, 2)}</strong>（${(csYoy && csYoy.date) || "—"}），按 16 个月领先滞后关系映射后续房租斜率；
        多户住宅开工报 <strong>${fmt(h5 && h5.latest && h5.latest.value, 0, "千套")}</strong>、在建规模 <strong>${fmt(uc5 && uc5.latest && uc5.latest.value, 0, "千套")}</strong>；
        非农时薪同比 <strong>${fmt(w && w.latest && w.latest.yoy, 2)}</strong>（3M年化 <strong>${fmt(w && w.latest && w.latest.saar_3m, 2)}</strong>），WTI 原油最新 <strong>${wtiPx}</strong>。
      `;
    }
  }

  function renderHousingLeadChart() {
    const sh = getSeries("CUSR0000SAH1");
    const oer = getSeries("CUSR0000SEHC");
    const cs = getSeries("CSUSHPINSA");
    if (!sh || !cs) return;

    const shiftMonths = state.housingShift ? 16 : 0;
    const shMap = {};
    const oerMap = {};
    const csMap = {};
    const dateSet = new Set();

    sh.points.forEach((p) => {
      if (p.yoy !== null) {
        shMap[p.date] = p.yoy;
        dateSet.add(p.date);
      }
    });
    if (oer) {
      oer.points.forEach((p) => {
        if (p.yoy !== null) {
          oerMap[p.date] = p.yoy;
          dateSet.add(p.date);
        }
      });
    }
    cs.points.forEach((p) => {
      if (p.yoy !== null) {
        const targetDate = shiftMonths ? addMonths(p.date, shiftMonths) : p.date;
        csMap[targetDate] = p.yoy;
        dateSet.add(targetDate);
      }
    });

    let dates = Array.from(dateSet).sort();
    const n = rangeMonths(state.range) + (shiftMonths ? 16 : 0);
    if (n < dates.length) dates = dates.slice(dates.length - n);

    getChart("chart-lead-housing").setOption(
      baseChartOption({
        dates,
        yName: "房租同比 (%)",
        dualY: "房价同比 (%)",
        series: [
          { name: "CPI 房租 Shelter 同比", data: dates.map((d) => shMap[d] ?? null), yAxisIndex: 0, itemStyle: { color: COLORS.blue }, lineStyle: { width: 2.4 } },
          { name: "业主等价租金 OER 同比", data: dates.map((d) => oerMap[d] ?? null), yAxisIndex: 0, itemStyle: { color: COLORS.teal }, lineStyle: { width: 1.8, type: "dashed" } },
          {
            name: shiftMonths ? "Case-Shiller 房价同比 (领先16M, 右轴)" : "Case-Shiller 房价同比 (同期, 右轴)",
            data: dates.map((d) => csMap[d] ?? null),
            yAxisIndex: 1,
            itemStyle: { color: COLORS.amber },
            lineStyle: { width: 2.2 },
          },
        ],
      }),
      true
    );
  }

  // 7. Module 6: Weekly Institutional Views & Forecasts
  state.instFilter = "all";

  function renderForecastTab() {
    const iv = DATA.institutional_views;
    if (!iv) return;

    const weekTag = document.getElementById("instWeekTag");
    if (weekTag) {
      weekTag.textContent = `本周追踪：${iv.week_label || ""}（截至 ${iv.as_of || "—"}）`;
    }

    const noteRow = document.getElementById("instNoteRow");
    if (noteRow && iv.note) {
      noteRow.textContent = iv.note;
    }

    // 1. Official Nowcast & Consensus Highlights Strip
    const strip = document.getElementById("instNowcastStrip");
    if (strip && Array.isArray(iv.nowcast_highlights)) {
      strip.innerHTML = iv.nowcast_highlights
        .map((h) =>
          renderMetricPillHtml({
            name: `${h.label} (${h.date})`,
            valStr: h.value,
            subStr: `${h.sub} · ${h.source}`,
          })
        )
        .join("");
    }

    const allInst = Array.isArray(iv.institutions) ? iv.institutions : [];
    const filtered = state.instFilter === "all"
      ? allInst
      : allInst.filter((x) => x.category === state.instFilter);

    // 2. Core PCE Forecast Comparison Bar Chart
    const chartItems = allInst.filter((x) => x.core_pce_2026 !== null || x.core_pce_2027 !== null);
    const chartEl = document.getElementById("chart-inst-forecast");
    if (chartEl && chartItems.length) {
      const names = chartItems.map((x) => x.name);
      const v26 = chartItems.map((x) => x.core_pce_2026);
      const v27 = chartItems.map((x) => x.core_pce_2027);
      getChart("chart-inst-forecast").setOption(
        {
          animationDuration: 350,
          tooltip: {
            trigger: "axis",
            axisPointer: { type: "shadow" },
            valueFormatter: (val) => (val !== null && val !== undefined ? `${Number(val).toFixed(2)}%` : "未公布"),
          },
          legend: { top: 0, right: 8, textStyle: { fontSize: 12, color: "#475569" } },
          grid: { left: 46, right: 92, top: 36, bottom: 32 },
          xAxis: {
            type: "category",
            data: names,
            axisLine: { lineStyle: { color: "#cbd5e1" } },
            axisLabel: { color: "#334155", fontSize: 12 },
          },
          yAxis: {
            type: "value",
            name: "核心 PCE YoY (%)",
            nameTextStyle: { color: "#64748b", fontSize: 11 },
            min: 1.5,
            max: 4.0,
            splitLine: { lineStyle: { color: "#eef2f6", type: "dashed" } },
            axisLabel: { color: "#64748b", fontSize: 11, formatter: "{value}%" },
          },
          series: [
            {
              name: "2026 Q4 / 年底 核心PCE",
              type: "bar",
              barMaxWidth: 28,
              data: v26,
              itemStyle: { color: "#1d4ed8", borderRadius: [4, 4, 0, 0] },
              label: {
                show: true,
                position: "top",
                fontSize: 11,
                color: "#1e3a8a",
                formatter: (p) => (p.value !== null && p.value !== undefined ? `${Number(p.value).toFixed(2)}%` : ""),
              },
              markLine: {
                silent: true,
                symbol: "none",
                lineStyle: { color: "#dc2626", type: "dashed", width: 1.4 },
                label: {
                  formatter: "Fed 2% Target",
                  position: "end",
                  distance: 6,
                  fontSize: 9.5,
                  color: "#dc2626",
                  fontWeight: 500,
                },
                data: [{ yAxis: 2.0 }],
              },
            },
            {
              name: "2027 年底 核心PCE",
              type: "bar",
              barMaxWidth: 28,
              data: v27,
              itemStyle: { color: "#ea580c", borderRadius: [4, 4, 0, 0] },
              label: {
                show: true,
                position: "top",
                fontSize: 11,
                color: "#9a3412",
                formatter: (p) => (p.value !== null && p.value !== undefined ? `${Number(p.value).toFixed(2)}%` : ""),
              },
            },
          ],
        },
        true
      );
    }

    // 3. Weekly Institutional Commentary Cards
    const grid = document.getElementById("instViewsGrid");
    if (grid) {
      grid.innerHTML = filtered
        .map((item) => {
          const p26 = item.core_pce_2026 !== null && item.core_pce_2026 !== undefined ? `${item.core_pce_2026.toFixed(2)}%` : "未单独量化";
          const p27 = item.core_pce_2027 !== null && item.core_pce_2027 !== undefined ? `${item.core_pce_2027.toFixed(2)}%` : "—";
          const pts = (item.key_points || []).map((pt) => `<li>${pt}</li>`).join("");
          return `
            <article class="inst-card">
              <div class="inst-head">
                <div class="inst-name-wrap">
                  <div class="inst-name">${item.name} <span class="inst-cat-tag">${item.category_label}</span></div>
                  <div class="inst-en">${item.en}</div>
                </div>
                <div class="inst-badges">
                  <span class="inst-stance ${item.stance}">${item.stance_label}</span>
                </div>
              </div>
              <div class="inst-kpis">
                <span>2026核心PCE <strong>${p26}</strong></span>
                <span>2027底 <strong>${p27}</strong></span>
                <span>政策判断 <strong>${item.fed_call}</strong></span>
              </div>
              <div class="inst-summary">${item.summary}</div>
              <ul class="inst-points">${pts}</ul>
              <div class="inst-footer">
                <span>更新日期：<strong>${item.date}</strong></span>
                <a href="${item.source_url}" target="_blank" rel="noopener">查看机构来源 ↗</a>
              </div>
            </article>
          `;
        })
        .join("");
    }

    // 4. Summary Table
    const tbody = document.getElementById("instTbody");
    if (tbody) {
      tbody.innerHTML = filtered
        .map((item) => {
          const p26 = item.core_pce_2026 !== null && item.core_pce_2026 !== undefined ? `${item.core_pce_2026.toFixed(2)}%` : "—";
          const p27 = item.core_pce_2027 !== null && item.core_pce_2027 !== undefined ? `${item.core_pce_2027.toFixed(2)}%` : "—";
          return `
            <tr>
              <td><a href="${item.source_url}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none;">${item.name}</a></td>
              <td>${item.category_label}</td>
              <td class="num">${item.date}</td>
              <td><span class="inst-stance ${item.stance}">${item.stance_label}</span></td>
              <td class="num"><strong>${p26}</strong></td>
              <td class="num">${p27}</td>
              <td style="white-space:normal;">${item.fed_call}</td>
            </tr>
          `;
        })
        .join("");
    }
  }

  // 8. Module 7: Sources & Audit Appendix
  function renderSourcesModule() {
    const auditMeta = document.getElementById("auditMeta");
    if (auditMeta) {
      auditMeta.innerHTML = `
        <span>正常序列 <strong>${DATA.ok_count} / ${DATA.total_count}</strong></span>
        <span>最新 CPI <strong>${DATA.latest_cpi_month || "—"}</strong></span>
        <span>最新 PCE <strong>${DATA.latest_pce_month || "—"}</strong></span>
        <span>最后更新 <strong>${DATA.generated_at_local || "—"}</strong></span>
        ${DATA.data_policy ? `<span style="flex-basis:100%;color:var(--ink-2);font-size:12px;">${DATA.data_policy}</span>` : ""}
      `;
    }
    const tbody = document.getElementById("sourcesTbody");
    if (!tbody) return;
    const rows = Object.entries(DATA.series).map(([sid, s]) => {
      const ok = s.status === "ok";
      const badge = ok
        ? '<span class="pct-badge pct-low">正常</span>'
        : `<span class="pct-badge pct-high">${s.status || "缺失"}</span>`;
      const isBls = s.meta && s.meta.provider === "bls";
      const officialUrl = isBls
        ? `https://data.bls.gov/timeseries/${sid}`
        : `https://fred.stlouisfed.org/series/${sid}`;
      return `
        <tr>
          <td><a href="${officialUrl}" target="_blank" rel="noopener"><code>${sid}</code></a></td>
          <td>${(s.meta && s.meta.name) || sid}</td>
          <td>${s.latest_source || (s.meta && s.meta.source) || "FRED"}</td>
          <td class="num">${s.start || "—"} ~ ${s.end || "—"}</td>
          <td>${badge}</td>
        </tr>
      `;
    });
    tbody.innerHTML = rows.join("");

    // Disclose all cited institutional reports & official models
    const rTbody = document.getElementById("reportsTbody");
    if (rTbody && DATA.institutional_views && Array.isArray(DATA.institutional_views.institutions)) {
      rTbody.innerHTML = DATA.institutional_views.institutions
        .map(
          (item) => `
        <tr>
          <td><strong>${item.name}</strong></td>
          <td>${item.category_label || "—"}</td>
          <td>${item.report_title || item.en || "—"}</td>
          <td class="num">${item.date || "—"}</td>
          <td><a href="${item.source_url}" target="_blank" rel="noopener">原文入口 ↗</a></td>
        </tr>
      `
        )
        .join("");
    }
  }

  // Render All Modules
  function renderAllModules() {
    renderOverviewTab();
    renderComponentsTab();
    renderTrendTab();
    renderExpectationsTab();
    renderLeadingTab();
    renderForecastTab();
    renderSourcesModule();
    resizeAllCharts();
  }

  function resizeAllCharts() {
    setTimeout(() => {
      Object.values(charts).forEach((c) => {
        if (c && !c.isDisposed()) c.resize();
      });
    }, 40);
  }

  // Download Helpers
  function triggerDownload(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  function exportCoreCsv() {
    const core = getSeries("CPILFESL");
    const cpi = getSeries("CPIAUCSL");
    const pce = getSeries("PCEPI");
    const cpce = getSeries("PCEPILFE");
    const sup = getSeries("CUSR0000SASL2RS");
    const mapOf = (s) => {
      const m = {};
      if (s && s.points) s.points.forEach((p) => (m[p.date] = p));
      return m;
    };
    const mCpi = mapOf(cpi), mCore = mapOf(core), mPce = mapOf(pce), mCpce = mapOf(cpce), mSup = mapOf(sup);
    const dates = Object.keys(mCore).sort();
    const lines = ["date,cpi_yoy,cpi_mom,core_cpi_yoy,core_cpi_mom,core_cpi_3m_saar,pce_yoy,core_pce_yoy,core_pce_3m_saar,supercore_yoy"];
    dates.forEach((d) => {
      const g = (m, k) => (m[d] && m[d][k] !== null && m[d][k] !== undefined ? m[d][k] : "");
      lines.push([d, g(mCpi, "yoy"), g(mCpi, "mom"), g(mCore, "yoy"), g(mCore, "mom"), g(mCore, "saar_3m"), g(mPce, "yoy"), g(mCpce, "yoy"), g(mCpce, "saar_3m"), g(mSup, "yoy")].join(","));
    });
    triggerDownload(`us_inflation_${DATA.latest_cpi_month || "latest"}.csv`, lines.join("\n"), "text/csv;charset=utf-8");
  }

  // Bind UI Events
  function bindEvents() {
    // Horizontal pill nav tabs
    document.querySelectorAll("#navTabs .tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = btn.dataset.target;
        state.activeTarget = target;
        document.querySelectorAll("#navTabs .tab-btn").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        document.querySelectorAll(".module-card").forEach((card) => {
          if (target === "all" || card.id === target) {
            card.classList.remove("hidden");
          } else {
            card.classList.add("hidden");
          }
        });
        resizeAllCharts();
      });
    });

    // Global time range select
    const rangeSelect = document.getElementById("globalRangeSelect");
    if (rangeSelect) {
      rangeSelect.addEventListener("change", (e) => {
        state.range = e.target.value;
        renderAllModules();
      });
    }

    // Scheme toggle (red hot / green cool vs green hot / red cool)
    const btnScheme = document.getElementById("btnToggleScheme");
    if (btnScheme) {
      btnScheme.addEventListener("click", () => {
        const isIntl = document.body.classList.toggle("scheme-intl");
        document.body.classList.toggle("scheme-cn", !isIntl);
        btnScheme.textContent = isIntl ? "绿热 / 红冷" : "红热 / 绿冷";
        renderHeatmapChart();
      });
    }

    // Print PDF
    const btnPrint = document.getElementById("btnPrintPdf");
    if (btnPrint) {
      btnPrint.addEventListener("click", () => window.print());
    }

    // Copy update command
    const btnCopy = document.getElementById("btnCopyCmd");
    if (btnCopy) {
      btnCopy.addEventListener("click", () => {
        const cmd = "python3 update_data.py";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(cmd).then(() => showToast("已复制更新命令：" + cmd));
        } else {
          showToast("更新命令：" + cmd);
        }
      });
    }

    // Heatmap tree expand / collapse buttons
    const btnDef5 = document.getElementById("btnHeatmapDefault5");
    const btnExp = document.getElementById("btnHeatmapExpandAll");
    const btnCol = document.getElementById("btnHeatmapCollapseSub");
    if (btnDef5) {
      btnDef5.addEventListener("click", () => {
        state.heatmapCollapsed = new Set(["CUSR0000SAS4"]);
        renderHeatmapChart();
      });
    }
    if (btnExp) {
      btnExp.addEventListener("click", () => {
        state.heatmapCollapsed.clear();
        renderHeatmapChart();
      });
    }
    if (btnCol) {
      btnCol.addEventListener("click", () => {
        state.heatmapCollapsed = new Set([
          "CUSR0000SASLE",
          "CUSR0000SACL1E",
          "CPIUFDSL",
          "CPIENGSL",
        ]);
        renderHeatmapChart();
      });
    }

    // Momentum series selector
    document.querySelectorAll("#momentumSeriesSelector .range-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.momentumSid = btn.dataset.sid;
        document.querySelectorAll("#momentumSeriesSelector .range-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        renderMomentumChart();
      });
    });

    // Attribution mode buttons & grouped Sticky/Flexible toggles
    const syncAttrCheckboxes = () => {
      document.querySelectorAll("#attrToggles input[type=checkbox]").forEach((chk) => {
        const on = !!state.attrEnabled[chk.value];
        chk.checked = on;
        chk.closest(".pill-check").classList.toggle("active", on);
      });
    };

    document.querySelectorAll("#attrModeBtns .range-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#attrModeBtns .range-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const mode = btn.dataset.mode || "all";
        state.attrMode = mode;
        const toggleBox = document.getElementById("attrToggles");
        if (toggleBox) toggleBox.style.display = mode === "summary" ? "none" : "flex";
        if (mode === "all") {
          Object.keys(state.attrEnabled).forEach((k) => (state.attrEnabled[k] = true));
          syncAttrCheckboxes();
        } else if (mode === "sticky_only") {
          Object.keys(state.attrEnabled).forEach((k) => (state.attrEnabled[k] = k.startsWith("sticky_")));
          syncAttrCheckboxes();
        } else if (mode === "flex_only") {
          Object.keys(state.attrEnabled).forEach((k) => (state.attrEnabled[k] = k.startsWith("flex_")));
          syncAttrCheckboxes();
        }
        renderAttributionChart();
      });
    });

    document.querySelectorAll("#attrToggles .attr-group-btn").forEach((gbtn) => {
      gbtn.addEventListener("click", () => {
        const grp = gbtn.dataset.group;
        const keys = Object.keys(state.attrEnabled).filter((k) => k.startsWith(grp + "_"));
        const allOn = keys.every((k) => state.attrEnabled[k]);
        keys.forEach((k) => (state.attrEnabled[k] = !allOn));
        state.attrMode = "all";
        document.querySelectorAll("#attrModeBtns .range-pill").forEach((b) => b.classList.toggle("active", b.dataset.mode === "all"));
        syncAttrCheckboxes();
        renderAttributionChart();
      });
    });

    document.querySelectorAll("#attrToggles input[type=checkbox]").forEach((chk) => {
      chk.addEventListener("change", () => {
        state.attrEnabled[chk.value] = chk.checked;
        chk.closest(".pill-check").classList.toggle("active", chk.checked);
        state.attrMode = "all";
        document.querySelectorAll("#attrModeBtns .range-pill").forEach((b) => b.classList.toggle("active", b.dataset.mode === "all"));
        renderAttributionChart();
      });
    });

    // Component search
    const compSearch = document.getElementById("componentSearch");
    if (compSearch) {
      compSearch.addEventListener("input", (e) => {
        renderComponentsTable(e.target.value);
      });
    }

    // Component tree quick expand / collapse buttons
    document.querySelectorAll("#compTreeBtns .range-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#compTreeBtns .range-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        const act = btn.dataset.action;
        if (act === "expand") {
          state.compCollapsed.clear();
        } else if (act === "default5") {
          state.compCollapsed = new Set(["CUSR0000SAS4"]);
        } else if (act === "collapse") {
          state.compCollapsed = new Set([
            "CPILFESL",
            "CUSR0000SASLE",
            "CUSR0000SAH1",
            "CUSR0000SASL2RS",
            "CUSR0000SAS4",
            "CUSR0000SACL1E",
            "CPIUFDSL",
            "CUSR0000SAF11",
            "CUUR0000SEFV",
            "CPIENGSL",
            "CUSR0000SEHF",
            "CUSR0000SACE",
          ]);
        }
        renderComponentsTable(compSearch ? compSearch.value : "");
      });
    });

    // Pre-COVID MoM bar chart horizon selector (18M / 3Y / 5Y / 2015+)
    document.querySelectorAll("#precovidRangeBtns .range-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#precovidRangeBtns .range-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.precovidMonths = btn.dataset.months !== undefined ? Number(btn.dataset.months) : 36;
        renderComponentDrilldown(state.drilldownSid);
      });
    });

    // Breakeven freq
    document.querySelectorAll("#breakevenFreqSelector .range-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.breakevenFreq = btn.dataset.freq;
        document.querySelectorAll("#breakevenFreqSelector .range-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        renderBreakevenChart();
      });
    });

    // Housing lead shift toggle
    const chkShift = document.getElementById("chkHousingShift");
    if (chkShift) {
      chkShift.addEventListener("change", () => {
        state.housingShift = chkShift.checked;
        document.getElementById("leadShiftToggle").classList.toggle("active", chkShift.checked);
        renderHousingLeadChart();
      });
    }

    // Institutional views category filter
    document.querySelectorAll("#instFilterBtns .range-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#instFilterBtns .range-pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.instFilter = btn.dataset.cat || "all";
        renderForecastTab();
      });
    });

    // Export buttons
    document.getElementById("btnExportCsv").addEventListener("click", exportCoreCsv);
    document.getElementById("btnExportJson").addEventListener("click", () => {
      triggerDownload(`us_inflation_full_${DATA.latest_cpi_month || "latest"}.json`, JSON.stringify(DATA, null, 2), "application/json;charset=utf-8");
    });

    // Debounced window resize
    let resizeTimer;
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeAllCharts, 120);
    });
  }

  // Auto-sync live JSON on HTTP/HTTPS so users never need manual refresh
  async function syncLatestDataSilently(isInitial) {
    if (window.location.protocol !== "http:" && window.location.protocol !== "https:") return;
    try {
      const resp = await fetch(`data/inflation_data.json?t=${Date.now()}`, { cache: "no-store" });
      if (!resp.ok) return;
      const fresh = await resp.json();
      if (!fresh || !fresh.series) return;
      const changed =
        fresh.generated_at_utc !== DATA.generated_at_utc ||
        JSON.stringify(fresh.institutional_views) !== JSON.stringify(DATA.institutional_views);
      if (changed) {
        DATA = fresh;
        window.INFLATION_DATA = fresh;
        renderHeaderAndKpis();
        renderAllModules();
        if (!isInitial) {
          showToast("已自动同步最新官方数据与研报");
        }
      }
    } catch (_) {
      // Offline or transient network error: keep embedded DATA cleanly
    }
  }

  // Bootstrap
  renderHeaderAndKpis();
  bindEvents();
  renderAllModules();
  syncLatestDataSilently(true);
  setInterval(() => syncLatestDataSilently(false), 5 * 60 * 1000);
})();
