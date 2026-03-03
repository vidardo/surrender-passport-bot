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
    '--disable-setuid-sandbox'
  ];

  if (proxyUrl) {
    launchArgs.push(`--proxy-server=${proxyUrl}`);
    io.emit('status', { type: 'log', message: `Avvio Chrome con PROXY: ${proxyUrl}` });
  } else {
    io.emit('status', { type: 'log', message: 'Avvio Chrome (senza proxy)...' });
  }

  return await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    args: launchArgs
  });
}

/**
 * Run booking for multiple profiles sequentially
 * If site blocks, auto-finds a free proxy and relaunches Chrome
 */
async function runBooking({ profiles, preferredDate, autoRetry, io, onCaptcha, onResult, proxyUrl, serviceType }) {
  let browser;
  let currentProxy = proxyUrl || '';
  let siteBlockedCount = 0;

  // Expose bookingConfig to inner functions
  const bookingConfig = { serviceType: serviceType || 'passport application' };

  try {
    browser = await launchBrowser(currentProxy, io);

    for (let i = 0; i < profiles.length; i++) {
      const profile = profiles[i];
      io.emit('status', {
        type: 'log',
        message: `=== Prenotazione ${i + 1}/${profiles.length}: ${profile.name} ===`
      });

      const result = await bookSingleProfile(browser, profile, preferredDate, autoRetry, io, onCaptcha, async () => {
        // Called when site is blocked - find proxy and relaunch
        siteBlockedCount++;
        if (siteBlockedCount <= 3) {
          io.emit('status', { type: 'warning', message: 'Sito bloccato! Uso proxy backup...' });
          const autoProxy = await getReadyProxy(io);
          if (autoProxy) {
            currentProxy = autoProxy;
            io.emit('status', { type: 'log', message: `Rilancio Chrome con proxy: ${autoProxy}` });
            try { await browser.close(); } catch { }
            browser = await launchBrowser(autoProxy, io);
            return browser;
          }
        }
        return null;
      }, bookingConfig.serviceType || 'passport application');

      onResult(profile.id, result);

      if (i < profiles.length - 1) {
        await sleep(500);
      }
    }
  } catch (err) {
    io.emit('status', { type: 'error', message: 'Errore browser: ' + err.message });
    throw err;
  } finally {
    if (browser) {
      io.emit('status', { type: 'log', message: 'Prenotazioni completate. Il browser resta aperto.' });
    }
  }
}

/**
 * Book appointment for a single profile
 */
async function bookSingleProfile(browser, profile, preferredDate, autoRetry, io, onCaptcha, onSiteBlocked, serviceType) {
  let page = await browser.newPage();
  const timestamp = Date.now();
  let attempts = 0;
  const maxAttempts = autoRetry ? 10 : 1;
  let consecutiveTimeouts = 0;

  // Intercept and auto-dismiss alert dialogs
  page.on('dialog', async dialog => {
    io.emit('status', { type: 'warning', message: `Alert: ${dialog.message()}` });
    await dialog.accept();
  });

  try {
    while (attempts < maxAttempts) {
      attempts++;
      io.emit('status', {
        type: 'log',
        message: `${profile.name} - Tentativo ${attempts}/${maxAttempts}`
      });

      try {
        // Step 1: Go to the page and select service
        let pageLoaded = false;
        try {
          await page.goto(SITE_URL, { waitUntil: 'domcontentloaded', timeout: 8000 });
          pageLoaded = true;
          consecutiveTimeouts = 0;
        } catch (navErr) {
          consecutiveTimeouts++;
          io.emit('status', { type: 'warning', message: `Sito bloccato/lento (${consecutiveTimeouts}x): ${navErr.message}` });

          // After 2 consecutive timeouts, try auto-proxy IMMEDIATELY
          if (consecutiveTimeouts >= 2 && onSiteBlocked) {
            io.emit('status', { type: 'warning', message: 'Sito bloccato ripetutamente! Attivo proxy automatico...' });
            const newBrowser = await onSiteBlocked();
            if (newBrowser) {
              browser = newBrowser;
              page = await browser.newPage();
              page.on('dialog', async dialog => {
                io.emit('status', { type: 'warning', message: `Alert: ${dialog.message()}` });
                await dialog.accept();
              });
              consecutiveTimeouts = 0;
              continue; // Retry with new proxy browser
            }
          }

          // Normal retry without proxy
          await sleep(500);
          try {
            await page.goto(SITE_URL, { waitUntil: 'domcontentloaded', timeout: 10000 });
            pageLoaded = true;
          } catch {
            io.emit('status', { type: 'error', message: 'Sito non raggiungibile. Riprovo...' });
            if (attempts < maxAttempts) { await sleep(500); continue; }
            break;
          }
        }

        if (!pageLoaded) continue;
        io.emit('status', { type: 'log', message: `Pagina caricata, seleziono ${serviceType}...` });

        await selectService(page, io, serviceType);

        // Step 2: RAPID REFRESH LOOP - find green dates
        io.emit('status', { type: 'log', message: 'Cerco date VERDI disponibili (refresh rapido)...' });
        const dateFound = await rapidRefreshAndFindGreenDate(page, io, maxAttempts > 1);

        if (!dateFound) {
          io.emit('status', { type: 'warning', message: 'Nessuna data verde trovata, riprovo...' });
          if (attempts < maxAttempts) {
            await sleep(500);
            continue;
          }
          break;
        }

        // Step 3: Select time slot (11:00 or later)
        io.emit('status', { type: 'log', message: 'Seleziono orario dalle 11:00 in poi...' });
        await selectTimeSlot11Plus(page, io);

        // Step 4: Fill form ultra-fast
        io.emit('status', { type: 'log', message: 'Compilo dati alla massima velocita...' });
        await fillForm(page, profile, io);

        // Step 5: Handle captcha
        await handleVerification(page, io, onCaptcha);

        // Step 6: Submit
        io.emit('status', { type: 'log', message: 'INVIO FORM!' });
        await submitForm(page);

        // Step 7: Check result
        await sleep(3000);
        const screenshotPath = path.join(SCREENSHOTS_DIR, `result_${profile.passport}_${timestamp}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true });

        const pageContent = await page.content();
        const success = checkSuccess(pageContent);

        if (success) {
          io.emit('status', {
            type: 'success',
            message: `PRENOTATO! Appuntamento confermato per ${profile.name}!`
          });
          return { success: true, screenshot: screenshotPath, attempts };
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
  await page.evaluate((svcType) => {
    const p = { serviceType: svcType || 'passport application' };
    const selectService = document.querySelectorAll('select');
    for (const sel of selectService) {
      const name = (sel.name || sel.id || '').toLowerCase();
      if (name.includes('service') || name === 'serviceid') {
        for (const opt of sel.options) {
          if (opt.text.toLowerCase().includes(p.serviceType)) {
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            break;
          }
        }
      }
      if (name.includes('location') || name === 'locationid') {
        for (const opt of sel.options) {
          if (opt.value && opt.value !== '0' && opt.value !== '') {
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
            break;
          }
        }
      }
    }
  }, serviceType);

  io.emit('status', { type: 'log', message: `${serviceType} selezionato, invio form...` });

  // Submit the first form
  await page.evaluate(() => {
    const btn = document.querySelector('#submitFrm1 input[type="submit"], #submitFrm1 button, input[name="submit1"], input[value*="Schedule"], input[value*="schedule"], button[type="submit"]');
    if (btn) { btn.click(); return; }
    const form = document.getElementById('submitFrm1') || document.forms[0];
    if (form) form.submit();
  });

  await sleep(800); // Reduced from 1500 - speed is critical
}

/**
 * RAPID REFRESH to find green (available) dates in the calendar
 * The calendar shows green = available, red = unavailable
 * Refreshes rapidly until a green date appears, then clicks it
 */
async function rapidRefreshAndFindGreenDate(page, io, canRetry) {
  const MAX_REFRESH = 40; // Max refresh attempts
  const REFRESH_INTERVAL = 200; // 200ms between refreshes = ultra fast

  for (let r = 0; r < MAX_REFRESH; r++) {
    // Try to find and click a green date
    let found = null;
    try {
      found = await page.evaluate(() => {
        // Strategy 1: Look for calendar cells/links with green background
        const allElements = document.querySelectorAll(
          'td, td a, td span, .day, .available, .active, ' +
          '[class*="avail"], [class*="green"], [class*="open"], ' +
          '.datepicker td, .calendar td, .ui-datepicker td, ' +
          'table td a, table td span'
        );

        for (const el of allElements) {
          const style = window.getComputedStyle(el);
          const bg = style.backgroundColor;
          const color = style.color;
          const cls = (el.className || '').toLowerCase();
          const parentCls = (el.parentElement?.className || '').toLowerCase();

          // Check if it's GREEN (available)
          const isGreen = (
            // Background is green-ish
            bg.includes('0, 128, 0') ||    // green
            bg.includes('0, 255, 0') ||    // lime
            bg.includes('34, 139, 34') ||  // forest green
            bg.includes('0, 100, 0') ||    // dark green
            bg.includes('50, 205, 50') ||  // lime green
            bg.includes('60, 179, 113') || // medium sea green
            bg.includes('46, 139, 87') ||  // sea green
            bg.includes('0, 153') ||       // various greens
            bg.includes('0, 128') ||       // various greens
            bg.includes('40, 167, 69') ||  // bootstrap green
            bg.includes('25, 135, 84') ||  // bootstrap green
            bg.includes('76, 175, 80') ||  // material green
            bg.includes('102, 187, 106') ||// material green light
            bg.includes('56, 142, 60') ||  // material green dark
            bg.includes('0, 200') ||       // bright greens
            bg.includes('0, 150') ||       // medium greens
            // CSS class indicates available/green
            cls.includes('green') ||
            cls.includes('avail') ||
            cls.includes('open') ||
            cls.includes('active') ||
            cls.includes('bookable') ||
            cls.includes('free') ||
            parentCls.includes('green') ||
            parentCls.includes('avail') ||
            parentCls.includes('open') ||
            parentCls.includes('bookable') ||
            parentCls.includes('free')
          );

          // Make sure it's NOT red/disabled
          const isRed = (
            bg.includes('255, 0, 0') ||
            bg.includes('220, 53, 69') ||
            bg.includes('244, 67, 54') ||
            bg.includes('211, 47, 47') ||
            bg.includes('198, 40, 40') ||
            cls.includes('red') ||
            cls.includes('disabled') ||
            cls.includes('unavail') ||
            cls.includes('closed') ||
            cls.includes('full') ||
            cls.includes('booked') ||
            parentCls.includes('red') ||
            parentCls.includes('disabled') ||
            parentCls.includes('unavail') ||
            parentCls.includes('closed')
          );

          if (isGreen && !isRed) {
            // Check it looks like a date (has a number)
            const text = el.textContent.trim();
            if (text && /^\d{1,2}$/.test(text)) {
              el.click();
              return { date: text, method: 'green-click' };
            }
          }
        }

        // Strategy 2: Check for inline style with green background
        const tds = document.querySelectorAll('td[style], td a[style], td span[style]');
        for (const el of tds) {
          const inlineStyle = (el.getAttribute('style') || '').toLowerCase();
          if ((inlineStyle.includes('green') || inlineStyle.includes('#0') || inlineStyle.includes('#2e')) &&
            !inlineStyle.includes('red')) {
            const text = el.textContent.trim();
            if (text && /^\d{1,2}$/.test(text)) {
              el.click();
              return { date: text, method: 'inline-style-click' };
            }
          }
        }

        // Strategy 3: Look for <a> links inside calendar that are clickable (green ones usually are links)
        const calendarLinks = document.querySelectorAll('table td a, .calendar a, .datepicker a, .ui-datepicker a');
        for (const link of calendarLinks) {
          const style = window.getComputedStyle(link);
          const parentStyle = window.getComputedStyle(link.parentElement);
          const bg = style.backgroundColor;
          const parentBg = parentStyle.backgroundColor;

          // If link has green bg or parent has green bg
          const hasGreenBg = [bg, parentBg].some(b =>
            b && !b.includes('255, 0') && !b.includes('rgba(0, 0, 0, 0)') &&
            (b.includes('0, 1') || b.includes('0, 2') || b.includes('green') ||
              b.includes('40,') || b.includes('76,') || b.includes('56,'))
          );

          if (hasGreenBg) {
            const text = link.textContent.trim();
            if (text && /^\d{1,2}$/.test(text)) {
              link.click();
              return { date: text, method: 'calendar-link-click' };
            }
          }
        }

        // Strategy 4: Simply look for any clickable date that is NOT red/disabled
        const allDateLinks = document.querySelectorAll('table td a');
        for (const link of allDateLinks) {
          const td = link.closest('td');
          if (!td) continue;
          const tdStyle = window.getComputedStyle(td);
          const tdBg = tdStyle.backgroundColor;
          const tdCls = (td.className || '').toLowerCase();

          // Skip red/disabled
          const isDisabled = (
            tdBg.includes('255, 0') || tdBg.includes('220, 53') ||
            tdCls.includes('red') || tdCls.includes('disabled') ||
            tdCls.includes('unavail')
          );

          if (!isDisabled) {
            const text = link.textContent.trim();
            if (text && /^\d{1,2}$/.test(text)) {
              link.click();
              return { date: text, method: 'non-red-link' };
            }
          }
        }

        return null;
      });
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
          await selectService(page, io);
        } catch { }
      }

      await sleep(REFRESH_INTERVAL);
    }
  }

  io.emit('status', { type: 'error', message: `Nessuna data verde trovata dopo ${MAX_REFRESH} tentativi di refresh` });
  return false;
}

/**
 * Select time slot 11:00 or later
 */
async function selectTimeSlot11Plus(page, io) {
  await sleep(400); // Wait for time slots to load after date click

  const selectedTime = await page.evaluate(() => {
    const timeInput = document.querySelector('[name="apttime"], #apttime, select[name="apttime"]');

    if (timeInput && timeInput.tagName === 'SELECT') {
      // It's a dropdown - find 11:00 or later
      let bestOption = null;

      for (const opt of timeInput.options) {
        if (!opt.value || opt.value === '0' || opt.value === '') continue;

        const text = opt.text || opt.value;
        // Extract hour from time text (e.g., "11:00", "11:00 AM", "11:30")
        const hourMatch = text.match(/(\d{1,2})/);
        if (hourMatch) {
          const hour = parseInt(hourMatch[1]);
          // Select 11:00 or later (but not crazy late)
          if (hour >= 11 && hour <= 17) {
            if (!bestOption) bestOption = opt;
          }
        }
      }

      // If no 11:00+ found, take any available slot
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

    // If it's a text input, set 11:00
    const textInput = document.querySelector('[name="apttime"], #apttime');
    if (textInput) {
      textInput.value = '11:00';
      textInput.dispatchEvent(new Event('change', { bubbles: true }));
      textInput.dispatchEvent(new Event('input', { bubbles: true }));
      return '11:00';
    }

    // Look for clickable time slots (buttons/links)
    const timeSlots = document.querySelectorAll(
      '.time-slot, .slot, [class*="time"], button[data-time], a[data-time]'
    );
    for (const slot of timeSlots) {
      const text = slot.textContent.trim();
      const hourMatch = text.match(/(\d{1,2})/);
      if (hourMatch && parseInt(hourMatch[1]) >= 11) {
        slot.click();
        return text;
      }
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

    setField(['[name="name"]', '#name', 'input[name="fullname"]'], p.name);
    setField(['[name="dob"]', '#dob', 'input[name="dateofbirth"]'], p.dob);
    setField(['[name="passport"]', '#passport', 'input[name="passportno"]'], p.passport);
    setField(['[name="arn_number"]', '#arn_number', 'input[name="arn"]'], p.arn);
    setField(['[name="email"]', '#email', 'input[type="email"]'], p.email);
    setField(['[name="telephone"]', '#telephone', 'input[name="mobile"]', 'input[name="phone"]'], p.phone);
  }, profile);

  io.emit('status', { type: 'log', message: `Dati compilati per ${profile.name}` });
}

/**
 * Handle verification code (captcha image)
 */
async function handleVerification(page, io, onCaptcha) {
  try {
    // Look for captcha image with broad selectors
    const captchaElement = await page.$(
      'img[src*="captcha"], img[src*="verif"], img[src*="code"], ' +
      '.captcha img, #captcha_img, img[id*="captcha"], img[id*="verif"], ' +
      '#captchaimage, .verificationimage, img[alt*="captcha"], img[alt*="verif"]'
    );

    if (captchaElement) {
      io.emit('status', { type: 'warning', message: 'CAPTCHA trovato! Cattura immagine...' });

      const captchaBuffer = await captchaElement.screenshot();
      const captchaBase64 = captchaBuffer.toString('base64');

      // Try OCR first
      let ocrResult = null;
      try {
        const Tesseract = require('tesseract.js');
        const { data } = await Tesseract.recognize(captchaBuffer, 'eng', {
          tessedit_char_whitelist: '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
        });
        ocrResult = data.text.trim().replace(/\s/g, '');
        if (ocrResult.length >= 3 && ocrResult.length <= 8) {
          io.emit('status', { type: 'log', message: `OCR captcha: "${ocrResult}"` });
        } else {
          ocrResult = null;
        }
      } catch {
        ocrResult = null;
      }

      let captchaCode;
      if (ocrResult) {
        io.emit('captcha', { image: captchaBase64, suggestion: ocrResult });
        captchaCode = await Promise.race([
          onCaptcha(captchaBase64),
          new Promise(resolve => setTimeout(() => resolve(ocrResult), 8000))
        ]);
      } else {
        io.emit('status', { type: 'warning', message: 'OCR fallito - INSERISCI IL CAPTCHA sulla dashboard!' });
        captchaCode = await onCaptcha(captchaBase64);
      }

      await page.evaluate((code) => {
        const inputs = document.querySelectorAll(
          '[name="verif_box"], #verif_box, input[name*="verif"], ' +
          'input[name*="captcha"], input[id*="verif"], input[id*="captcha"]'
        );
        for (const el of inputs) {
          el.value = code;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, captchaCode);

      io.emit('status', { type: 'log', message: 'Codice verifica inserito!' });
    } else {
      // No image - check for verif_box field anyway
      const hasVerifField = await page.$('[name="verif_box"], #verif_box');
      if (hasVerifField) {
        const fullScreenshot = await page.screenshot({ encoding: 'base64' });
        io.emit('status', { type: 'warning', message: 'Campo verifica trovato - INSERISCI sulla dashboard!' });
        const code = await onCaptcha(fullScreenshot);
        await page.evaluate((c) => {
          const el = document.querySelector('[name="verif_box"], #verif_box');
          if (el) el.value = c;
        }, code);
      }
    }
  } catch (err) {
    io.emit('status', { type: 'warning', message: 'Errore captcha: ' + err.message });
  }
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

module.exports = { runBooking };
