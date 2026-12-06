/** @typedef {import('../../shared/telegram-chart/technical-indicators.ts').TechnicalIndicatorRequest['type']} StudyType */

export const indicatorCategories = /** @type {const} */ ([
  "추세",
  "모멘텀",
  "변동성",
  "거래량",
]);

/**
 * @param {StudyType} type
 * @param {string} name
 * @param {string} acronym
 * @param {(typeof indicatorCategories)[number]} category
 * @param {'price' | 'lower'} pane
 * @param {...string} aliases
 */
function entry(type, name, acronym, category, pane, ...aliases) {
  return { type, name, acronym, category, pane, aliases };
}

export const indicatorCatalog = [
  entry(
    "sma",
    "단순 이동평균선",
    "SMA",
    "추세",
    "price",
    "Simple Moving Average",
    "Moving Average",
    "MA",
    "이동평균",
    "이동평균선",
    "단순 이평선",
    "이평선"
  ),
  entry(
    "ema",
    "지수 이동평균선",
    "EMA",
    "추세",
    "price",
    "Exponential Moving Average",
    "지수 이평선"
  ),
  entry(
    "bollinger",
    "볼린저 밴드",
    "BB",
    "변동성",
    "price",
    "Bollinger Bands",
    "볼밴"
  ),
  entry(
    "ichimoku",
    "일목균형표",
    "",
    "추세",
    "price",
    "Ichimoku Cloud",
    "Ichimoku Kinko Hyo",
    "일목 구름대"
  ),
  entry(
    "supertrend",
    "슈퍼트렌드",
    "",
    "추세",
    "price",
    "Supertrend",
    "슈퍼 추세"
  ),
  entry(
    "volume_profile",
    "매물대 분석",
    "VP",
    "거래량",
    "price",
    "Volume Profile",
    "Volume by Price",
    "가격대별 거래량"
  ),
  entry(
    "envelope",
    "엔벨로프",
    "",
    "변동성",
    "price",
    "Moving Average Envelopes",
    "이동평균 밴드"
  ),
  entry(
    "parabolic_sar",
    "파라볼릭 SAR",
    "PSAR",
    "추세",
    "price",
    "Parabolic Stop and Reverse"
  ),
  entry(
    "price_channel",
    "프라이스 채널",
    "",
    "변동성",
    "price",
    "Price Channel",
    "가격 채널",
    "Donchian Channel",
    "돈치안 채널"
  ),
  entry(
    "vwap",
    "거래량 가중 평균가",
    "VWAP",
    "거래량",
    "price",
    "Volume Weighted Average Price",
    "거래량 가중 평균 가격"
  ),
  entry(
    "anchored_vwap",
    "고정된 VWAP",
    "AVWAP",
    "거래량",
    "price",
    "Anchored Volume Weighted Average Price",
    "Anchored VWAP",
    "앵커드 VWAP",
    "고정 거래량 가중 평균가"
  ),
  entry(
    "williams_fractal",
    "윌리엄스 프랙탈",
    "",
    "추세",
    "price",
    "Williams Fractals",
    "빌 윌리엄스"
  ),
  entry(
    "rsi",
    "상대강도지수",
    "RSI",
    "모멘텀",
    "lower",
    "Relative Strength Index",
    "알에스아이"
  ),
  entry(
    "macd",
    "이동평균 수렴·확산",
    "MACD",
    "모멘텀",
    "lower",
    "Moving Average Convergence Divergence",
    "이동평균 수렴 발산",
    "맥디",
    "엠에이씨디"
  ),
  entry(
    "stochastic",
    "스토캐스틱",
    "",
    "모멘텀",
    "lower",
    "Stochastic Oscillator",
    "스토카스틱",
    "%K",
    "%D"
  ),
  entry(
    "stochastic_rsi",
    "스토캐스틱 RSI",
    "StochRSI",
    "모멘텀",
    "lower",
    "Stochastic Relative Strength Index",
    "스토카스틱 RSI"
  ),
  entry(
    "atr",
    "평균 실제 범위",
    "ATR",
    "변동성",
    "lower",
    "Average True Range",
    "평균 진폭"
  ),
  entry(
    "obv",
    "누적 거래량",
    "OBV",
    "거래량",
    "lower",
    "On Balance Volume",
    "거래량 균형 지표"
  ),
  entry(
    "adx",
    "평균 방향성 지수",
    "ADX",
    "추세",
    "lower",
    "Average Directional Index",
    "Average Directional Movement Index"
  ),
  entry(
    "dmi",
    "방향성 운동 지표",
    "DMI",
    "추세",
    "lower",
    "Directional Movement Index",
    "Directional Movement Indicator",
    "방향성이동지표"
  ),
  entry(
    "cci",
    "상품 채널 지수",
    "CCI",
    "모멘텀",
    "lower",
    "Commodity Channel Index"
  ),
  entry(
    "mfi",
    "자금 흐름 지수",
    "MFI",
    "거래량",
    "lower",
    "Money Flow Index",
    "자금 흐름 지표"
  ),
  entry(
    "momentum",
    "모멘텀",
    "MOM",
    "모멘텀",
    "lower",
    "Momentum",
    "모멘텀 지표"
  ),
  entry(
    "roc",
    "가격 변화율",
    "ROC",
    "모멘텀",
    "lower",
    "Rate of Change",
    "가격 변동률"
  ),
  entry(
    "rmi",
    "상대 모멘텀 지수",
    "RMI",
    "모멘텀",
    "lower",
    "Relative Momentum Index"
  ),
  entry(
    "williams_r",
    "윌리엄스 %R",
    "",
    "모멘텀",
    "lower",
    "Williams Percent Range",
    "Williams %R",
    "윌리엄스 R"
  ),
  entry("disparity", "이격도", "", "모멘텀", "lower", "Disparity Index"),
  entry(
    "trix",
    "트릭스",
    "TRIX",
    "모멘텀",
    "lower",
    "Triple Exponential Average"
  ),
  entry(
    "price_oscillator",
    "프라이스 오실레이터",
    "PPO",
    "모멘텀",
    "lower",
    "Percentage Price Oscillator",
    "가격 오실레이터"
  ),
  entry("mass_index", "매스 인덱스", "", "변동성", "lower", "Mass Index"),
  entry(
    "bollinger_percent_b",
    "볼린저 밴드 %B",
    "%B",
    "변동성",
    "lower",
    "Bollinger Bands Percent B",
    "볼린저 퍼센트 B"
  ),
  entry(
    "bollinger_bandwidth",
    "볼린저 밴드폭",
    "BBW",
    "변동성",
    "lower",
    "Bollinger Bandwidth",
    "Bollinger Band Width",
    "볼린저 밴드 너비"
  ),
  entry(
    "volume_oscillator",
    "볼륨 오실레이터",
    "VO",
    "거래량",
    "lower",
    "Volume Oscillator",
    "거래량 오실레이터"
  ),
  entry(
    "intraday_intensity",
    "일중 강도 지수",
    "II",
    "거래량",
    "lower",
    "Intraday Intensity Index",
    "장중 강도 지수"
  ),
  entry(
    "chaikin_oscillator",
    "체이킨 오실레이터",
    "CHO",
    "거래량",
    "lower",
    "Chaikin Oscillator",
    "차이킨 오실레이터",
    "ADOSC"
  ),
  entry(
    "ad_line",
    "매집·분산선",
    "A/D",
    "거래량",
    "lower",
    "Accumulation Distribution Line",
    "AD Line",
    "AD 라인",
    "ADL",
    "매집 분산 지표"
  ),
];

/** @param {string} text */
function normalize(text) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}%]+/gu, "");
}

const index = indicatorCatalog.map((item) => {
  const names = [item.type, item.name, item.acronym, ...item.aliases].map(
    normalize
  );
  const placement =
    item.pane === "price"
      ? ["가격 차트", "상단 지표"]
      : ["하단 차트", "하단 지표"];
  const terms = [...names, ...[item.category, ...placement].map(normalize)];
  return { item, names, terms };
});

/**
 * @param {string} query
 * @param {(typeof indicatorCategories)[number]} [category]
 */
export function searchIndicatorCatalog(query, category) {
  const phrase = normalize(query);
  const words = query.trim().split(/\s+/u).map(normalize).filter(Boolean);
  const results = index.filter(
    ({ item }) => !category || item.category === category
  );
  if (!phrase) return results.map(({ item }) => item);
  return results
    .flatMap(({ item, names, terms }) => {
      if (names.includes(phrase)) return [{ item, rank: 0 }];
      if (names.some((name) => name.startsWith(phrase)))
        return [{ item, rank: 1 }];
      if (words.every((word) => terms.some((term) => term.includes(word))))
        return [{ item, rank: 2 }];
      return [];
    })
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}
