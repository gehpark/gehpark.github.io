import express from 'express';
import fetch from 'node-fetch';
import cors from 'cors';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import esMain from 'es-main';

const app = express();

const STOP_IDS = {
  line23Downtown: '222S', // 125 St (2/3) southbound
  line45Downtown: '621S'  // 125 St (4/5/6) southbound
};

const MTA_123456_URL = 'https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/nyct%2Fgtfs';

const UMBRELLA_LAT = 40.8116;
const UMBRELLA_LON = -73.9536;
const WEATHER_TIMEZONE = 'America/New_York';
const NWS_HOURLY_URL = 'https://api.weather.gov/gridpoints/OKX/34,47/forecast/hourly';
const WEATHER_USER_AGENT = 'gehpark-umbrella-app (https://gehpark.github.io)';
const WEATHER_CACHE_TTL_MS = 15 * 60 * 1000;
const OPEN_METEO_COOLDOWN_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;

let weatherCache = null;
let openMeteoBlockedUntil = 0;
let weatherFetch = fetch;

app.use(cors({
  origin: [
    'https://gehpark.github.io',
    'http://gehpark.github.io',
    'http://localhost:8000',
    'https://localhost:8000',
    'http://localhost:3000',
    'http://127.0.0.1:5500'
  ]
}));

async function fetchMTAData() {
  const response = await fetch(MTA_123456_URL);
  if (!response.ok) {
    throw new Error(`MTA feed request failed with status ${response.status}`);
  }
  const buffer = await response.arrayBuffer();
  return GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(
    new Uint8Array(buffer)
  );
}

function parse125DowntownArrivals(feed) {
  const now = Math.floor(Date.now() / 1000);
  const arrivals = {
    line23Downtown: [],
    line45Downtown: []
  };

  feed.entity.forEach(entity => {
    if (!entity.tripUpdate) return;

    const trip = entity.tripUpdate.trip;
    const routeId = trip.routeId;
    const stopTimeUpdates = entity.tripUpdate.stopTimeUpdate || [];

    if (!['2', '3', '4', '5'].includes(routeId)) return;

    stopTimeUpdates.forEach(stopTime => {
      const stopId = stopTime.stopId;
      const is23 = stopId === STOP_IDS.line23Downtown && ['2', '3'].includes(routeId);
      const is45 = stopId === STOP_IDS.line45Downtown && ['4', '5'].includes(routeId);

      if (!is23 && !is45) return;

      const arrivalTime = stopTime.arrival?.time || stopTime.departure?.time;
      if (!arrivalTime) return;

      const timestamp = Number(arrivalTime);
      const minutesUntilArrival = Math.floor((timestamp - now) / 60);

      if (minutesUntilArrival >= 0 && minutesUntilArrival <= 30) {
        const item = {
          minutes: minutesUntilArrival,
          arrivalTime: new Date(timestamp * 1000),
          tripId: trip.tripId,
          routeId,
          stopId
        };

        if (is23) {
          arrivals.line23Downtown.push(item);
        } else if (is45) {
          arrivals.line45Downtown.push(item);
        }
      }
    });
  });

  arrivals.line23Downtown.sort((a, b) => a.minutes - b.minutes);
  arrivals.line45Downtown.sort((a, b) => a.minutes - b.minutes);

  arrivals.line23Downtown = arrivals.line23Downtown.slice(0, 4);
  arrivals.line45Downtown = arrivals.line45Downtown.slice(0, 4);

  return arrivals;
}

function getNYDateAndHour(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: WEATHER_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false
  }).formatToParts(date);

  const get = type => parts.find(p => p.type === type)?.value;
  return {
    nyDate: `${get('year')}-${get('month')}-${get('day')}`,
    nyHour: parseInt(get('hour'), 10) % 24
  };
}

function mapForecastTextToWmoCode(text = '') {
  if (/thunder|t-?storm/i.test(text)) return 95;
  if (/snow|sleet|blizzard|freezing|ice|wintry|hail|flurr/i.test(text)) return 71;
  if (/rain|shower|drizzle/i.test(text)) return 61;
  if (/partly/i.test(text)) return 2;
  if (/sunny|clear|fair/i.test(text)) return 0;
  return 3;
}

function sliceRemainingCodes(codesByHour, currentHour) {
  const remaining = [];
  for (let hour = currentHour; hour < 24; hour++) {
    if (codesByHour[hour] !== undefined) {
      remaining.push(codesByHour[hour]);
    }
  }
  return remaining;
}

async function fetchJsonWithTimeout(url, headers = {}) {
  const response = await weatherFetch(url, {
    headers,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
  });

  if (!response.ok) {
    const err = new Error(`Upstream ${response.status} from ${url}`);
    err.status = response.status;
    throw err;
  }

  return response.json();
}

async function fetchOpenMeteoCodes(todayNY) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${UMBRELLA_LAT}&longitude=${UMBRELLA_LON}&hourly=weather_code&timezone=America%2FNew_York&forecast_days=1`;
  let data;
  try {
    data = await fetchJsonWithTimeout(url);
  } catch (error) {
    if (error.status === 429) {
      openMeteoBlockedUntil = Date.now() + OPEN_METEO_COOLDOWN_MS;
    }
    throw error;
  }

  const codes = data?.hourly?.weather_code;
  if (!Array.isArray(codes) || codes.length === 0) {
    throw new Error(data?.reason || 'Open-Meteo response missing hourly.weather_code');
  }

  const codesByHour = {};
  const times = data.hourly.time;
  codes.forEach((code, idx) => {
    if (typeof code !== 'number') return;
    if (Array.isArray(times) && typeof times[idx] === 'string') {
      const [datePart, timePart = ''] = times[idx].split('T');
      const hour = parseInt(timePart.slice(0, 2), 10);
      if (datePart === todayNY && hour >= 0 && hour < 24) {
        codesByHour[hour] = code;
      }
    } else if (idx >= 0 && idx < 24) {
      codesByHour[idx] = code;
    }
  });
  return codesByHour;
}

async function fetchNWSWeatherCodes(todayNY) {
  const data = await fetchJsonWithTimeout(NWS_HOURLY_URL, {
    'User-Agent': WEATHER_USER_AGENT,
    Accept: 'application/geo+json'
  });

  const periods = data?.properties?.periods;
  if (!Array.isArray(periods) || periods.length === 0) {
    throw new Error('NWS response missing properties.periods');
  }

  const codesByHour = {};
  for (const period of periods) {
    if (!period?.startTime) continue;
    const { nyDate, nyHour } = getNYDateAndHour(new Date(period.startTime));
    if (nyDate === todayNY && codesByHour[nyHour] === undefined) {
      codesByHour[nyHour] = mapForecastTextToWmoCode(period.shortForecast);
    }
  }
  return codesByHour;
}

async function fetchMetNoWeatherCodes(todayNY) {
  const url = `https://api.met.no/weatherapi/locationforecast/2.0/compact?lat=${UMBRELLA_LAT}&lon=${UMBRELLA_LON}`;
  const data = await fetchJsonWithTimeout(url, {
    'User-Agent': WEATHER_USER_AGENT
  });

  const timeseries = data?.properties?.timeseries;
  if (!Array.isArray(timeseries) || timeseries.length === 0) {
    throw new Error('MET Norway response missing properties.timeseries');
  }

  const codesByHour = {};
  for (const entry of timeseries) {
    if (!entry?.time) continue;
    const { nyDate, nyHour } = getNYDateAndHour(new Date(entry.time));
    const symbolCode =
      entry.data?.next_1_hours?.summary?.symbol_code ||
      entry.data?.next_6_hours?.summary?.symbol_code;
    if (nyDate === todayNY && symbolCode && codesByHour[nyHour] === undefined) {
      codesByHour[nyHour] = mapForecastTextToWmoCode(symbolCode);
    }
  }
  return codesByHour;
}

async function getTodayCodesByHour(todayNY, currentHour) {
  const nowMs = Date.now();
  if (
    weatherCache &&
    weatherCache.nyDate === todayNY &&
    nowMs - weatherCache.fetchedAt < WEATHER_CACHE_TTL_MS
  ) {
    return weatherCache.codesByHour;
  }

  const providers = [];
  if (nowMs >= openMeteoBlockedUntil) {
    providers.push(['Open-Meteo', fetchOpenMeteoCodes]);
  }
  providers.push(['NWS', fetchNWSWeatherCodes]);
  providers.push(['MET Norway', fetchMetNoWeatherCodes]);

  const errors = [];
  for (const [name, fetcher] of providers) {
    try {
      const codesByHour = await fetcher(todayNY);
      if (sliceRemainingCodes(codesByHour, currentHour).length > 0) {
        weatherCache = { nyDate: todayNY, codesByHour, source: name, fetchedAt: Date.now() };
        return codesByHour;
      }
      errors.push(`${name}: no forecast hours remaining for ${todayNY}`);
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }

  if (weatherCache && weatherCache.nyDate === todayNY) {
    console.warn('Serving stale cached weather after provider failures:', errors.join('; '));
    return weatherCache.codesByHour;
  }

  throw new Error(errors.join('; '));
}

function determineUmbrellaEmoji(codes) {
  if (codes.some(c => [95, 96, 99].includes(c))) {
    return '⛈️';
  }
  if (codes.some(c => (c >= 71 && c <= 77) || c === 85 || c === 86)) {
    return '❄️';
  }
  if (codes.some(c => (c >= 51 && c <= 67) || (c >= 80 && c <= 82))) {
    return '☔';
  }

  const currentCode = codes[0] ?? 0;
  if (currentCode === 0 || currentCode === 1) {
    return '☀️';
  }
  if (currentCode === 2) {
    return '⛅';
  }
  return '☁️';
}

app.get('/api/trains', async (req, res) => {
  try {
    const feed = await fetchMTAData();
    const data = parse125DowntownArrivals(feed);
    res.json({
      success: true,
      data,
      lastUpdated: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error fetching/parsing train arrivals:', error);
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

async function handleUmbrella(req, res) {
  try {
    const { nyDate: todayNY, nyHour: currentHour } = getNYDateAndHour();
    const codesByHour = await getTodayCodesByHour(todayNY, currentHour);
    const remainingCodes = sliceRemainingCodes(codesByHour, currentHour);

    res.json({
      emoji: determineUmbrellaEmoji(remainingCodes),
      checkedHours: remainingCodes.length
    });
  } catch (error) {
    console.error('Error fetching weather for /umbrella:', error);
    res.status(500).json({ error: 'Failed to fetch weather data' });
  }
}

app.get('/umbrella', handleUmbrella);

const PORT = process.env.PORT || 3000;
if (esMain(import.meta)) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

function setWeatherTestState({ fetchFn = fetch, resetCache = false } = {}) {
  weatherFetch = fetchFn;
  if (resetCache) {
    weatherCache = null;
    openMeteoBlockedUntil = 0;
  }
}

export {
  determineUmbrellaEmoji,
  fetchMetNoWeatherCodes,
  fetchNWSWeatherCodes,
  fetchOpenMeteoCodes,
  getNYDateAndHour,
  getTodayCodesByHour,
  handleUmbrella,
  mapForecastTextToWmoCode,
  setWeatherTestState,
  sliceRemainingCodes
};
export default app;

