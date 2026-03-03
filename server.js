const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const schedule = require('node-schedule');
const { v4: uuidv4 } = require('uuid');
const { runBooking, runBookingMainLoop } = require('./automation');
const { extractPassportData } = require('./ocr');
const { findWorkingProxy, getReadyProxy, prewarmProxies, fetchProxyList } = require('./proxy');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const PORT = 3000;
const DATA_FILE = path.join(__dirname, 'data', 'profiles.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));
app.use('/screenshots', express.static(path.join(__dirname, 'screenshots')));

// Multer config for passport uploads
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `passport_${Date.now()}${ext}`);
  }
});
const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = ['.jpg', '.jpeg', '.png', '.pdf', '.webp'];
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, allowed.includes(ext));
  },
  limits: { fileSize: 10 * 1024 * 1024 } // 10MB
});

// State
let schedulerJob = null;
let schedulerActive = false;
let bookingConfig = {
  preferredDate: '',
  profileIds: [],
  autoRetry: true,
  proxyUrl: '',
  serviceType: 'passport application'
};
let currentBookingStatus = null;
let activeBrowser = null;

// --- Helper functions ---
function loadProfiles() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
  } catch {
    return [];
  }
}

function saveProfiles(profiles) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(profiles, null, 2));
}

// --- API Routes ---

// Get all profiles
app.get('/api/profiles', (req, res) => {
  res.json(loadProfiles());
});

// Add profile manually
app.post('/api/profiles', (req, res) => {
  const profiles = loadProfiles();
  const profile = {
    id: uuidv4(),
    name: req.body.name || '',
    dob: req.body.dob || '',
    passport: req.body.passport || '',
    arn: req.body.arn || '',
    email: req.body.email || '',
    phone: req.body.phone || '',
    createdAt: new Date().toISOString()
  };
  profiles.push(profile);
  saveProfiles(profiles);
  res.json(profile);
});

// Update profile
app.put('/api/profiles/:id', (req, res) => {
  const profiles = loadProfiles();
  const idx = profiles.findIndex(p => p.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Profilo non trovato' });
  profiles[idx] = { ...profiles[idx], ...req.body, id: profiles[idx].id };
  saveProfiles(profiles);
  res.json(profiles[idx]);
});

// Delete profile
app.delete('/api/profiles/:id', (req, res) => {
  let profiles = loadProfiles();
  profiles = profiles.filter(p => p.id !== req.params.id);
  saveProfiles(profiles);
  res.json({ ok: true });
});

// Upload passport and OCR
app.post('/api/ocr', upload.single('passport'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Nessun file caricato' });
  try {
    const data = await extractPassportData(req.file.path);

    // Extract phone number from original filename (user names file with phone number)
    const originalName = path.parse(req.file.originalname).name;
    const phoneFromName = originalName.replace(/[^0-9+]/g, '');
    if (phoneFromName.length >= 6 && !data.phone) {
      data.phone = phoneFromName;
      console.log('[OCR] Telefono estratto dal nome file:', data.phone);
    }

    // Always set email and ARN automatically
    data.email = 'kmrnnwr11@gmail.com';
    data.arn = '';

    res.json(data);
  } catch (err) {
    res.status(500).json({ error: 'Errore OCR: ' + err.message });
  }
});

// Get booking config
app.get('/api/config', (req, res) => {
  res.json({
    ...bookingConfig,
    schedulerActive,
    status: currentBookingStatus
  });
});

// Set booking config
app.post('/api/config', (req, res) => {
  bookingConfig = {
    preferredDate: req.body.preferredDate || bookingConfig.preferredDate,
    profileIds: req.body.profileIds || bookingConfig.profileIds,
    autoRetry: req.body.autoRetry !== undefined ? req.body.autoRetry : bookingConfig.autoRetry,
    proxyUrl: req.body.proxyUrl !== undefined ? req.body.proxyUrl : bookingConfig.proxyUrl,
    serviceType: req.body.serviceType || bookingConfig.serviceType
  };
  res.json(bookingConfig);
});

// Test Bypass IP - launches browser with a new proxy to prove IP change
app.get('/api/proxy/test-bypass', async (req, res) => {
  try {
    io.emit('status', { type: 'log', message: 'Inizio test BYPASS IP...' });
    const proxy = await getReadyProxy(io);
    if (!proxy) {
      return res.status(500).json({ error: 'Nessun proxy pronto. Riprova tra poco.' });
    }

    // Launching browser with proxy
    const { launchBrowser } = require('./automation');
    const browser = await launchBrowser(proxy, io);

    // Just keep it open for the user to see or navigate
    const page = await browser.newPage();
    await page.goto('https://www.cgimilan.gov.in/apt/appointment.php', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(e => {
      io.emit('status', { type: 'warning', message: 'Il caricamento del sito tramite proxy è lento, ma il tunnel è attivo.' });
    });

    res.json({ ok: true, proxy });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Activate scheduler
app.post('/api/scheduler/start', (req, res) => {
  if (schedulerJob) schedulerJob.cancel();

  // Pre-warm proxies at 19:29:00 (50 seconds before booking)
  const proxyWarmJob = schedule.scheduleJob('0 29 19 * * *', async () => {
    console.log('[SCHEDULER] Pre-carico proxy backup...');
    io.emit('status', { type: 'log', message: 'Pre-carico proxy per backup (19:29:00)...' });
    await prewarmProxies(io);
  });

  // Start booking at 19:29:50
  schedulerJob = schedule.scheduleJob('50 29 19 * * *', () => {
    console.log('[SCHEDULER] Avvio prenotazione automatica...');
    startBookingProcess();
  });

  // Store proxy job for cleanup
  schedulerJob._proxyWarmJob = proxyWarmJob;

  schedulerActive = true;
  io.emit('scheduler', { active: true });
  console.log('[SCHEDULER] Attivato - proxy pre-load 19:29:00, avvio bot 19:29:50');
  res.json({ active: true, next: schedulerJob.nextInvocation() });
});

// Deactivate scheduler
app.post('/api/scheduler/stop', (req, res) => {
  if (schedulerJob) {
    if (schedulerJob._proxyWarmJob) schedulerJob._proxyWarmJob.cancel();
    schedulerJob.cancel();
    schedulerJob = null;
  }
  schedulerActive = false;
  io.emit('scheduler', { active: false });
  console.log('[SCHEDULER] Disattivato');
  res.json({ active: false });
});

// Manual start (test button)
app.post('/api/start', async (req, res) => {
  if (currentBookingStatus && currentBookingStatus.running) {
    console.log('[MANUAL] Bot gia in esecuzione, lo riavvio...');
    try {
      if (activeBrowser) {
        await activeBrowser.close().catch(() => { });
        activeBrowser = null;
      }
    } catch (e) { }
  }

  console.log('[MANUAL] Avvio manuale prenotazione...');
  startBookingProcess();
  res.json({ started: true });
});

// Stop booking (Force Close)
app.post('/api/stop', async (req, res) => {
  console.log('[MANUAL] Richiesta arresto bot...');
  try {
    if (activeBrowser) {
      await activeBrowser.close().catch(() => { });
      activeBrowser = null;
      io.emit('status', { type: 'error', message: '🛑 BOT FERMATO MANUALMENTE' });
    }
    if (currentBookingStatus) {
      currentBookingStatus.running = false;
    }
    res.json({ stopped: true });
  } catch (err) {
    console.log('Stop error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get status
app.get('/api/status', (req, res) => {
  res.json({ status: currentBookingStatus, schedulerActive });
});

// Test proxy - find a working one
app.post('/api/proxy/test', async (req, res) => {
  try {
    io.emit('status', { type: 'log', message: 'Cerco proxy funzionante...' });
    const proxy = await findWorkingProxy(io);
    if (proxy) {
      bookingConfig.proxyUrl = proxy;
      res.json({ success: true, proxy });
    } else {
      res.json({ success: false, message: 'Nessun proxy funzionante trovato' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get proxy list count
app.get('/api/proxy/list', async (req, res) => {
  const list = await fetchProxyList();
  res.json({ count: list.length });
});

// --- Booking Process ---
async function startBookingProcess() {
  const profiles = loadProfiles();
  const selectedProfiles = bookingConfig.profileIds.length > 0
    ? profiles.filter(p => bookingConfig.profileIds.includes(p.id))
    : profiles;

  if (selectedProfiles.length === 0) {
    const msg = 'Nessun profilo selezionato per la prenotazione';
    console.log('[BOT]', msg);
    io.emit('status', { type: 'error', message: msg });
    return;
  }

  currentBookingStatus = {
    running: true,
    startedAt: new Date().toISOString(),
    results: []
  };
  io.emit('status', { type: 'started', profiles: selectedProfiles.length });

  try {
    activeBrowser = await runBooking({
      profiles: selectedProfiles,
      preferredDate: bookingConfig.preferredDate,
      autoRetry: bookingConfig.autoRetry,
      proxyUrl: bookingConfig.proxyUrl,
      serviceType: bookingConfig.serviceType,
      io,
      onCaptcha: (imageBase64) => {
        return new Promise((resolve) => {
          io.emit('captcha', { image: imageBase64 });
          // Wait for user to submit captcha via socket
          const handler = (data) => {
            io.off('captcha-response', handler);
            resolve(data.code);
          };
          io.on('captcha-response', handler);
        });
      },
      onResult: (profileId, result) => {
        currentBookingStatus.results.push({ profileId, ...result });
        io.emit('booking-result', { profileId, ...result });

        // Update profile status in database
        const allProfiles = loadProfiles();
        const pIdx = allProfiles.findIndex(p => p.id === profileId);
        if (pIdx !== -1) {
          allProfiles[pIdx].status = result.success ? 'prenotato' : 'manca';
          if (result.success) {
            allProfiles[pIdx].appointmentDate = result.appointmentDate || '';
            allProfiles[pIdx].appointmentTime = result.appointmentTime || '';
          }
          saveProfiles(allProfiles);
        }
      }
    });

    if (activeBrowser) {
      await runBookingMainLoop(activeBrowser, {
        profiles: selectedProfiles,
        preferredDate: bookingConfig.preferredDate,
        autoRetry: bookingConfig.autoRetry,
        io,
        onCaptcha: (imageBase64) => {
          return new Promise((resolve) => {
            io.emit('captcha', { image: imageBase64 });
            const handler = (data) => {
              io.off('captcha-response', handler);
              resolve(data.code);
            };
            io.on('captcha-response', handler);
          });
        },
        onResult: (profileId, result) => {
          currentBookingStatus.results.push({ profileId, ...result });
          io.emit('booking-result', { profileId, ...result });

          const allProfiles = loadProfiles();
          const pIdx = allProfiles.findIndex(p => p.id === profileId);
          if (pIdx !== -1) {
            allProfiles[pIdx].status = result.success ? 'prenotato' : 'manca';
            if (result.success) {
              allProfiles[pIdx].appointmentDate = result.appointmentDate || '';
              allProfiles[pIdx].appointmentTime = result.appointmentTime || '';
            }
            saveProfiles(allProfiles);
          }
        },
        serviceType: bookingConfig.serviceType
      });
    }
  } catch (err) {
    console.error('[BOT] Errore:', err.message);
    io.emit('status', { type: 'error', message: err.message });
  }

  activeBrowser = null;
  currentBookingStatus.running = false;
  currentBookingStatus.finishedAt = new Date().toISOString();
  io.emit('status', { type: 'finished', results: currentBookingStatus.results });
}

// --- Socket.IO ---
io.on('connection', (socket) => {
  console.log('[SOCKET] Client connesso');

  socket.on('captcha-response', (data) => {
    io.emit('captcha-response', data);
  });

  socket.on('disconnect', () => {
    console.log('[SOCKET] Client disconnesso');
  });
});

// --- Start Server ---
server.listen(PORT, () => {
  console.log(`\n========================================`);
  console.log(`  APPOINTMENT BOT - CGI Milano`);
  console.log(`  Dashboard: http://localhost:${PORT}`);
  console.log(`========================================\n`);
});
