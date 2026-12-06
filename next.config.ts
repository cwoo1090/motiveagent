import type { NextConfig } from "next";
import { chartViewerTraceFiles } from "./shared/telegram-chart/viewer-resources.ts";
import { withEve } from "eve/next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    "/telegram/chart/**": ["./web/telegram-chart-viewer/index.html"],
    "/charts/**": ["./web/telegram-chart-viewer/index.html"],
    "/chart-assets/*": chartViewerTraceFiles,
    "/comparison-images/*": [
      "./node_modules/@sparticuz/chromium/bin/**",
      "./node_modules/chart.js/dist/chart.umd.min.js",
      "./node_modules/chart.js/dist/chart.cjs",
      "./node_modules/@expo-google-fonts/nanum-gothic/{400Regular,700Bold}/*.ttf",
    ],
  },
};

export default withEve(nextConfig);
