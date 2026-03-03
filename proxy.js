const https = require('https');
const http = require('http');

// Free proxy list sources
const PROXY_SOURCES = [
  'https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=3000&country=all&ssl=yes&anonymity=all&simplified=true',
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt',
  'https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/https.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt'
];

let cachedProxies = [];
let readyProxies = []; // Pre-tested working proxies
let lastFetch = 0;
const CACHE_DURATION = 10 * 60 * 1000; // 10 minutes

/**
 * Fetch proxy list from a URL (fast timeout)
 */
function fetchUrl(url) {
  return new Promise((resolve) => {
    const client = url.startsWith('https') ? https : http;
    const req = client.get(url, { timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { req.destroy(); resolve(''); });
  });
}

/**
 * Fetch proxies from all sources
 */
async function fetchProxyList() {
  if (cachedProxies.length > 0 && Date.now() - lastFetch < CACHE_DURATION) {
    return cachedProxies;
  }

  console.log('[PROXY] Scarico lista proxy gratuiti...');
  const allProxies = new Set();

  const results = await Promise.allSettled(
    PROXY_SOURCES.map(url => fetchUrl(url))
  );

  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) {
      const lines = result.value.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(trimmed)) {
          allProxies.add(trimmed);
        }
      }
    }
  }

  cachedProxies = Array.from(allProxies);
  lastFetch = Date.now();
  console.log(`[PROXY] Trovati ${cachedProxies.length} proxy`);

  // Shuffle
  for (let i = cachedProxies.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [cachedProxies[i], cachedProxies[j]] = [cachedProxies[j], cachedProxies[i]];
  }

  return cachedProxies;
}

/**
 * Test if a proxy works (fast - 3 second timeout)
 */
function testProxy(proxyHost, proxyPort) {
  return new Promise((resolve) => {
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: 'www.cgimilan.gov.in:443', // Test against the actual target site
      timeout: 3000
    });

    req.on('connect', (res) => {
      req.destroy();
      resolve(res.statusCode === 200);
    });

    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

/**
 * PRE-WARM: Fetch proxies and test them in advance
 * Call this BEFORE 19:30 so proxies are ready instantly
 */
async function prewarmProxies(io) {
  if (io) io.emit('status', { type: 'log', message: 'Pre-carico proxy per backup...' });
  console.log('[PROXY] Pre-warming proxy...');

  const proxies = await fetchProxyList();
  if (proxies.length === 0) {
    console.log('[PROXY] Nessun proxy disponibile');
    return;
  }

  readyProxies = [];
  const batchSize = 15;
  const maxTests = 50;
  const needed = 3; // We only need 3 working proxies ready

  for (let i = 0; i < Math.min(proxies.length, maxTests) && readyProxies.length < needed; i += batchSize) {
    const batch = proxies.slice(i, i + batchSize);

    const results = await Promise.allSettled(
      batch.map(async (proxy) => {
        const [host, port] = proxy.split(':');
        const works = await testProxy(host, parseInt(port));
        return { proxy, works };
      })
    );

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.works) {
        readyProxies.push(result.value.proxy);
        console.log(`[PROXY] Proxy pronto: ${result.value.proxy} (${readyProxies.length}/${needed})`);
      }
    }
  }

  if (readyProxies.length > 0) {
    const msg = `${readyProxies.length} proxy pronti per backup`;
    console.log(`[PROXY] ${msg}`);
    if (io) io.emit('status', { type: 'success', message: msg });
  } else {
    console.log('[PROXY] Nessun proxy funzionante trovato nel pre-warm');
    if (io) io.emit('status', { type: 'warning', message: 'Nessun proxy backup trovato' });
  }
}

/**
 * Get a pre-tested working proxy INSTANTLY (no waiting)
 * Falls back to finding one if no pre-tested available
 */
async function getReadyProxy(io) {
  // First try pre-tested proxies (instant!)
  if (readyProxies.length > 0) {
    const proxy = readyProxies.shift(); // Take first and remove it
    const url = `http://${proxy}`;
    console.log(`[PROXY] Uso proxy pre-testato: ${url}`);
    if (io) io.emit('status', { type: 'success', message: `Proxy istantaneo: ${url}` });
    return url;
  }

  // Fallback: find one now (slower)
  if (io) io.emit('status', { type: 'warning', message: 'Nessun proxy pre-testato, cerco adesso...' });
  return await findWorkingProxy(io);
}

/**
 * Find a working proxy from the list (used as fallback)
 */
async function findWorkingProxy(io) {
  const proxies = await fetchProxyList();

  if (proxies.length === 0) {
    if (io) io.emit('status', { type: 'warning', message: 'Nessun proxy trovato nelle liste gratuite' });
    return null;
  }

  if (io) io.emit('status', { type: 'log', message: `Testing ${Math.min(proxies.length, 30)} proxy...` });

  const batchSize = 15;
  const maxTests = 30;

  for (let i = 0; i < Math.min(proxies.length, maxTests); i += batchSize) {
    const batch = proxies.slice(i, i + batchSize);

    const results = await Promise.allSettled(
      batch.map(async (proxy) => {
        const [host, port] = proxy.split(':');
        const works = await testProxy(host, parseInt(port));
        return { proxy, works };
      })
    );

    for (const result of results) {
      if (result.status === 'fulfilled' && result.value.works) {
        const working = result.value.proxy;
        console.log(`[PROXY] Proxy funzionante: ${working}`);
        if (io) io.emit('status', { type: 'success', message: `Proxy trovato: ${working}` });
        return `http://${working}`;
      }
    }
  }

  if (io) io.emit('status', { type: 'warning', message: 'Nessun proxy funzionante' });
  return null;
}

module.exports = { findWorkingProxy, getReadyProxy, prewarmProxies, fetchProxyList };
