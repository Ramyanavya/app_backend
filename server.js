// server.js — NCMRWF Weather Alert Backend
// Deployed on Render.com (free tier)
// Runs every 15 minutes, checks weather for each registered user,
// sends OneSignal push notification if alert conditions are met.

const express  = require('express');
const cron     = require('node-cron');
const axios    = require('axios');

const app  = express();
app.use(express.json());

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG — set these as Environment Variables on Render.com
// ─────────────────────────────────────────────────────────────────────────────
const ONESIGNAL_APP_ID  = process.env.ONESIGNAL_APP_ID  || '966404a4-cd8a-4d04-b1f5-9a78a8b5e20d';
const ONESIGNAL_API_KEY = process.env.ONESIGNAL_API_KEY || 'psr7svghrur7uf7tick4h4oi4';
const PORT              = process.env.PORT              || 3000;
const NCMRWF_APP_ID     = '921155810533297639420383389872';

// ─────────────────────────────────────────────────────────────────────────────
// IN-MEMORY USER STORE
// Stores: { playerId, lat, lon, lastAlertKey }
// Flutter app registers users by calling POST /register
// ─────────────────────────────────────────────────────────────────────────────
const users = new Map(); // key = playerId

// ─────────────────────────────────────────────────────────────────────────────
// DEDUP STORE
// Prevents sending same alert twice in a row for same user
// key = playerId, value = last alert title sent
// ─────────────────────────────────────────────────────────────────────────────
const lastAlertSent = new Map();

// ─────────────────────────────────────────────────────────────────────────────
// DATE HELPER — same logic as WeatherService._fmtDate()
// ─────────────────────────────────────────────────────────────────────────────
function fmtDate(d) {
  const y  = d.getUTCFullYear();
  const m  = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dy = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${dy}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// BUILD NCMRWF API URL — mirrors WeatherService._buildUrls()
// Tries today first, falls back to yesterday
// ─────────────────────────────────────────────────────────────────────────────
function buildUrls(lat, lon) {
  const urls   = [];
  const utcNow = new Date();

  for (let daysBack = 0; daysBack <= 2; daysBack++) {
    const base    = new Date(Date.UTC(
      utcNow.getUTCFullYear(),
      utcNow.getUTCMonth(),
      utcNow.getUTCDate() - daysBack,
    ));
    const dateStr = fmtDate(base);
    const timeStr = `${dateStr}T00:00:00`;
    const latStr  = lat.toFixed(4);
    const lonStr  = lon.toFixed(4);

    urls.push(
      `https://api.ncmrwf.gov.in/appapi/` +
      `?coords=${latStr},${lonStr}` +
      `&odate=${dateStr}` +
      `&time=${timeStr}` +
      `&appid=${NCMRWF_APP_ID}`
    );
  }
  return urls;
}

// ─────────────────────────────────────────────────────────────────────────────
// FETCH WEATHER — tries each URL in order, returns first valid response
// ─────────────────────────────────────────────────────────────────────────────
async function fetchWeather(lat, lon) {
  const urls = buildUrls(lat, lon);

  for (const url of urls) {
    try {
      const res = await axios.get(url, {
        timeout: 30000,
        headers: { 'Accept': 'application/json' },
      });

      if (res.status === 200 && res.data && res.data.current) {
        return res.data;
      }
    } catch (err) {
      console.log(`[WeatherFetch] URL failed: ${err.message}`);
    }
  }

  throw new Error('All NCMRWF URLs failed');
}

// ─────────────────────────────────────────────────────────────────────────────
// EXTRACT CURRENT CONDITIONS
// Reads the same fields as CurrentWeather.fromNcmrwfJson()
// ─────────────────────────────────────────────────────────────────────────────
function extractConditions(data) {
  const cur = data.current || {};

  // Wind speed — same fallback chain as _parseWindSpeed()
  const windSpeed = parseFloat(
    cur.wind_speed ?? cur.windspeed ?? cur.wind_spd ?? 0
  );

  // Wind direction — same fallback as _parseWindDeg()
  const windDeg = parseFloat(cur.wind_direction ?? 0);

  // Humidity — same fallback as _parseHumidity()
  const humidity = parseFloat(
    cur.humidity ?? cur.relative_humidity ?? 0
  );

  // Temperature
  const temp = parseFloat(cur.temperature ?? 0);

  // Rain
  const rain = Math.max(0, parseFloat(cur.rain ?? 0));

  // Condition string
  const condition = (cur.condition || 'Clear').toLowerCase();

  // Also check nearest hourly slot for more accurate current values
  const now    = Date.now();
  const hourly = data.hourly || [];
  let bestSlot = null;
  let bestDiff = Infinity;

  for (const h of hourly) {
    const raw = h.time || h.datetime || '';
    // append Z if no timezone — mirrors _toUtcIso()
    const iso = raw.includes('Z') || raw.includes('+')
      ? raw.replace(' ', 'T')
      : raw.replace(' ', 'T') + 'Z';
    const dt  = new Date(iso).getTime();
    if (isNaN(dt)) continue;
    const diff = Math.abs(dt - now);
    if (diff < bestDiff) { bestDiff = diff; bestSlot = h; }
  }

  // Use hourly slot values if available (more accurate)
  const liveTemp  = bestSlot
    ? parseFloat(bestSlot.temperature ?? temp)
    : temp;
  const liveWind  = bestSlot
    ? parseFloat(bestSlot.wind_speed ?? bestSlot.windspeed ?? bestSlot.wind_spd ?? windSpeed)
    : windSpeed;
  const liveRain  = bestSlot
    ? Math.max(0, parseFloat(bestSlot.rain ?? rain))
    : rain;
  const liveCond  = bestSlot
    ? (bestSlot.condition || cur.condition || 'Clear').toLowerCase()
    : condition;

  return { temp: liveTemp, wind: liveWind, rain: liveRain, condition: liveCond };
}

// ─────────────────────────────────────────────────────────────────────────────
// BUILD ALERT — same logic as WeatherAlertService._buildAlert()
// Returns { title, body } or null if no alert needed
// ─────────────────────────────────────────────────────────────────────────────
function buildAlert({ condition, temp, wind, rain }) {
  const c = condition.toLowerCase();

  if (c.includes('thunder') || c.includes('storm')) {
    return {
      title: '⛈ Thunderstorm Warning',
      body : 'A thunderstorm is approaching your area. Stay indoors.',
    };
  }
  if (c.includes('snow') || c.includes('sleet') || c.includes('blizzard')) {
    return {
      title: '❄️ Snow Alert',
      body : 'Snowfall expected. Drive carefully and stay warm.',
    };
  }
  if (wind > 30) {
    return {
      title: '💨 Windy Conditions',
      body : `Winds at ${Math.round(wind)} km/h today. Secure loose objects.`,
    };
  }
  if (rain > 10) {
    return {
      title: '🌧 Heavy Rainfall Alert',
      body : `Expecting ${Math.round(rain)}mm of rain. Carry an umbrella.`,
    };
  }
  if (c.includes('rain') || c.includes('drizzle') || c.includes('shower')) {
    return {
      title: '🌧 Rain Expected',
      body : "Rainy conditions today. Don't forget your umbrella.",
    };
  }
  if (c.includes('fog') || c.includes('mist') || c.includes('haze')) {
    return {
      title: '🌫 Fog Advisory',
      body : 'Low visibility conditions. Drive carefully today.',
    };
  }
  if (temp >= 42) {
    return {
      title: '🌡 Extreme Heat Warning',
      body : `Temperature at ${Math.round(temp)}°C. Stay hydrated and avoid direct sun.`,
    };
  }
  if (temp >= 35) {
    return {
      title: '☀️ Heat Advisory',
      body : `Hot day at ${Math.round(temp)}°C. Stay hydrated.`,
    };
  }
  if (c.includes('sunny') || c.includes('clear')) {
    return {
      title: '☀️ Clear & Sunny',
      body : `Sunny day ahead, ${Math.round(temp)}°C. Great weather today!`,
    };
  }
  if (temp <= 10) {
    return {
      title: '🥶 Cold Weather Alert',
      body : `Temperature at ${Math.round(temp)}°C. Dress warmly today.`,
    };
  }

  return null; // normal weather — no alert
}

// ─────────────────────────────────────────────────────────────────────────────
// SEND ONESIGNAL PUSH — to a single device by playerId
// ─────────────────────────────────────────────────────────────────────────────
async function sendPush(playerId, title, body) {
  const res = await axios.post(
    'https://onesignal.com/api/v1/notifications',
    {
      app_id             : ONESIGNAL_APP_ID,
      include_player_ids : [playerId],
      headings           : { en: title },
      contents           : { en: body  },
      android_visibility : 1,
      priority           : 10,
      data               : { screen: 'forecast' },
    },
    {
      headers: {
        'Content-Type' : 'application/json',
        'Authorization': `Basic ${ONESIGNAL_API_KEY}`,
      },
      timeout: 15000,
    }
  );

  if (res.status !== 200) {
    throw new Error(`OneSignal ${res.status}: ${JSON.stringify(res.data)}`);
  }

  return res.data;
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN ALERT JOB — runs every 15 minutes
// For each registered user: fetch weather → build alert → send if needed
// ─────────────────────────────────────────────────────────────────────────────
async function runAlertJob() {
  const userList = Array.from(users.values());

  if (userList.length === 0) {
    console.log('[AlertJob] No registered users — skipping');
    return;
  }

  console.log(`[AlertJob] ▶ Running for ${userList.length} users at ${new Date().toISOString()}`);

  for (const user of userList) {
    try {
      console.log(`[AlertJob] Checking weather for ${user.playerId.substring(0, 8)}... lat=${user.lat} lon=${user.lon}`);

      // 1. Fetch weather
      const data       = await fetchWeather(user.lat, user.lon);
      const conditions = extractConditions(data);

      console.log(`[AlertJob]   condition="${conditions.condition}" temp=${conditions.temp}°C wind=${conditions.wind}km/h rain=${conditions.rain}mm`);

      // 2. Build alert
      const alert = buildAlert(conditions);
      if (!alert) {
        console.log(`[AlertJob]   No alert needed for this user`);
        continue;
      }

      // 3. Dedup — don't send same alert twice in a row
      const lastSent = lastAlertSent.get(user.playerId);
      if (lastSent === alert.title) {
        console.log(`[AlertJob]   Skipping duplicate alert: "${alert.title}"`);
        continue;
      }

      // 4. Send push
      await sendPush(user.playerId, alert.title, alert.body);
      lastAlertSent.set(user.playerId, alert.title);

      console.log(`[AlertJob]   ✅ Sent: "${alert.title}" → ${user.playerId.substring(0, 8)}...`);

      // Small delay between users to avoid rate limiting
      await new Promise(r => setTimeout(r, 500));

    } catch (err) {
      console.error(`[AlertJob]   ❌ Error for ${user.playerId.substring(0, 8)}...: ${err.message}`);
    }
  }

  console.log('[AlertJob] ✅ Job complete');
}

// ─────────────────────────────────────────────────────────────────────────────
// REST ENDPOINTS
// ─────────────────────────────────────────────────────────────────────────────

// ── POST /register — Flutter app calls this on launch ────────────────────────
// Body: { "playerId": "...", "lat": 28.6139, "lon": 77.2090 }
app.post('/register', (req, res) => {
  const { playerId, lat, lon } = req.body;

  if (!playerId || lat === undefined || lon === undefined) {
    return res.status(400).json({ error: 'playerId, lat and lon are required' });
  }

  const existing = users.get(playerId);
  users.set(playerId, {
    playerId,
    lat      : parseFloat(lat),
    lon      : parseFloat(lon),
    updatedAt: new Date().toISOString(),
  });

  const action = existing ? 'updated' : 'registered';
  console.log(`[Register] ${action}: ${playerId.substring(0, 8)}... lat=${lat} lon=${lon}`);

  res.json({ success: true, action, userCount: users.size });
});

// ── POST /unregister — called when user logs out ──────────────────────────────
// Body: { "playerId": "..." }
app.post('/unregister', (req, res) => {
  const { playerId } = req.body;
  if (!playerId) return res.status(400).json({ error: 'playerId required' });

  users.delete(playerId);
  lastAlertSent.delete(playerId);
  console.log(`[Unregister] ${playerId.substring(0, 8)}...`);

  res.json({ success: true, userCount: users.size });
});

// ── GET /health — Render.com uses this to keep service alive ─────────────────
app.get('/health', (_, res) => {
  res.json({
    status   : 'ok',
    users    : users.size,
    uptime   : Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

// ── GET / — basic info page ───────────────────────────────────────────────────
app.get('/', (_, res) => {
  res.json({
    name       : 'NCMRWF Weather Alert Service',
    version    : '1.0.0',
    users      : users.size,
    schedule   : 'Every 15 minutes',
    endpoints  : ['POST /register', 'POST /unregister', 'GET /health'],
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// CRON SCHEDULE — every 15 minutes
// ─────────────────────────────────────────────────────────────────────────────
cron.schedule('*/15 * * * *', () => {
  runAlertJob().catch(err => {
    console.error('[Cron] Unhandled error:', err.message);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// START SERVER
// ─────────────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`✅ NCMRWF Alert Server running on port ${PORT}`);
  console.log(`📍 Registered users: ${users.size}`);
  console.log(`⏰ Alert job scheduled: every 15 minutes`);

  // Run once immediately on startup so you can test right away
  setTimeout(() => {
    console.log('[Startup] Running initial alert check...');
    runAlertJob().catch(err => console.error('[Startup] Error:', err.message));
  }, 5000);
});