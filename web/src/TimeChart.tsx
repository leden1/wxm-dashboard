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
}

const AXIS_TEXT = '#6b7280';
const SPLIT_LINE = '#e5e7eb';

type TooltipParams = Parameters<Exclude<NonNullable<TooltipComponentOption['formatter']>, string>>[0];

function tooltipHtml(
  params: TooltipParams,
  def: ChartDef,
  timeZone: string | null,
  tzOffset: number,
): string {
  const list = Array.isArray(params) ? params : [params];
  if (list.length === 0) return '';

  const first = list[0];
  const rawX = Array.isArray(first.value) ? first.value[0] : first.name;
  const x = typeof rawX === 'number' ? rawX : Number(rawX);
  const header = Number.isFinite(x) ? fmtDateTime(x, timeZone, tzOffset) : String(rawX ?? '');
  let html = `<div style="font-size:11px;color:${AXIS_TEXT};margin-bottom:4px">${header}</div>`;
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
): ChartOption {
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
      textStyle: { color: AXIS_TEXT, fontSize: 11 },
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: {
        type: 'line',
        lineStyle: { color: '#c3c9d4' },
        label: {
          formatter: (params: { value: number | string | Date }) =>
            fmtDateTime(Number(params.value), timeZone, tzOffset),
        },
      },
      textStyle: { fontSize: 12 },
      formatter: (params) => tooltipHtml(params, def, timeZone, tzOffset),
    },
    xAxis: {
      type: 'time',
      axisLabel: {
        color: AXIS_TEXT,
        fontSize: 10,
        hideOverlap: true,
        formatter: (value: number) => fmtAxis(value, bucketMinutes, timeZone, tzOffset),
      },
      axisLine: { lineStyle: { color: SPLIT_LINE } },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      scale: true,
      axisLabel: { color: AXIS_TEXT, fontSize: 10 },
      splitLine: { lineStyle: { color: SPLIT_LINE } },
    },
    dataZoom: [
      { type: 'inside', xAxisIndex: 0 },
      { type: 'slider', xAxisIndex: 0, height: 18, bottom: 2, brushSelect: false },
    ],
    series: def.series.map((s) => ({
      name: s.name,
      type: s.type,
      data: seriesData(points, s.key, bucketMinutes),
      showSymbol: points.length <= 300,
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

export function TimeChart({ def, points, bucketMinutes, timeZone, tzOffset }: Props) {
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
    chartRef.current?.setOption(buildOption(def, points, bucketMinutes, timeZone, tzOffset), {
      notMerge: true,
    });
  }, [def, points, bucketMinutes, timeZone, tzOffset]);

  return <div className="chart" ref={ref} role="img" aria-label={`${def.title} chart`} />;
}
