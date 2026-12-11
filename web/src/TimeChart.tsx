import { useEffect, useRef } from 'react';
import * as echarts from 'echarts/core';
import { BarChart, LineChart } from 'echarts/charts';
import type { BarSeriesOption, LineSeriesOption } from 'echarts/charts';
import { DataZoomComponent, GridComponent, LegendComponent, TooltipComponent } from 'echarts/components';
import type {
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
>;
import { SeriesPoint } from './api';
import { ChartDef } from './metrics';
import { fmtAxis, seriesData } from './chartData';

echarts.use([BarChart, LineChart, GridComponent, DataZoomComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

interface Props {
  def: ChartDef;
  points: SeriesPoint[];
  bucketMinutes: number;
  /** Station UTC offset; the chart renders wall-clock time for the station. */
  tzOffset: number;
}

const AXIS_TEXT = '#6b7280';
const SPLIT_LINE = '#e5e7eb';

function buildOption(def: ChartDef, points: SeriesPoint[], bucketMinutes: number, tzOffset: number): ChartOption {
  return {
    useUTC: true,
    animation: false,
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
      axisPointer: { type: 'line', lineStyle: { color: '#c3c9d4' } },
      textStyle: { fontSize: 12 },
      valueFormatter: (v) => (v === null || v === undefined ? '–' : `${v} ${def.unit}`.trim()),
    },
    xAxis: {
      type: 'time',
      axisLabel: {
        color: AXIS_TEXT,
        fontSize: 10,
        hideOverlap: true,
        formatter: (value: number) => fmtAxis(value, bucketMinutes),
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
      data: seriesData(points, s.key, bucketMinutes, tzOffset),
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

export function TimeChart({ def, points, bucketMinutes, tzOffset }: Props) {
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
    chartRef.current?.setOption(buildOption(def, points, bucketMinutes, tzOffset), { notMerge: true });
  }, [def, points, bucketMinutes, tzOffset]);

  return <div className="chart" ref={ref} />;
}
