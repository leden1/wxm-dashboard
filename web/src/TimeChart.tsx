import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import type { BarSeriesOption, LineSeriesOption } from 'echarts/charts';
import { AriaComponent, DataZoomComponent, GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import type {
  AriaComponentOption,
  DataZoomComponentOption,
  GridComponentOption,
  LegendComponentOption,
  TooltipComponentOption,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type { ComposeOption, EChartsType } from 'echarts/core';

type ChartOption = ComposeOption<
  | LineSeriesOption
  | BarSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | LegendComponentOption
  | DataZoomComponentOption
  | AriaComponentOption
>;
import { SeriesPoint } from './api';
import { ChartDef } from './metrics';
import { fmtAxis, fmtDateTime, seriesData } from './chartData';
import type { Theme } from './theme';

echarts.use([
  BarChart,
  LineChart,
  AriaComponent,
  GridComponent,
  DataZoomComponent,
  LegendComponent,
  TooltipComponent,
  CanvasRenderer,
]);

interface Props {
  def: ChartDef;
  points: SeriesPoint[];
  bucketMinutes: number;
  /** IANA zone for station wall-clock labels; null falls back to `tzOffset`. */
  timeZone: string | null;
  /** Station UTC offset in minutes, used only when `timeZone` is null. */
  tzOffset: number;
  /** Canvas charts do not inherit CSS colours, so the theme is passed explicitly. */
  theme: Theme;
}

interface ChartColors {
  axisText: string;
  splitLine: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  zoomFill: string;
}

const CHART_COLORS: Record<Theme, ChartColors> = {
  light: {
    axisText: '#6b7280',
    splitLine: '#e5e7eb',
    tooltipBg: '#ffffff',
    tooltipBorder: '#d7dbe2',
    tooltipText: '#1f2430',
    zoomFill: 'rgba(47, 111, 216, 0.12)',
  },
  dark: {
    axisText: '#94a3b8',
    splitLine: '#263041',
    tooltipBg: '#1b2432',
    tooltipBorder: '#334155',
    tooltipText: '#e8edf5',
    zoomFill: 'rgba(75, 142, 240, 0.22)',
  },
};

/**
 * Week has ~168 hourly points and Month ~307; on a card that is only a few
 * pixels per point, so permanent markers merge into a dotted band. Show them
 * only for sparse ranges (Day/Year). ECharts still highlights the hovered point
 * when `showSymbol` is false, which is the Month behaviour.
 */
const SYMBOL_POINT_LIMIT = 60;

type TooltipParams = Parameters<Exclude<NonNullable<TooltipComponentOption['formatter']>, string>>[0];

function tooltipHtml(
  params: TooltipParams,
  def: ChartDef,
  timeZone: string | null,
  tzOffset: number,
  colors: ChartColors,
): string {
  const list = Array.isArray(params) ? params : [params];
  if (list.length === 0) return '';

  const first = list[0];
  const rawX = Array.isArray(first.value) ? first.value[0] : first.name;
  const x = typeof rawX === 'number' ? rawX : Number(rawX);
  const header = Number.isFinite(x) ? fmtDateTime(x, timeZone, tzOffset) : String(rawX ?? '');
  let html = `<div style="font-size:11px;color:${colors.axisText};margin-bottom:4px">${header}</div>`;
  for (const p of list) {
    const v = Array.isArray(p.value) ? p.value[1] : p.value;
    const shown =
      typeof v === 'number' && Number.isFinite(v) ? `${v} ${def.unit}`.trim() : '–';
    html += `<div style="display:flex;justify-content:space-between;gap:18px"><span>${p.marker ?? ''}${p.seriesName ?? ''}</span><span>${shown}</span></div>`;
  }
  return html;
}

function buildOption(
  def: ChartDef,
  points: SeriesPoint[],
  bucketMinutes: number,
  timeZone: string | null,
  tzOffset: number,
  theme: Theme,
): ChartOption {
  const colors = CHART_COLORS[theme];
  return {
    useUTC: true,
    animation: false,
    aria: {
      enabled: true,
      // ECharts' generated label dumps raw values (and "NaN"); a short summary
      // is more useful to a screen reader.
      label: {
        description: `${def.title} chart. Series: ${def.series.map((s) => s.name).join(', ')}.`,
      },
    },
    grid: { left: 8, right: 12, top: 34, bottom: 8, containLabel: true },
    legend: {
      top: 0,
      left: 0,
      icon: 'roundRect',
      itemWidth: 10,
      itemHeight: 4,
      textStyle: { color: colors.axisText, fontSize: 11 },
    },
    tooltip: {
      trigger: 'axis',
      backgroundColor: colors.tooltipBg,
      borderColor: colors.tooltipBorder,
      axisPointer: {
        type: 'line',
        lineStyle: { color: colors.tooltipBorder },
        label: {
          formatter: (params: { value: number | string | Date }) =>
            fmtDateTime(Number(params.value), timeZone, tzOffset),
          backgroundColor: colors.tooltipBg,
          borderColor: colors.tooltipBorder,
          color: colors.tooltipText,
        },
      },
      textStyle: { fontSize: 12, color: colors.tooltipText },
      formatter: (params) => tooltipHtml(params, def, timeZone, tzOffset, colors),
    },
    xAxis: {
      type: 'time',
      axisLabel: {
        color: colors.axisText,
        fontSize: 10,
        hideOverlap: true,
        formatter: (value: number) => fmtAxis(value, bucketMinutes, timeZone, tzOffset),
      },
      axisLine: { lineStyle: { color: colors.splitLine } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLabel: { color: colors.axisText, fontSize: 10 },
      splitLine: { lineStyle: { color: colors.splitLine } },
    },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0 },
      {
        type: 'slider',
        xAxisIndex: 0,
        height: 18,
        bottom: 2,
        brushSelect: false,
        borderColor: 'transparent',
        backgroundColor: 'transparent',
        fillerColor: colors.zoomFill,
        handleStyle: { color: colors.axisText },
        moveHandleStyle: { color: colors.axisText },
        textStyle: { color: colors.axisText, fontSize: 10 },
        dataBackground: {
          lineStyle: { color: colors.splitLine },
          areaStyle: { color: colors.splitLine, opacity: 0.45 },
        },
        selectedDataBackground: {
          lineStyle: { color: colors.axisText },
          areaStyle: { color: colors.axisText, opacity: 0.2 },
        },
      },
    ],
    series: def.series.map((s) => ({
      name: s.name,
      type: s.type,
      data: seriesData(points, s.key, bucketMinutes),
      showSymbol: points.length <= SYMBOL_POINT_LIMIT,
      symbolSize: 4,
      smooth: s.smooth,
      connectNulls: false,
      itemStyle: { color: s.color },
      lineStyle: {
        width: s.type === 'line' ? 1.6 : 0,
        color: s.color,
        type: s.dashed ? 'dashed' : 'solid',
      },
      areaStyle: s.area ? { color: s.color, opacity: 0.08 } : undefined,
      barMaxWidth: bucketMinutes >= 60 ? 18 : 6,
      emphasis: { focus: 'series' },
    })),
  };
}

export function TimeChart({ def, points, bucketMinutes, timeZone, tzOffset, theme }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<EChartsType | null>(null);

  // Create the instance once; data changes only call setOption below. Creating
  // and disposing a chart on every poll caused needless work and flicker.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el);
    chartRef.current = chart;
    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(el);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    chartRef.current?.setOption(buildOption(def, points, bucketMinutes, timeZone, tzOffset, theme), {
      notMerge: true,
    });
  }, [def, points, bucketMinutes, timeZone, tzOffset, theme]);

  return <div className="chart" ref={ref} role="img" aria-label={`${def.title} chart`} />;
}
