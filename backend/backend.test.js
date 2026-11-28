import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  determineUmbrellaEmoji,
  getNYDateAndHour,
  handleUmbrella,
  mapForecastTextToWmoCode,
  setWeatherTestState,
  sliceRemainingCodes
} from './backend.js';

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

async function requestUmbrella() {
  let status = 200;
  let body;
  const res = {
    status(code) {
      status = code;
      return this;
    },
    json(payload) {
      body = payload;
      return this;
    }
  };
  await handleUmbrella({}, res);
  return { status, body };
}

afterEach(() => {
  setWeatherTestState({ resetCache: true });
});

describe('NY date/hour and weather mapping', () => {
  it('formats NY date and hour across midnight', () => {
    assert.deepEqual(
      getNYDateAndHour(new Date(Date.UTC(2026, 10, 29, 4, 30, 0))),
      { nyDate: '2026-11-28', nyHour: 23 }
    );
    assert.deepEqual(
      getNYDateAndHour(new Date(Date.UTC(2026, 10, 29, 5, 0, 0))),
      { nyDate: '2026-11-29', nyHour: 0 }
    );
  });

  it('maps NWS shortForecast and MET symbol_code strings to WMO codes', () => {
    assert.equal(mapForecastTextToWmoCode('Showers And Thunderstorms'), 95);
    assert.equal(mapForecastTextToWmoCode('rainandthunder'), 95);
    assert.equal(mapForecastTextToWmoCode('Rain And Snow'), 71);
    assert.equal(mapForecastTextToWmoCode('sleet'), 71);
    assert.equal(mapForecastTextToWmoCode('Chance Rain Showers'), 61);
    assert.equal(mapForecastTextToWmoCode('lightrain'), 61);
    assert.equal(mapForecastTextToWmoCode('Partly Sunny'), 2);
    assert.equal(mapForecastTextToWmoCode('partlycloudy_day'), 2);
    assert.equal(mapForecastTextToWmoCode('Mostly Sunny'), 0);
    assert.equal(mapForecastTextToWmoCode('clearsky_night'), 0);
    assert.equal(mapForecastTextToWmoCode('Mostly Cloudy'), 3);
    assert.equal(mapForecastTextToWmoCode('cloudy'), 3);
  });

  it('slices remaining hours and picks priority emoji', () => {
    const codes = sliceRemainingCodes({ 17: 61, 18: 2, 20: 61, 23: 0 }, 18);
    assert.deepEqual(codes, [2, 61, 0]);
    assert.equal(determineUmbrellaEmoji(codes), '☔');
    assert.equal(determineUmbrellaEmoji([2, 0, 3]), '⛅');
    assert.equal(determineUmbrellaEmoji([]), '☀️');
  });
});

describe('/umbrella fallback and caching', () => {
  it('falls back to NWS when Open-Meteo returns 429 and caches the result', async () => {
    const { nyDate, nyHour } = getNYDateAndHour();
    const calls = [];

    const mockFetch = async url => {
      calls.push(url);
      if (url.includes('open-meteo.com')) {
        return jsonResponse({ error: true, reason: 'Hourly API request limit exceeded' }, 429);
      }
      if (url.includes('api.weather.gov')) {
        return jsonResponse({
          properties: {
            periods: [
              {
                startTime: new Date().toISOString(),
                shortForecast: 'Light Rain'
              },
              {
                startTime: `${nyDate}T23:00:00-05:00`,
                shortForecast: 'Mostly Clear'
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    setWeatherTestState({ fetchFn: mockFetch, resetCache: true });

    const first = await requestUmbrella();
    assert.equal(first.status, 200);
    assert.equal(first.body.emoji, '☔');
    assert.ok(first.body.checkedHours >= 1);
    assert.equal(calls.length, 2);

    const second = await requestUmbrella();
    assert.equal(second.status, 200);
    assert.equal(second.body.emoji, '☔');
    assert.equal(calls.length, 2);
  });

  it('falls back to MET Norway when both Open-Meteo and NWS fail', async () => {
    const mockFetch = async url => {
      if (url.includes('open-meteo.com')) {
        return jsonResponse({ error: true, reason: 'Daily limit exceeded' }, 429);
      }
      if (url.includes('api.weather.gov')) {
        return jsonResponse({ title: 'Service Unavailable' }, 503);
      }
      if (url.includes('api.met.no')) {
        return jsonResponse({
          properties: {
            timeseries: [
              {
                time: new Date().toISOString(),
                data: { next_1_hours: { summary: { symbol_code: 'partlycloudy_day' } } }
              }
            ]
          }
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    setWeatherTestState({ fetchFn: mockFetch, resetCache: true });

    const result = await requestUmbrella();
    assert.equal(result.status, 200);
    assert.equal(result.body.emoji, '⛅');
    assert.equal(result.body.checkedHours, 1);
  });

  it('returns 500 when all providers fail and no cache exists', async () => {
    const mockFetch = async () => jsonResponse({ error: true }, 503);
    setWeatherTestState({ fetchFn: mockFetch, resetCache: true });

    const result = await requestUmbrella();
    assert.equal(result.status, 500);
    assert.deepEqual(result.body, { error: 'Failed to fetch weather data' });
  });
});
