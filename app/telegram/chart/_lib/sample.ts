// Fictional daily closes in KRW. The full price and volume series is generated locally.
const closes = [
  31000, 31250, 31100, 31500, 31700, 31450, 31600, 31900, 31850, 32200, 32450,
  32300, 32050, 31800, 31950, 32350, 32700, 33050, 32900, 33200, 33550, 33350,
  32950, 33100, 32750, 32500, 32250, 31900, 31700, 32150, 32450, 32300, 32600,
  32950, 32750, 33200, 33500, 33350, 33800, 34050, 33850, 33600, 33900, 34450,
  34850, 34700, 34400, 34600, 35000, 35450, 35600, 35200, 35050, 34800, 34550,
  34700, 34400, 34000, 34200, 34550, 34700, 35000, 34850, 35300, 35500, 35150,
  35450, 35950, 36300, 36150, 36500, 36950, 36550, 36100, 36450, 36800, 36600,
  37000, 37350, 37100, 37450, 37800, 37550, 37050, 37200, 36900, 36500, 36750,
  37150, 37600,
];

const day = new Date("2026-03-02T00:00:00Z");
let previousClose = 30950;
export const sampleBars = closes.map((close, index) => {
  const time = day.toISOString().slice(0, 10);
  do {
    day.setUTCDate(day.getUTCDate() + 1);
  } while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  const open = previousClose + (((index * 7) % 9) - 4) * 50;
  const high = Math.max(open, close) + (2 + ((index * 13) % 7)) * 50;
  const low = Math.min(open, close) - (1 + ((index * 3) % 6)) * 50;
  const volume =
    14500 + ((index * 17) % 59) * 380 + Math.abs(close - open) * 83;
  const bar = { time, open, high, low, close, volume, previousClose };
  previousClose = close;
  return bar;
});

export const average20 = sampleBars.slice(19).map((bar, index) => ({
  time: bar.time,
  value:
    closes.slice(index, index + 20).reduce((total, close) => total + close, 0) /
    20,
}));

function lastSample() {
  const last = sampleBars.at(-1);
  if (!last)
    throw new Error("The sample chart requires at least one daily close.");
  return last;
}

export const latestBar = lastSample();
export const numberFormat = new Intl.NumberFormat("ko-KR");
