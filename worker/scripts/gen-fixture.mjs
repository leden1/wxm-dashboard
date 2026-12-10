import { writeFileSync, mkdirSync } from 'node:fs';

// Deterministic PRNG so the fixture is reproducible.
function mulberry32(seed) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(42);
const DAYS = Number(process.argv[2] ?? 45);
const STEP_MIN = 5;
const now = new Date();
now.setSeconds(0, 0);
const start = now.getTime() - DAYS * 86_400_000;

const rows = [];
let precipAccum = 0;
let rainEventLeft = 0;
let rainRate = 0;

for (let t = start; t <= now.getTime(); t += STEP_MIN * 60_000) {
  const d = new Date(t);
  const hourLocal = d.getUTCHours() + d.getUTCMinutes() / 60;
  const dayOfYear = Math.floor((t - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86_400_000);
  const seasonal = 10 * Math.sin(((dayOfYear - 100) / 365) * 2 * Math.PI);
  const diurnal = 6 * Math.sin(((hourLocal - 9) / 24) * 2 * Math.PI);
  const noise = () => (rand() - 0.5) * 2;

  const temp = 11 + seasonal + diurnal + noise() * 1.5;
  const humidity = Math.min(100, Math.max(25, 65 - diurnal * 3 + noise() * 10));
  const pressure = 1013 + Math.sin(dayOfYear / 7) * 7 + noise() * 1.5;
  const windSpeed = Math.max(0, 3.5 + noise() * 3 + Math.sin(hourLocal / 3) * 1.5);
  const windGust = windSpeed * (1.3 + rand() * 0.5);
  const windDir = ((135 + Math.sin(dayOfYear / 11) * 90 + noise() * 30) % 360 + 360) % 360;

  if (rainEventLeft <= 0 && rand() < 0.01) {
    rainEventLeft = 2 + Math.floor(rand() * 10);
    rainRate = 0.3 + rand() * 2.5;
  }
  let precipMm = 0;
  if (rainEventLeft > 0) {
    rainEventLeft -= 1;
    precipMm = (rainRate * STEP_MIN) / 60;
    precipAccum += precipMm;
  }
  const precipRate = rainEventLeft > 0 ? rainRate : 0;

  const solar = hourLocal > 6.5 && hourLocal < 19.5 && humidity < 85 ? Math.max(0, 800 * Math.sin(((hourLocal - 6.5) / 13) * Math.PI) - humidity * 2) : 0;
  const uv = solar > 50 ? (solar / 1000) * 7 : 0;
  const cloud = Math.min(100, Math.max(0, 50 - diurnal * 4 + (rainEventLeft > 0 ? 40 : 0) + noise() * 20));

  const ts = d.toISOString().slice(0, 19).replace('T', ' ');
  const q = (v) => (v === null ? null : Math.round(v * 100) / 100);
  rows.push(
    `('${ts}',${q(temp)},${q(temp + windSpeed * 0.3)},${q(temp - (100 - humidity) / 5)},${q(humidity)},${q(precipRate)},${q(precipMm)},${q(precipAccum)},${q(windSpeed)},${q(windGust)},${q(windDir)},${q(windSpeed * 0.8)},${q(pressure)},${q(uv)},${q(solar)},${q(cloud)},'fixture',0.95)`,
  );
}

mkdirSync('fixtures', { recursive: true });
const cols =
  'INSERT INTO observations (ts,temp,feels_like,dew_point,humidity,precip_rate,precip_mm,precip_accum,wind_speed,wind_gust,wind_dir,wind_avg,pressure,uv_index,solar_irradiance,cloud_cover,condition,qod) VALUES\n';
const parts = ['DELETE FROM observations;\n'];
for (let i = 0; i < rows.length; i += 500) {
  parts.push(cols + rows.slice(i, i + 500).join(',\n') + ';\n');
}
writeFileSync('fixtures/sample.sql', parts.join('\n'));
console.log(`wrote fixtures/sample.sql with ${rows.length} rows over ${DAYS} days`);
