import type * as ChartLibrary from "lightweight-charts";
// The standalone library loads before the viewer in index.html.
declare global {
  interface Window {
    Telegram?: { WebApp: { readonly initData: string; ready(): void } };
    LightweightCharts: typeof ChartLibrary;
  }
}
