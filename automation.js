const puppeteer = require('puppeteer');
const path = require('path');
const fs = require('fs');
const { getReadyProxy } = require('./proxy');

const SITE_URL = 'https://www.cgimilan.gov.in/apt/appointment.php';
const SCREENSHOTS_DIR = path.join(__dirname, 'screenshots');

if (!fs.existsSync(SCREENSHOTS_DIR)) fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

/**
 * Launch Chrome with optional proxy
 */
async function launchBrowser(proxyUrl, io) {
  const launchArgs = [
    '--start-maximized',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-web-security',
    '--disable-features=IsolateOrigins,site-per-process'
  ];

  if (proxyUrl) {
    launchArgs.push(`--proxy-server=${proxyUrl.replace('http://', '')}`);
    io.emit('status', { type: 'log', message: `Configuro tunnel Proxy: ${proxyUrl}` });
  } else {
    io.emit('status', { type: 'log', message: 'Uso connessione internet diretta (senza proxy)...' });
  }

  const userDataDir = path.join(__dirname, '.browser_data');
  if (!fs.existsSync(userDataDir)) fs.mkdirSync(userDataDir);

  const browser = await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    userDataDir,
    args: [
      ...launchArgs,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-notifications',
      '--disable-popup-blocking'
    ]
  });

  // Consenti i download automaticamente nella cartella screenshots
  const [page] = await browser.pages();
  const client = await page.target().createCDPSession();
  await client.send('Page.setDownloadBehavior', {
    behavior: 'allow',
    downloadPath: SCREENSHOTS_DIR,
  });

  // Verifica IP rapida se c'è un proxy
  if (proxyUrl && io) {
    try {
      const page = await browser.newPage();
      await page.goto('http://api.ipify.org', { timeout: 10000 }).catch(() => { });
      const ip = await page.evaluate(() => document.body.innerText).catch(() => 'n/a');
      io.emit('status', { type: 'success', message: `✅ Tunnel attivo! Nuovo IP navigazione: ${ip}` });
      await page.close();
    } catch (e) {
      console.log('IP check failed', e.message);
    }
  }

  return browser;
}

/**
 * Run booking for multiple profiles sequentially
 * If site blocks, auto-finds a free proxy and relaunches Chrome
 */
async function runBooking({ profiles, preferredDate, autoRetry, io, onCaptcha, onResult, proxyUrl, serviceType }) {
  let browser;
  let currentProxy = proxyUrl || '';

  try {
    browser = await launchBrowser(currentProxy, io);
    return browser;
  } catch (err) {
    io.emit('status', { type: 'error', message: 'Errore avvio browser: ' + err.message });
    throw err;
  }
}

async function runBookingMainLoop(browser, { profiles, preferredDate, autoRetry, io, onCaptcha, onResult, serviceType }) {
  let siteBlockedCount = 0;
  let currentProxy = '';

  try {
    for (let i = 0; i < profiles.length; i++) {
      if (!browser.isConnected()) {
        console.log('[BOT] Browser disconnesso, interrompo il loop principale.');
        break;
      }
      const profile = profiles[i];
      io.emit('status', {
        type: 'log',
        message: `=== Prenotazione ${i + 1}/${profiles.length}: ${profile.name} ===`
      });

      const result = await bookSingleProfile(browser, profile, preferredDate, autoRetry, io, onCaptcha, async () => {
        // Called when site is blocked - find proxy and relaunch
        if (!browser.isConnected()) return null;
        siteBlockedCount++;
        if (siteBlockedCount <= 3) {
          io.emit('status', { type: 'warning', message: 'Sito bloccato! Uso proxy backup...' });
          const autoProxy = await getReadyProxy(io);
          if (autoProxy) {
            currentProxy = autoProxy;
            io.emit('status', { type: 'log', message: `Rilancio Chrome con proxy: ${autoProxy}` });
            try { await browser.close().catch(() => { }); } catch { }
            browser = await launchBrowser(autoProxy, io);
            return browser;
          }
        }
        return null;
      }, serviceType || 'passport application');

      if (result) {
        onResult(profile.id, result);
      }

      if (i < profiles.length - 1 && browser.isConnected()) {
        await sleep(500);
      }
    }
  } catch (err) {
    io.emit('status', { type: 'error', message: 'Errore durante il ciclo: ' + err.message });
  } finally {
    io.emit('status', { type: 'log', message: 'Procedura terminata o interrotta.' });
  }
}

/**
 * Book appointment for a single profile
 */
async function bookSingleProfile(browser, profile, preferredDate, autoRetry, io, onCaptcha, onSiteBlocked, serviceType) {
  let page = await browser.newPage();
  const timestamp = Date.now();
  let attempts = 0;
  const maxAttempts = autoRetry ? 10000 : 1; // Praticamente infinito se autoRetry è attivo
  let consecutiveTimeouts = 0;

  // Intercept and auto-dismiss alert dialogs
  page.on('dialog', async dialog => {
    io.emit('status', { type: 'warning', message: `Alert: ${dialog.message()}` });
    await dialog.accept();
  });

  try {
    while (attempts < maxAttempts) {
      if (!browser.isConnected()) {
        return { success: false, error: 'Browser fermato' };
      }
      attempts++;
      io.emit('status', {
        type: 'log',
        message: `${profile.name} - Tentativo #${attempts}`
      });

      try {
        // Step 1: Go to the page and select service
        let pageLoaded = false;
        try {
          // Durante il picco delle 19:30 il sito è lentissimo - aumentiamo a 60 secondi
          io.emit('status', { type: 'log', message: 'Caricamento sito (può richiedere fino a 60s)...' });

          const response = await page.goto(SITE_URL, { waitUntil: 'networkidle2', timeout: 60000 });

          // Verifica se la pagina è bianca o vuota
          const content = await page.content();
          const bodyCount = await page.evaluate(() => document.body.innerText.trim().length);

          if (bodyCount < 50 || content.includes('Gateway Timeout') || content.includes('Service Unavailable')) {
            throw new Error('Pagina bianca o errore server (502/503/504)');
          }

          pageLoaded = true;
          consecutiveTimeouts = 0;
        } catch (navErr) {
          consecutiveTimeouts++;
          io.emit('status', { type: 'warning', message: `Sito non risponde o pagina bianca (${consecutiveTimeouts}x)...` });

          // Se il sito fallisce, cambiamo proxy immediatamente per non perdere tempo
          if (onSiteBlocked) {
            io.emit('status', { type: 'warning', message: 'Cambio IP per saltare la coda...' });
            const newBrowser = await onSiteBlocked();
            if (newBrowser) {
              browser = newBrowser;
              page = await browser.newPage();
              page.on('dialog', async dialog => { await dialog.accept(); });
              consecutiveTimeouts = 0;
              continue;
            }
          }

          await sleep(500);
          continue;
        }

        if (!pageLoaded) continue;
        io.emit('status', { type: 'log', message: `Pagina caricata, seleziono ${serviceType}...` });

        await selectService(page, io, serviceType);

        // Step 2: MANUALE - Attendiamo che l'utente selezioni la data
        io.emit('status', { type: 'warning', message: '⚠️ ATTENZIONE: Seleziona la DATA manualmente nel calendario del browser! Hai 60 minuti.' });

        try {
          await page.waitForFunction(() => {
            const dateInput = document.querySelector('[name="aptdate"], #aptdate');
            return dateInput && dateInput.value && dateInput.value.trim() !== '';
          }, { timeout: 3600000 }); // 60 minuti
          io.emit('status', { type: 'success', message: '✅ Data selezionata! Attendo 1.5s per caricamento orari...' });
        } catch (e) {
          io.emit('status', { type: 'error', message: 'Tempo scaduto per la selezione manuale della data.' });
          if (attempts < maxAttempts) {
            await sleep(500);
            continue;
          }
          break;
        }

        // Aspetta un po' per il caricamento (AJAX) degli orari dopo il click sulla data
        await sleep(1500);

        // Step 3: Select time slot (09:00 or later)
        io.emit('status', { type: 'log', message: 'Seleziono orario...' });
        await selectTimeSlot9Plus(page, io);

        // Step 4: Fill form ultra-fast
        io.emit('status', { type: 'log', message: 'Compilo dati alla massima velocita...' });
        await fillForm(page, profile, io);

        // Step 5: Handle captcha
        await handleVerification(page, io, onCaptcha);

        // Step 6: Submit - ORA MANUALE
        io.emit('status', { type: 'warning', message: '⚠️ ATTENZIONE: Compilazione terminata! Controlla i dati e clicca INVIA MANUALMENTE.' });

        try {
          // Aspettiamo che l'utente clicchi su submit o che la pagina cambi
          await page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 3600000 }); // Aspetta 1 ora per l'invio manuale
        } catch (e) {
          io.emit('status', { type: 'error', message: 'Tempo scaduto per l\'invio manuale.' });
          if (attempts < maxAttempts) {
            await sleep(500);
            continue;
          }
          break;
        }

        // Step 7: Check result
        io.emit('status', { type: 'log', message: 'Attendo l\'esito della prenotazione...' });
        await sleep(5000);

        const screenshotPath = path.join(SCREENSHOTS_DIR, `result_${profile.passport}_${timestamp}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true });

        const pageContent = await page.content();
        const success = checkSuccess(pageContent);

        if (success) {
          // Extra step: extract appointment date and time
          const appointmentDetails = await page.evaluate(() => {
            let date = '';
            let time = '';
            const allElements = document.querySelectorAll('td, div, span, p');
            for (let i = 0; i < allElements.length; i++) {
              const text = allElements[i].textContent.trim();
              if (text.includes('Appointment Date')) {
                // Try to find the date in the next element or within the same element
                const match = text.match(/\d{2}-\d{2}-\d{4}/);
                if (match) date = match[0];
                else if (allElements[i + 1]) {
                  const nextMatch = allElements[i + 1].textContent.trim().match(/\d{2}-\d{2}-\d{4}/);
                  if (nextMatch) date = nextMatch[0];
                }
              }
              if (text.includes('Time-Slot of Appointment') || text.includes('Time-Slot')) {
                const match = text.match(/\d{2}:\d{2}\s*-\s*\d{2}:\d{2}/);
                if (match) time = match[0];
                else if (allElements[i + 1]) {
                  const nextMatch = allElements[i + 1].textContent.trim().match(/\d{2}:\d{2}\s*-\s*\d{2}:\d{2}/);
                  if (nextMatch) time = nextMatch[0];
                }
              }
            }
            return { date, time };
          });

          io.emit('status', {
            type: 'success',
            message: `PRENOTATO! Appuntamento confermato per ${profile.name} il ${appointmentDetails.date} alle ${appointmentDetails.time}!`
          });
          return {
            success: true,
            screenshot: screenshotPath,
            attempts,
            appointmentDate: appointmentDetails.date,
            appointmentTime: appointmentDetails.time
          };
        }

        const errorMsg = await extractError(page);
        io.emit('status', {
          type: 'warning',
          message: `Tentativo ${attempts} fallito: ${errorMsg}`
        });

        if (attempts < maxAttempts) await sleep(500);

      } catch (err) {
        io.emit('status', {
          type: 'warning',
          message: `Errore tentativo ${attempts}: ${err.message}`
        });
        if (attempts < maxAttempts) await sleep(500);
      }
    }

    const screenshotPath = path.join(SCREENSHOTS_DIR, `failed_${profile.passport}_${timestamp}.png`);
    try { await page.screenshot({ path: screenshotPath, fullPage: true }); } catch { }
    return { success: false, screenshot: screenshotPath, attempts, error: 'Tutti i tentativi falliti' };

  } finally {
    // Keep page open
  }
}

/**
 * Select the chosen service and submit the first form
 */
async function selectService(page, io, serviceType) {
  const targetService = (serviceType || 'passport application').toLowerCase();

  io.emit('status', { type: 'log', message: `Selezione servizio: ${targetService}` });

  // 1. Select Service
  const navPromiseSvc = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => { });
  const svcChanged = await page.evaluate((svc) => {
    const selects = document.querySelectorAll('select');
    for (const s of selects) {
      if ((s.name || s.id || '').toLowerCase().includes('service')) {
        for (const opt of s.options) {
          if (opt.text.toLowerCase().includes(svc)) {
            s.value = opt.value;
            s.dispatchEvent(new Event('change', { bubbles: true }));
            s.dispatchEvent(new Event('input', { bubbles: true }));

            if (s.form) {
              s.form.submit();
            }
            return true;
          }
        }
      }
    }
    return false;
  }, targetService);

  if (svcChanged) {
    await navPromiseSvc;
  } else {
    // Aspetta che il sito carichi le sedi (AJAX fallback)
    await sleep(1500);
  }

  // 2. Select Location
  io.emit('status', { type: 'log', message: 'Selezione sede (Milan)...' });

  const navPromiseLoc = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => { });
  const locChanged = await page.evaluate(() => {
    const selects = document.querySelectorAll('select');
    for (const s of selects) {
      const name = (s.name || s.id || '').toLowerCase();
      if (name.includes('location') || name.includes('office') || name.includes('consulate')) {
        let milanVal = null;

        // Priority 1: Match "milan"
        for (const opt of s.options) {
          const text = opt.text.toLowerCase();
          if (text.includes('milan')) {
            milanVal = opt.value;
            break;
          }
        }

        // Priority 2: CGI Milan/Milano
        if (!milanVal) {
          for (const opt of s.options) {
            const text = opt.text.toUpperCase();
            if (text.includes('MILAN') || text.includes('MILANO')) {
              milanVal = opt.value;
              break;
            }
          }
        }

        // Fallback: any valid
        if (!milanVal) {
          for (const opt of s.options) {
            if (opt.value && opt.value !== '0' && opt.value !== '' && !opt.text.includes('--')) {
              milanVal = opt.value;
              break;
            }
          }
        }

        if (milanVal) {
          s.value = milanVal;
          s.dispatchEvent(new Event('change', { bubbles: true }));
          s.dispatchEvent(new Event('input', { bubbles: true }));
          s.dispatchEvent(new Event('blur', { bubbles: true }));

          // Force form submission just in case the event didn't trigger `onchange="this.form.submit()"`
          if (s.form) {
            s.form.submit();
          }
          return true;
        }
      }
    }
    return false;
  });

  if (locChanged) {
    await navPromiseLoc;
  } else {
    await sleep(1000);
  }

  // 3. Last check for selection (in case of double confirmation or multiple selects)
  io.emit('status', { type: 'log', message: 'Attesa caricamento calendario...' });
  const navPromiseLoc2 = page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 15000 }).catch(() => { });
  const locChanged2 = await page.evaluate(() => {
    // Last check for selection
    const locSel = Array.from(document.querySelectorAll('select')).find(s => (s.name || s.id || '').toLowerCase().includes('location'));
    if (locSel && (locSel.value === '0' || locSel.value === '')) {
      for (let i = 1; i < locSel.options.length; i++) {
        if (locSel.options[i].value && locSel.options[i].value !== '0') {
          locSel.value = locSel.options[i].value;
          locSel.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
      }
    }
    return false;
  });

  if (locChanged2) {
    await navPromiseLoc2;
  } else {
    await sleep(1000);
  }
}

/**
 * RAPID REFRESH to find green (available) dates in the calendar
 */
async function rapidRefreshAndFindGreenDate(page, io, preferredDate, serviceType) {
  const MAX_REFRESH = 40;
  const REFRESH_INTERVAL = 200;

  const prefDay = preferredDate ? preferredDate.split('-').pop() : null;

  for (let r = 0; r < MAX_REFRESH; r++) {
    let found = null;
    try {
      found = await page.evaluate((targetDay) => {
        const candidates = [];
        const allElements = document.querySelectorAll(
          'td, td a, td span, .day, .available, .active, ' +
          '[class*="avail"], [class*="green"], [class*="open"], ' +
          '.datepicker td, .calendar td, .ui-datepicker td, ' +
          'table td a, table td span'
        );

        for (const el of allElements) {
          const style = window.getComputedStyle(el);
          const bg = style.backgroundColor;
          const cls = (el.className || '').toLowerCase();
          const parentCls = (el.parentElement?.className || '').toLowerCase();

          const isGreen = (
            bg.includes('0, 128, 0') || bg.includes('0, 255, 0') || bg.includes('34, 139, 34') ||
            bg.includes('0, 100, 0') || bg.includes('50, 205, 50') || bg.includes('60, 179, 113') ||
            bg.includes('46, 139, 87') || bg.includes('0, 153') || bg.includes('0, 128') ||
            bg.includes('40, 167, 69') || bg.includes('25, 135, 84') || bg.includes('76, 175, 80') ||
            bg.includes('102, 187, 106') || bg.includes('56, 142, 60') || bg.includes('0, 200') ||
            bg.includes('0, 150') || cls.includes('green') || cls.includes('avail') ||
            cls.includes('open') || cls.includes('active') || cls.includes('bookable') ||
            cls.includes('free') || parentCls.includes('green') || parentCls.includes('avail') ||
            parentCls.includes('open') || parentCls.includes('bookable') || parentCls.includes('free') ||
            style.color.includes('0, 128, 0') || style.color.includes('green') ||
            (el.tagName.toLowerCase() === 'a' && el.parentElement.tagName.toLowerCase() === 'td')
          );

          const isRed = (
            bg.includes('255, 0, 0') || bg.includes('220, 53, 69') || bg.includes('244, 67, 54') ||
            bg.includes('211, 47, 47') || bg.includes('198, 40, 40') || cls.includes('red') ||
            cls.includes('disabled') || cls.includes('unavail') || cls.includes('closed') ||
            cls.includes('full') || cls.includes('booked') || parentCls.includes('red') ||
            parentCls.includes('disabled') || parentCls.includes('unavail') || parentCls.includes('closed')
          );

          if (isGreen && !isRed) {
            const text = el.textContent.trim();
            if (text && /^\d{1,2}$/.test(text)) {
              candidates.push({ el, date: text, method: 'green-click' });
            }
          }
        }

        // Inline Style Strategy
        const tds = document.querySelectorAll('td[style], td a[style], td span[style]');
        for (const el of tds) {
          const inlineStyle = (el.getAttribute('style') || '').toLowerCase();
          if ((inlineStyle.includes('green') || inlineStyle.includes('#0') || inlineStyle.includes('#2e')) &&
            !inlineStyle.includes('red')) {
            const text = el.textContent.trim();
            if (text && /^\d{1,2}$/.test(text)) {
              candidates.push({ el, date: text, method: 'inline-style' });
            }
          }
        }

        // Final Choice
        if (targetDay && candidates.length > 0) {
          const targetNum = parseInt(targetDay);
          const pref = candidates.find(c => parseInt(c.date) === targetNum);
          if (pref) {
            pref.el.click();
            pref.el.dispatchEvent(new Event('click', { bubbles: true }));
            pref.el.dispatchEvent(new Event('mousedown', { bubbles: true }));
            return { date: pref.date, method: pref.method + '(preferred)' };
          }
        }

        if (candidates.length > 0) {
          candidates[0].el.click();
          candidates[0].el.dispatchEvent(new Event('click', { bubbles: true }));
          return { date: candidates[0].date, method: candidates[0].method };
        }

        return null;
      }, prefDay);

      // Auto-navigate to correct month/year if we just started
      if (r === 0 && preferredDate) {
        const parts = preferredDate.split('-');
        if (parts.length === 3) {
          const targetMonth = parseInt(parts[1]).toString();
          const targetYear = parts[0];
          await page.evaluate((m, y) => {
            const mSel = document.querySelector('select[name="month"], #month');
            const ySel = document.querySelector('select[name="year"], #year');
            if (mSel && ySel) {
              mSel.value = m;
              ySel.value = y;
              mSel.dispatchEvent(new Event('change', { bubbles: true }));
              ySel.dispatchEvent(new Event('change', { bubbles: true }));
            }
          }, targetMonth, targetYear);
        }
      }
    } catch (evalErr) {
      // "Execution context was destroyed" happens during page reload - just retry
      await sleep(REFRESH_INTERVAL);
      continue;
    }

    if (found) {
      io.emit('status', {
        type: 'success',
        message: `Data VERDE trovata: giorno ${found.date} (metodo: ${found.method}) dopo ${r + 1} tentativi`
      });
      await sleep(300); // Brief wait for page to update after clicking date
      return true;
    }

    // No green date found - refresh the page section or reload
    if (r < MAX_REFRESH - 1) {
      if (r % 5 === 0 && r > 0) {
        io.emit('status', { type: 'log', message: `Refresh ${r + 1}/${MAX_REFRESH} - nessuna data verde, ricarico...` });
      }

      // Try refreshing the calendar via JS
      try {
        await page.evaluate(() => {
          const dateField = document.querySelector('[name="aptdate"], #aptdate');
          if (dateField) {
            dateField.dispatchEvent(new Event('click', { bubbles: true }));
            dateField.dispatchEvent(new Event('focus', { bubbles: true }));
          }
        });
      } catch { }

      // Full page reload every 5 attempts
      if (r % 5 === 4) {
        try {
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 8000 });
          await selectService(page, io, serviceType);
        } catch { }
      }

      await sleep(REFRESH_INTERVAL);
    }
  }

  io.emit('status', { type: 'error', message: `Nessuna data verde trovata dopo ${MAX_REFRESH} tentativi di refresh` });
  return false;
}

/**
 * Select time slot 09:00 or later
 */
async function selectTimeSlot9Plus(page, io) {
  await sleep(400); // Wait for time slots to load after date click

  const selectedTime = await page.evaluate(() => {
    const timeInput = document.querySelector('[name="apttime"], #apttime, select[name="apttime"]');

    if (timeInput && timeInput.tagName === 'SELECT') {
      // It's a dropdown - find 09:00 or later
      let bestOption = null;

      for (const opt of timeInput.options) {
        if (!opt.value || opt.value === '0' || opt.value === '') continue;

        const text = opt.text || opt.value;
        // Extract hour from time text (e.g., "09:00", "11:00 AM", "11:30")
        const hourMatch = text.match(/(\d{1,2})/);
        if (hourMatch) {
          const hour = parseInt(hourMatch[1]);
          // Select 09:00 or later (but not crazy late)
          if (hour >= 9 && hour <= 17) {
            if (!bestOption) bestOption = opt;
          }
        }
      }

      // If no 09:00+ found, take any available slot
      if (!bestOption) {
        for (const opt of timeInput.options) {
          if (opt.value && opt.value !== '0' && opt.value !== '') {
            bestOption = opt;
            break;
          }
        }
      }

      if (bestOption) {
        timeInput.value = bestOption.value;
        timeInput.dispatchEvent(new Event('change', { bubbles: true }));
        return bestOption.text || bestOption.value;
      }
    }

    // If it's a text input, set a default
    const textInput = document.querySelector('[name="apttime"], #apttime');
    if (textInput && textInput.tagName !== 'SELECT' && !textInput.value) {
      textInput.value = '10:00';
      textInput.dispatchEvent(new Event('change', { bubbles: true }));
      return '10:00';
    }

    // Look for clickable time slots (buttons/links/divs/tds)
    let candidates = [];
    const all = document.querySelectorAll('div, td, a, button, span');
    for (const el of all) {
      const text = el.textContent.trim().toLowerCase();
      // Look for "X slot(s) available" or similar
      if (text.includes('slot') && text.includes('available')) {
        const hourMatch = text.match(/(\d{1,2})/);
        if (hourMatch) {
          const h = parseInt(hourMatch[1]);
          if (h >= 9 && h <= 17) {
            candidates.push(el);
          }
        }
      }

      // Also look for class naming
      const cls = (el.className || '').toLowerCase();
      if (cls.includes('slot') || cls.includes('time')) {
        const hourMatch = text.match(/(\d{1,2})/);
        if (hourMatch && parseInt(hourMatch[1]) >= 9) {
          candidates.push(el);
        }
      }
    }

    // Click the first candidate found
    if (candidates.length > 0) {
      const target = candidates[0];
      target.click();
      target.dispatchEvent(new Event('click', { bubbles: true }));
      target.dispatchEvent(new Event('mousedown', { bubbles: true }));
      return target.textContent.trim().substring(0, 20);
    }

    return null;
  });

  if (selectedTime) {
    io.emit('status', { type: 'log', message: `Orario selezionato: ${selectedTime}` });
  } else {
    io.emit('status', { type: 'warning', message: 'Nessun orario trovato, provo a continuare...' });
  }
}

/**
 * Fill all form fields ultra-fast using JS injection
 */
async function fillForm(page, profile, io) {
  await page.evaluate((p) => {
    function setField(selectors, value) {
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && value) {
          el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
          return true;
        }
      }
      return false;
    }

    setField(['[name="name"]', '#name', 'input[name="fullname"]', 'input[name*="name"]'], p.name);

    // DOB handling (robust)
    const dobFilled = setField(['[name="dob"]', '#dob', 'input[name="dateofbirth"]', '#dateofbirth', 'input[name*="birth"]', '#birthdate', '.datepicker input'], p.dob);

    // If DOB not filled, maybe it's split fields?
    if (!dobFilled && p.dob && p.dob.includes('/')) {
      const parts = p.dob.split('/');
      if (parts.length === 3) {
        setField(['[name="day"]', '[name*="day"]', '#day'], parts[0]);
        setField(['[name="month"]', '[name*="month"]', '#month'], parts[1]);
        setField(['[name="year"]', '[name*="year"]', '#year'], parts[2]);
      }
    }

    setField(['[name="passport"]', '#passport', 'input[name="passportno"]', 'input[name*="passport"]'], p.passport);
    setField(['[name="arn_number"]', '#arn_number', 'input[name="arn"]', 'input[name*="arn"]'], p.arn);
    setField(['[name="email"]', '#email', 'input[type="email"]', 'input[name*="email"]'], p.email);
    setField(['[name="telephone"]', '#telephone', 'input[name="mobile"]', 'input[name="phone"]', 'input[name*="phone"]'], p.phone);
  }, profile);

  io.emit('status', { type: 'log', message: `Dati compilati per ${profile.name}` });
}

/**
 * Handle verification code (captcha image)
 */
async function handleVerification(page, io, onCaptcha) {
  io.emit('status', { type: 'warning', message: '⚠️ ATTENZIONE: Compila il CAPTCHA manualmente sul sito!' });
  // Abbiamo rimosso la logica OCR in modo che l'utente debba scriverlo a mano,
  // dato che si fermerà comunque al passaggio successivo per premere Invia.
}

/**
 * Submit the form
 */
async function submitForm(page) {
  await page.evaluate(() => {
    if (typeof ChkMe === 'function') {
      ChkMe();
      return;
    }
    const btn = document.querySelector(
      '#appointmentform input[type="submit"], ' +
      '#appointmentform button[type="submit"], ' +
      'input[value*="Book"], input[value*="Submit"], input[value*="book"], ' +
      'button[onclick*="ChkMe"], input[onclick*="ChkMe"]'
    );
    if (btn) { btn.click(); return; }
    const form = document.getElementById('appointmentform') || document.forms['appointmentform'];
    if (form) form.submit();
  });
}

/**
 * Check if booking succeeded - strict checks to avoid false positives
 */
function checkSuccess(html) {
  const lower = html.toLowerCase();

  // Must NOT contain these error indicators
  const hasError = lower.includes('please select an appointment') ||
    lower.includes('select a date') ||
    lower.includes('invalid') ||
    lower.includes('error') ||
    lower.includes('failed') ||
    lower.includes('try again');

  if (hasError) return false;

  // Must contain one of these success indicators
  return lower.includes('appointment confirmed') ||
    lower.includes('successfully booked') ||
    lower.includes('booking confirmed') ||
    lower.includes('appointment has been booked') ||
    lower.includes('appointment number') ||
    lower.includes('token number') ||
    lower.includes('appointment id') ||
    lower.includes('booked successfully') ||
    lower.includes('confirmation number') ||
    lower.includes('booking reference');
}

/**
 * Extract error from page
 */
async function extractError(page) {
  return page.evaluate(() => {
    const selectors = '.error, .alert-danger, .alert-error, .text-danger, [style*="color: red"], [style*="color:red"], .alert, .message';
    const els = document.querySelectorAll(selectors);
    for (const el of els) {
      const text = el.textContent.trim();
      if (text) return text.substring(0, 200);
    }
    return 'Errore sconosciuto';
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

module.exports = { runBooking, runBookingMainLoop, launchBrowser };
