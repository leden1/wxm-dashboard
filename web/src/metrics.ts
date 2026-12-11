export interface SeriesDef {
  key: string;
  name: string;
  type: 'line' | 'bar';
  color: string;
  dashed?: boolean;
  area?: boolean;
  smooth?: boolean;
}

export interface ChartDef {
  id: string;
  title: string;
  unit: string;
  /** Shown next to the title when the series is not a raw measurement. */
  note?: string;
  series: SeriesDef[];
}

export const PALETTE = {
  temp: '#e05d44',
  feels: '#d98f3c',
  dew: '#5aa9e6',
  humidity: '#2e9e83',
  pressure: '#7b6fb8',
  wind: '#3d7dd8',
  gust: '#e08a3c',
  precip: '#2f7dd8',
  precipCum: '#8a5cc6',
  uv: '#d8a32f',
  solar: '#c98a2e',
  cloud: '#8a94a6',
};

export const CHARTS: ChartDef[] = [
  {
    id: 'temp',
    title: 'Temperature',
    unit: '°C',
    series: [
      { key: 'temp', name: 'Temperature', type: 'line', color: PALETTE.temp, area: true, smooth: true },
      { key: 'feels_like', name: 'Feels like', type: 'line', color: PALETTE.feels, dashed: true, smooth: true },
      { key: 'dew_point', name: 'Dew point', type: 'line', color: PALETTE.dew, dashed: true, smooth: true },
    ],
  },
  {
    id: 'humidity',
    title: 'Humidity',
    unit: '%',
    series: [{ key: 'humidity', name: 'Humidity', type: 'line', color: PALETTE.humidity, area: true, smooth: true }],
  },
  {
    id: 'wind',
    title: 'Wind',
    unit: 'm/s',
    series: [
      { key: 'wind_speed', name: 'Wind speed', type: 'line', color: PALETTE.wind, smooth: true },
      { key: 'wind_gust', name: 'Gusts', type: 'line', color: PALETTE.gust, smooth: true },
      { key: 'wind_avg', name: 'Average', type: 'line', color: PALETTE.dew, dashed: true, smooth: true },
    ],
  },
  {
    id: 'precip',
    title: 'Precipitation',
    unit: 'mm',
    series: [
      { key: '_precip_bar', name: 'Precipitation', type: 'bar', color: PALETTE.precip },
      { key: '_precip_cum', name: 'Cumulative', type: 'line', color: PALETTE.precipCum, smooth: true },
    ],
  },
  {
    id: 'pressure',
    title: 'Pressure',
    unit: 'hPa',
    series: [{ key: 'pressure', name: 'Pressure', type: 'line', color: PALETTE.pressure, smooth: true }],
  },
  {
    id: 'uv',
    title: 'UV index',
    unit: '',
    series: [{ key: 'uv_index', name: 'UV index', type: 'line', color: PALETTE.uv, area: true, smooth: true }],
  },
  {
    id: 'solar',
    title: 'Solar irradiance',
    unit: 'W/m²',
    series: [{ key: 'solar_irradiance', name: 'Irradiance', type: 'line', color: PALETTE.solar, area: true, smooth: true }],
  },
  {
    id: 'cloud',
    title: 'Cloud cover',
    unit: '%',
    note: 'derived from solar irradiance — WeatherXM does not report cloud cover',
    series: [
      { key: 'cloud_cover_derived', name: 'Cloud cover', type: 'line', color: PALETTE.cloud, area: true, smooth: true },
    ],
  },
];
