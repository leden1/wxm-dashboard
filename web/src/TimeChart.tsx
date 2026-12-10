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
import type { ComposeOption } from 'echarts/core';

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

echarts.use([BarChart, LineChart, GridComponent, DataZoomComponent, LegendComponent, TooltipComponent, CanvasRenderer]);

interface Props {
  def: ChartDef;
  points: SeriesPoint[];
  bucketMinutes: number;
}

const AXIS_TEXT = '#6b7280';
const SPLIT_LINE = '#e5e7eb';

export function TimeChart({ def, points, bucketMinutes }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const chart = echarts.init(el);

    const labels = points.map((p) => p.label);
      const option: ChartOption = {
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
        type: 'category',
        data: labels,
        boundaryGap: def.series.some((s) => s.type === 'bar'),
        axisLabel: { color: AXIS_TEXT, fontSize: 10, hideOverlap: true },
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
        data: points.map((p) => {
          const v = p[s.key];
          return typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null;
        }),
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
    chart.setOption(option);

    const onResize = () => chart.resize();
    window.addEventListener('resize', onResize);
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(el);
    return () => {
      chart.dispose();
      window.removeEventListener('resize', onResize);
      observer.disconnect();
    };
  }, [def, points, bucketMinutes]);

  return <div className="chart" ref={ref} />;
}
