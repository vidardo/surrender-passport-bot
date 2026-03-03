// Socket.IO connection
const socket = io();

// State
let profiles = [];
let captchaCountdownTimer = null;

// --- Clock ---
function updateClock() {
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const s = String(now.getSeconds()).padStart(2, '0');
  document.getElementById('clock').textContent = `${h}:${m}:${s}`;
}
setInterval(updateClock, 1000);
updateClock();

// --- Tabs ---
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById('tab-' + tab.dataset.tab).classList.add('active');
  });
});

// --- Profiles ---
async function loadProfiles() {
  const res = await fetch('/api/profiles');
  profiles = await res.json();
  renderProfiles();
  renderBookingProfiles();
}

function renderProfiles() {
  const list = document.getElementById('profileList');
  const bookedList = document.getElementById('bookedProfileList');

  const pendingProfiles = profiles.filter(p => p.status !== 'prenotato');
  const bookedProfiles = profiles.filter(p => p.status === 'prenotato');

  // Render Pending Profiles
  if (pendingProfiles.length === 0) {
    list.innerHTML = '<p class="empty-state">Nessuna persona in coda di prenotazione.</p>';
  } else {
    list.innerHTML = pendingProfiles.map(p => {
      let statusBadge = '<span class="badge badge-pending">Da Prenotare</span>';
      if (p.status === 'manca') {
        statusBadge = '<span class="badge badge-danger">Manca / Fallito</span>';
      }

      return `
      <div class="profile-item">
        <div class="profile-info">
          <div class="profile-name">
            ${escapeHtml(p.name)}
            ${statusBadge}
          </div>
          <div class="profile-details">
            Passaporto: ${escapeHtml(p.passport)} | DOB: ${escapeHtml(p.dob)} | Email: ${escapeHtml(p.email)}
          </div>
        </div>
        <div class="profile-actions">
          <button class="btn btn-small btn-danger" onclick="deleteProfile('${p.id}')">Elimina</button>
        </div>
      </div>
    `}).join('');
  }

  // Render Booked Profiles
  if (bookedList) {
    if (bookedProfiles.length === 0) {
      bookedList.innerHTML = '<p class="empty-state">Nessun appuntamento completato ancora.</p>';
    } else {
      bookedList.innerHTML = bookedProfiles.map(p => {
        const dateStr = p.appointmentDate ? `🕒 ${escapeHtml(p.appointmentDate)} a ${escapeHtml(p.appointmentTime)}` : '✅ Completato';
        return `
        <div class="profile-item" style="border-left: 4px solid #10b981; background: #0f172a;">
          <div class="profile-info">
            <div class="profile-name" style="color: #10b981;">
              ${escapeHtml(p.name)}
              <span class="badge badge-success">${dateStr}</span>
            </div>
            <div class="profile-details">
              Passaporto: ${escapeHtml(p.passport)} | Email: ${escapeHtml(p.email)}
            </div>
          </div>
          <div class="profile-actions">
            <button class="btn btn-small btn-danger" onclick="deleteProfile('${p.id}')">Rimuovi</button>
          </div>
        </div>
      `}).join('');
    }
  }
}

async function toggleStatus(id) {
  const profile = profiles.find(p => p.id === id);
  if (!profile) return;

  let newStatus = 'prenotato';
  if (profile.status === 'prenotato') newStatus = 'manca';
  else if (profile.status === 'manca') newStatus = '';

  await fetch('/api/profiles/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: newStatus })
  });
  loadProfiles();
}

function renderBookingProfiles() {
  const container = document.getElementById('bookingProfiles');
  const pendingProfiles = profiles.filter(p => p.status !== 'prenotato');

  if (pendingProfiles.length === 0) {
    container.innerHTML = '<p class="empty-state">Non ci sono persone da prenotare.</p>';
    return;
  }

  container.innerHTML = pendingProfiles.map(p => `
    <label class="booking-profile-item">
      <input type="checkbox" value="${p.id}" checked onchange="updateBookingConfig()">
      <div>
        <strong>${escapeHtml(p.name)}</strong>
        <span style="color:#94a3b8; margin-left:10px">${escapeHtml(p.passport)}</span>
      </div>
    </label>
  `).join('');
}

function selectAllProfiles(checked) {
  const checkboxes = document.querySelectorAll('#bookingProfiles input[type="checkbox"]');
  checkboxes.forEach(cb => {
    cb.checked = checked;
  });
  updateBookingConfig();
}

// Add profile form
document.getElementById('profileForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const form = e.target;
  const data = {
    name: form.name.value.trim(),
    dob: form.dob.value.trim(),
    passport: form.passport.value.trim().toUpperCase(),
    arn: form.arn.value.trim(),
    email: form.email.value.trim(),
    phone: form.phone.value.trim()
  };

  const res = await fetch('/api/profiles', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });

  if (res.ok) {
    form.reset();
    loadProfiles();
    addLog('Profilo aggiunto: ' + data.name, 'success');
  }
});

async function deleteProfile(id) {
  if (!confirm('Sei sicuro di voler eliminare questo profilo?')) return;
  await fetch('/api/profiles/' + id, { method: 'DELETE' });
  loadProfiles();
}

// --- OCR Upload ---
document.getElementById('passportFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;

  const status = document.getElementById('uploadStatus');
  status.textContent = 'Elaborazione OCR in corso...';
  status.style.color = '#eab308';

  const formData = new FormData();
  formData.append('passport', file);

  try {
    const res = await fetch('/api/ocr', {
      method: 'POST',
      body: formData
    });
    const data = await res.json();

    if (data.error) {
      status.textContent = 'Errore: ' + data.error;
      status.style.color = '#ef4444';
      return;
    }

    // Fill the form with OCR data
    const form = document.getElementById('profileForm');
    if (data.name) form.name.value = data.name;
    if (data.dob) form.dob.value = data.dob;
    if (data.passport) form.passport.value = data.passport;
    form.arn.value = ''; // Always empty
    form.email.value = data.email || 'kmrnnwr11@gmail.com'; // Always this email
    if (data.phone) form.phone.value = data.phone;

    status.textContent = 'Dati estratti! Verifica e completa il form.';
    status.style.color = '#4ade80';
  } catch (err) {
    status.textContent = 'Errore: ' + err.message;
    status.style.color = '#ef4444';
  }
});

// --- Booking Config ---
async function updateBookingConfig() {
  const selectedIds = Array.from(
    document.querySelectorAll('#bookingProfiles input[type="checkbox"]:checked')
  ).map(cb => cb.value);

  const preferredDate = document.getElementById('preferredDate').value;
  const autoRetry = document.getElementById('autoRetry').checked;
  const proxyUrl = document.getElementById('proxyUrl').value.trim();
  const serviceType = document.getElementById('serviceType').value;

  await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      profileIds: selectedIds,
      preferredDate,
      autoRetry,
      proxyUrl,
      serviceType
    })
  });
}

document.getElementById('preferredDate').addEventListener('change', updateBookingConfig);
document.getElementById('autoRetry').addEventListener('change', updateBookingConfig);
document.getElementById('proxyUrl').addEventListener('change', updateBookingConfig);

// --- Proxy Test ---
async function testProxy() {
  const btn = document.getElementById('btnTestProxy');
  const status = document.getElementById('proxyStatus');
  btn.disabled = true;
  btn.textContent = 'Cercando...';
  status.textContent = 'Cerco proxy funzionante... (puo\' richiedere 15-30 secondi)';
  status.style.color = '#eab308';

  try {
    const res = await fetch('/api/proxy/test', { method: 'POST' });
    const data = await res.json();
    if (data.success) {
      document.getElementById('proxyUrl').value = data.proxy;
      status.textContent = 'Proxy trovato: ' + data.proxy;
      status.style.color = '#4ade80';
      updateBookingConfig();
    } else {
      status.textContent = 'Nessun proxy trovato. Il bot riproverà automaticamente alle 19:30.';
      status.style.color = '#f87171';
    }
  } catch (err) {
    status.textContent = 'Errore: ' + err.message;
    status.style.color = '#f87171';
  }

  btn.disabled = false;
  btn.textContent = 'Trova Proxy';
}

async function forceIPChange() {
  const btn = document.getElementById('btnForceIP');
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Bypass in corso...';

  addLog('Richiedo nuovo tunnel IP...', 'info');

  try {
    const res = await fetch('/api/proxy/test-bypass');
    const data = await res.json();
    if (data.ok) {
      addLog(`Bypass riuscito! Tunnel: ${data.proxy}`, 'success');
    } else {
      addLog(`Bypass fallito: ${data.error}`, 'error');
    }
  } catch (err) {
    addLog(`Errore chiamata bypass: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

async function stopBot() {
  const btn = document.getElementById('btnStopBot');
  btn.disabled = true;
  btn.textContent = 'Arresto...';

  try {
    const res = await fetch('/api/stop', { method: 'POST' });
    const data = await res.json();
    if (data.stopped) {
      addLog('Bot arrestato correttamente!', 'success');
    }
  } catch (err) {
    addLog('Errore arresto: ' + err.message, 'error');
  }

  btn.disabled = false;
  btn.textContent = 'Ferma Bot';
}

document.getElementById('btnTestProxy').addEventListener('click', testProxy);
document.getElementById('btnForceIP').addEventListener('click', forceIPChange);
document.getElementById('btnStopBot').addEventListener('click', stopBot);

// --- Scheduler ---
async function toggleScheduler(activate) {
  const endpoint = activate ? '/api/scheduler/start' : '/api/scheduler/stop';
  const res = await fetch(endpoint, { method: 'POST' });
  const data = await res.json();
  updateSchedulerUI(data.active);
}

function updateSchedulerUI(active) {
  const startBtn = document.getElementById('btnSchedulerStart');
  const stopBtn = document.getElementById('btnSchedulerStop');
  const status = document.getElementById('schedulerStatus');

  if (active) {
    startBtn.style.display = 'none';
    stopBtn.style.display = 'inline-block';
    status.textContent = 'ATTIVO - Prossimo avvio: 19:29:50';
    status.className = 'scheduler-status active';
  } else {
    startBtn.style.display = 'inline-block';
    stopBtn.style.display = 'none';
    status.textContent = 'Inattivo';
    status.className = 'scheduler-status';
  }
}

// --- Manual Start ---
async function startManual() {
  if (!confirm('Avviare il bot adesso?')) return;

  // First save current config
  await updateBookingConfig();

  // Switch to monitor tab
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
  document.querySelector('[data-tab="monitor"]').classList.add('active');
  document.getElementById('tab-monitor').classList.add('active');

  addLog('Avvio manuale...', 'info');

  const res = await fetch('/api/start', { method: 'POST' });
  if (res.ok) {
    addLog('Bot avviato!', 'success');
  }
}

// --- Captcha ---
function submitCaptcha() {
  const input = document.getElementById('captchaInput');
  const code = input.value.trim();
  if (!code) return;

  socket.emit('captcha-response', { code });
  input.value = '';
  document.getElementById('captchaArea').style.display = 'none';
  addLog('Captcha inviato: ' + code, 'info');

  if (captchaCountdownTimer) {
    clearInterval(captchaCountdownTimer);
    captchaCountdownTimer = null;
  }
}

// Handle Enter key on captcha input
document.getElementById('captchaInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') submitCaptcha();
});

// --- Socket.IO Events ---

socket.on('status', (data) => {
  switch (data.type) {
    case 'started':
      addLog(`Prenotazione avviata per ${data.profiles} profilo/i`, 'info');
      break;
    case 'log':
      addLog(data.message, 'info');
      break;
    case 'success':
      addLog(data.message, 'success');
      break;
    case 'warning':
      addLog(data.message, 'warning');
      break;
    case 'error':
      addLog(data.message, 'error');
      break;
    case 'finished':
      addLog('Tutte le prenotazioni completate!', 'info');
      showResults(data.results);
      break;
  }
});

socket.on('captcha', (data) => {
  playAudio('audioNotify');
  const captchaArea = document.getElementById('captchaArea');
  const captchaImage = document.getElementById('captchaImage');
  const captchaInput = document.getElementById('captchaInput');

  captchaImage.src = 'data:image/png;base64,' + data.image;
  captchaArea.style.display = 'block';
  captchaInput.value = '';
  captchaInput.focus();

  // Show OCR suggestion if available
  if (data.suggestion) {
    document.getElementById('captchaSuggestion').style.display = 'block';
    document.getElementById('captchaSuggestionText').textContent = data.suggestion;

    // Countdown for auto-submit
    let countdown = 8;
    document.getElementById('captchaCountdown').textContent = countdown;
    if (captchaCountdownTimer) clearInterval(captchaCountdownTimer);
    captchaCountdownTimer = setInterval(() => {
      countdown--;
      document.getElementById('captchaCountdown').textContent = countdown;
      if (countdown <= 0) {
        clearInterval(captchaCountdownTimer);
        captchaCountdownTimer = null;
      }
    }, 1000);
  } else {
    document.getElementById('captchaSuggestion').style.display = 'none';
  }

  addLog('CAPTCHA ricevuto - inserisci il codice!', 'warning');

  // Switch to monitor tab
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
  document.querySelector('[data-tab="monitor"]').classList.add('active');
  document.getElementById('tab-monitor').classList.add('active');
});

socket.on('booking-result', (data) => {
  if (data.success) playAudio('audioSuccess');
  else playAudio('audioError');

  const status = data.success ? 'success' : 'error';
  const msg = data.success
    ? `PRENOTATO: ${data.profileId}`
    : `FALLITO: ${data.profileId} - ${data.error || 'errore'}`;
  addLog(msg, status);
});

socket.on('scheduler', (data) => {
  updateSchedulerUI(data.active);
});

// --- Live Log ---
function addLog(message, type = 'info') {
  const log = document.getElementById('liveLog');
  const entry = document.createElement('div');
  const time = new Date().toLocaleTimeString('it-IT');
  entry.className = `log-entry log-${type}`;
  entry.innerHTML = `<span class="log-time">[${time}]</span> ${escapeHtml(message)}`;
  log.appendChild(entry);
  log.scrollTop = log.scrollHeight;
}

// --- Results ---
function showResults(results) {
  if (!results || results.length === 0) return;

  const area = document.getElementById('resultsArea');
  const list = document.getElementById('resultsList');
  area.style.display = 'block';

  list.innerHTML = results.map(r => {
    const profile = profiles.find(p => p.id === r.profileId);
    const name = profile ? profile.name : r.profileId;
    const cls = r.success ? 'result-success' : 'result-failed';
    const icon = r.success ? '&#10004;' : '&#10008;';
    return `
      <div class="result-item ${cls}">
        <div>
          <strong>${icon} ${escapeHtml(name)}</strong>
          <div style="font-size:0.85rem; margin-top:3px">
            ${r.success ? 'Appuntamento prenotato!' : 'Fallito: ' + (r.error || 'errore')}
            | Tentativi: ${r.attempts || 0}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

// --- Utility ---
function playAudio(id) {
  const audio = document.getElementById(id);
  if (audio) {
    audio.currentTime = 0;
    audio.play().catch(e => console.log('Audio playback blocked by browser. Click anywhere to enable.'));
  }
}

function escapeHtml(str) {
  if (!str) return '';
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// --- Init ---
loadProfiles();

// Load current config
fetch('/api/config').then(r => r.json()).then(data => {
  if (data.schedulerActive) updateSchedulerUI(true);
  if (data.preferredDate) document.getElementById('preferredDate').value = data.preferredDate;
  if (data.proxyUrl) document.getElementById('proxyUrl').value = data.proxyUrl;
  if (data.serviceType) document.getElementById('serviceType').value = data.serviceType;
});
