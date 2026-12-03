// ============================================
// B-SIDE - Network (Monitoraggio Rete e Recovery)
// ============================================
//
// Come funziona il recupero dello streaming:
// - Un monitor controlla ogni 2 s se l'audio avanza davvero (currentTime).
//   Uno stallo è "si vuole ascoltare, ma l'audio non avanza da N secondi":
//   non dipende da quali eventi il browser emette (waiting/stalled/pause).
// - Tutte le fonti (monitor, errori, ritorno online, app in primo piano,
//   cambio di rete) passano da requestRecovery(): un solo tentativo alla
//   volta, con attesa crescente tra un tentativo e l'altro.
// - Tentativi alternati: spostamento di 2 s indietro (rimette in moto un
//   elemento bloccato) e ricaricamento completo con URL anti-cache, che apre
//   una connessione nuova. Dopo un errore, o se mancano i dati,
//   si ricarica subito. Il recupero è
//   riuscito solo quando l'audio supera il punto in cui si era fermato.
// - L'errore 4 ("sorgente non supportata") arriva sia per una puntata
//   mancante sia per un calo di rete: prima di arrendersi si verifica con una
//   richiesta HEAD se il file esiste (404) oppure no.

import { Engine } from './engine.js';
import { savePositionToStorage } from './storage.js';
import { elements } from './ui.js';
import { showToast } from './toast.js';

const MONITOR_INTERVAL = 2000; // ms tra due controlli dell'avanzamento
const STALL_TIMEOUT = 8000;    // ms senza avanzamento in riproduzione = stallo
const LOAD_TIMEOUT = 15000;    // ms senza metadati durante il primo caricamento
const SEEK_TIMEOUT = 6000;     // ms concessi a un tentativo di spostamento
const RELOAD_TIMEOUT = 12000;  // ms concessi a un ricaricamento (connessione + metadati)
const RESUME_MARGIN = 2;       // s oltre il punto dello stallo per dire "ripreso"
const PROBE_TIMEOUT = 8000;    // ms per la verifica di esistenza della puntata
const OFFLINE_RECHECK = 5000;  // ms tra due controlli quando il dispositivo è offline

const HAVE_METADATA = 1;
const HAVE_FUTURE_DATA = 3;

const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

// Handler loadedmetadata del ricaricamento in corso (uno solo alla volta)
let pendingReload = null;

// ============================================
// QUALITÀ DELLA RETE
// ============================================

/**
 * Inizializza il monitoraggio della rete
 */
export function initNetworkMonitoring() {
  updateNetworkInfo();
  window.addEventListener('online', handleOnline);
  window.addEventListener('offline', handleOffline);

  if ('connection' in navigator) {
    navigator.connection.addEventListener('change', function() {
      const oldQ = Engine.network.quality;
      updateNetworkInfo();

      // Rete migliorata durante un recupero: riprova subito invece di
      // aspettare la fine dell'attesa corrente
      if (Engine.intent.shouldBePlaying && Engine.recovery.isActive &&
          !Engine.recovery.inFlight && Engine.network.quality > oldQ) {
        Engine.recovery.attempt = Math.max(0, Engine.recovery.attempt - 2);
        requestRecovery('network-change', { preempt: true, delay: 800 });
      }
    });
  }
}

/**
 * Aggiorna le informazioni sulla rete
 */
function updateNetworkInfo() {
  const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
  Engine.network.isOnline = navigator.onLine;

  if (conn) {
    Engine.network.type = conn.effectiveType;
    Engine.network.downlink = conn.downlink;
    Engine.network.rtt = conn.rtt;
  }

  Engine.network.quality = calculateNetworkQuality();
}

/**
 * Calcola la qualità della rete (0-100)
 * @returns {number}
 */
function calculateNetworkQuality() {
  if (!navigator.onLine) return 0;

  const type = Engine.network.type;
  const downlink = Engine.network.downlink;
  const rtt = Engine.network.rtt;
  let quality = 100;

  if (type === 'slow-2g') quality = 10;
  else if (type === '2g') quality = 30;
  else if (type === '3g') quality = 60;
  else if (type === '4g') quality = 90;

  if (downlink !== null && downlink !== undefined) {
    if (downlink < 0.5) quality = Math.min(quality, 20);
    else if (downlink < 1) quality = Math.min(quality, 40);
    else if (downlink < 2) quality = Math.min(quality, 60);
  }

  if (rtt !== null && rtt !== undefined) {
    if (rtt > 500) quality = Math.min(quality, 30);
    else if (rtt > 300) quality = Math.min(quality, 50);
  }

  return quality;
}

/**
 * Moltiplicatore dei tempi di attesa in base alla qualità della rete:
 * su reti lente si concede più tempo prima di dichiarare uno stallo.
 * @returns {number}
 */
function qualityFactor() {
  if (Engine.network.quality < 30) return 1.5;
  if (Engine.network.quality < 60) return 1.2;
  return 1;
}

/**
 * Handler per evento online
 */
function handleOnline() {
  Engine.network.isOnline = true;
  updateNetworkInfo();

  if (Engine.intent.shouldBePlaying && !Engine.recovery.inFlight && needsHelp()) {
    requestRecovery('online', { preempt: true, resetAttempts: true, delay: 500 });
  }
}

/**
 * Handler per evento offline
 */
function handleOffline() {
  Engine.network.isOnline = false;
  Engine.network.quality = 0;

  if (Engine.intent.shouldBePlaying) {
    Engine.position.current = Engine.audio.currentTime || Engine.position.current;
    savePositionToStorage(elements.datePicker.value);
  }
}

// ============================================
// MONITOR DELL'AVANZAMENTO
// ============================================

/**
 * Avvia il monitor che rileva gli stalli dall'avanzamento reale dell'audio
 */
export function initStallMonitor() {
  const audio = Engine.audio;

  // Nuova sorgente: il conteggio dello stallo riparte da zero
  audio.addEventListener('loadstart', markProgress);

  markProgress();
  Engine.progress.monitor = setInterval(checkProgress, MONITOR_INTERVAL);
}

/**
 * Azzera il cronometro dello stallo (nuova sorgente, nuovo tentativo, play)
 */
export function markProgress() {
  const now = Date.now();
  Engine.progress.lastTime = Engine.audio.currentTime || 0;
  Engine.progress.lastChangeAt = now;
  Engine.progress.lastTickAt = now;
}

/**
 * Un controllo del monitor
 */
function checkProgress() {
  const audio = Engine.audio;
  const p = Engine.progress;
  const now = Date.now();
  const elapsed = (now - p.lastTickAt) / 1000;
  p.lastTickAt = now;

  if (!Engine.intent.shouldBePlaying) {
    p.lastTime = audio.currentTime;
    p.lastChangeAt = now;
    return;
  }

  // Avanzamento "naturale": in avanti, non dovuto a uno spostamento, e
  // compatibile con il tempo trascorso. Uno spostamento (anche quello fatto
  // dal recupero) cambia currentTime ma non prova che lo stream funzioni.
  const delta = audio.currentTime - p.lastTime;
  const maxDelta = elapsed * (audio.playbackRate || 1) + 1.5;
  const natural = !audio.paused && !audio.seeking && delta > 0.2 && delta <= maxDelta;
  p.lastTime = audio.currentTime;

  if (natural) {
    p.lastChangeAt = now;
    // Ripreso davvero solo oltre il punto dello stallo: suonare il buffer
    // già scaricato (es. dopo lo spostamento di -2 s) non prova che i dati
    // siano tornati ad arrivare. Durante il recupero position.current resta
    // fermo al punto dello stallo.
    if (Engine.recovery.isActive &&
        audio.currentTime > Engine.position.current + RESUME_MARGIN) {
      recoverySuccess();
    }
    return;
  }

  // Un tentativo è già programmato o in corso: lascia che faccia il suo lavoro
  if (Engine.recovery.timer || Engine.recovery.inFlight) return;

  // In pausa con dati pronti = pausa di sistema (cuffie scollegate, chiamata):
  // non è uno stallo, non si riparte da soli
  if (audio.paused && audio.readyState >= HAVE_FUTURE_DATA && !Engine.recovery.isActive) return;

  const limit = (audio.readyState < HAVE_METADATA ? LOAD_TIMEOUT : STALL_TIMEOUT) * qualityFactor();
  if (now - p.lastChangeAt >= limit) {
    requestRecovery('stall');
  }
}

/**
 * Indica se la riproduzione ha bisogno di un intervento immediato
 * (in pausa, in errore, senza dati o già in recupero)
 * @returns {boolean}
 */
function needsHelp() {
  const audio = Engine.audio;
  return audio.paused || !!audio.error || audio.readyState < HAVE_FUTURE_DATA ||
         Engine.recovery.isActive;
}

/**
 * Chiamato quando l'app torna in primo piano
 */
export function onForeground() {
  if (!Engine.intent.shouldBePlaying) return;

  // In background i timer possono essere sospesi: il cronometro riparte da
  // qui e, se l'audio sta suonando, decide il monitor nei prossimi secondi
  markProgress();

  // Si ricontrolla dopo un attimo: al cambio di visibilità alcuni browser
  // mettono in pausa e riprendono l'audio da soli
  setTimeout(function() {
    // Un tentativo già in corso (es. un ricaricamento) va lasciato finire:
    // se fallisce, il suo timeout passa comunque al successivo
    if (!Engine.intent.shouldBePlaying || Engine.recovery.inFlight) return;

    if (needsHelp()) {
      requestRecovery('foreground', { preempt: true, resetAttempts: true, delay: 0 });
    }
  }, 1000);
}

// ============================================
// RECOVERY
// ============================================

/**
 * Cancella i timer di recovery
 */
export function clearRecoveryTimers() {
  if (Engine.recovery.timer) {
    clearTimeout(Engine.recovery.timer);
    Engine.recovery.timer = null;
  }

  if (Engine.recovery.attemptTimer) {
    clearTimeout(Engine.recovery.attemptTimer);
    Engine.recovery.attemptTimer = null;
  }
}

/**
 * Azzera completamente lo stato di recovery (play/pausa dell'utente, cambio puntata)
 */
export function resetRecovery() {
  clearRecoveryTimers();
  Engine.recovery.isActive = false;
  Engine.recovery.inFlight = false;
  Engine.recovery.attempt = 0;
}

/**
 * Calcola il delay per il prossimo tentativo di recovery
 * @returns {number} - Delay in ms
 */
function calculateRecoveryDelay() {
  const attempt = Engine.recovery.attempt;
  let baseDelay;

  if (attempt === 0) baseDelay = 500;
  else if (attempt < 3) baseDelay = 1000;
  else if (attempt < 6) baseDelay = 2000;
  else if (attempt < 10) baseDelay = 3000;
  else if (attempt < 15) baseDelay = 5000;
  else if (attempt < 25) baseDelay = 8000;
  else baseDelay = 12000;

  return Math.min(baseDelay * qualityFactor(), 15000);
}

/**
 * Unico punto di ingresso per avviare un recupero.
 * @param {string} reason - Origine della richiesta (solo descrittiva)
 * @param {Object} [opts]
 * @param {boolean} [opts.preempt] - Annulla l'attesa/il tentativo corrente e riprova
 * @param {boolean} [opts.resetAttempts] - Riparte dal primo tentativo
 * @param {number} [opts.delay] - Attesa prima del tentativo (default: backoff)
 */
export function requestRecovery(reason, opts) {
  const r = Engine.recovery;
  opts = opts || {};

  if (!Engine.intent.shouldBePlaying) return;

  if (opts.resetAttempts) r.attempt = 0;

  if (opts.preempt) {
    clearRecoveryTimers();
    r.inFlight = false;
  } else if (r.timer || r.inFlight) {
    return; // un tentativo è già programmato o in corso
  }

  if (r.attempt >= r.maxAttempts) {
    giveUp();
    return;
  }

  r.isActive = true;
  const delay = opts.delay !== undefined ? opts.delay : calculateRecoveryDelay();

  r.timer = setTimeout(function() {
    r.timer = null;
    executeRecovery();
  }, delay);
}

/**
 * Esegue un tentativo di recovery
 */
function executeRecovery() {
  const r = Engine.recovery;
  const audio = Engine.audio;

  if (!Engine.intent.shouldBePlaying) {
    r.isActive = false;
    return;
  }

  // Offline: non consuma tentativi, ricontrolla a intervalli (l'evento
  // 'online' anticipa comunque il prossimo tentativo)
  if (!navigator.onLine) {
    r.timer = setTimeout(function() {
      r.timer = null;
      executeRecovery();
    }, OFFLINE_RECHECK);
    return;
  }

  r.attempt++;
  r.inFlight = true;

  // - senza dati o in errore il problema è la connessione: si ricarica
  // - in pausa con dati pronti basta riprendere (primo tentativo)
  // - dati pronti ma fermo: spostamento, alternato al ricaricamento
  const mustReload = !!audio.error || !audio.duration ||
                     audio.readyState < HAVE_FUTURE_DATA;
  if (mustReload || r.attempt % 2 === 0) {
    r.strategy = 'reload';
  } else if (audio.paused && r.attempt === 1) {
    r.strategy = 'play';
  } else {
    r.strategy = 'seek';
  }

  markProgress();

  const timeout = r.strategy === 'reload' ? RELOAD_TIMEOUT : SEEK_TIMEOUT;
  r.attemptTimer = setTimeout(function() {
    r.attemptTimer = null;
    r.inFlight = false;
    if (r.isActive) requestRecovery('attempt-timeout');
  }, timeout * qualityFactor());

  if (r.strategy === 'reload') {
    reloadSource();
  } else if (r.strategy === 'play') {
    playSafely();
  } else {
    // Lo spostamento obbliga il browser ad aprire una nuova richiesta di byte
    audio.currentTime = Math.max(0, Engine.position.current - 2);
    playSafely();
  }
}

/**
 * Chiamato quando l'audio torna ad avanzare
 */
function recoverySuccess() {
  resetRecovery();
}

/**
 * Tutti i tentativi sono falliti: si ferma e lo dice all'utente
 */
function giveUp() {
  resetRecovery();
  Engine.intent.shouldBePlaying = false;
  Engine.audio.pause();
  savePositionToStorage(elements.datePicker.value);
  showToast('Connessione persa — tocca play per riprovare', 'error', 6000);
}

/**
 * play() che gestisce il rifiuto: se il browser non permette la
 * riproduzione senza un gesto dell'utente, si rinuncia senza insistere;
 * gli altri errori li gestisce il timeout del tentativo.
 */
export function playSafely() {
  Engine.audio.play().catch(function(e) {
    if (e && e.name === 'NotAllowedError') {
      Engine.intent.shouldBePlaying = false;
      resetRecovery();
    }
  });
}

/**
 * Ricarica la sorgente audio e riprende da Engine.position.current.
 * La posizione si applica a metadati caricati (prima l'elemento la ignora).
 * @param {Object} [opts]
 * @param {boolean} [opts.cacheBust=true] - Aggiunge un parametro anti-cache all'URL
 */
export function reloadSource(opts) {
  const audio = Engine.audio;
  const cacheBust = !opts || opts.cacheBust !== false;
  const sep = Engine.currentUrl.indexOf('?') === -1 ? '?' : '&';
  const url = cacheBust ? Engine.currentUrl + sep + '_r=' + Date.now() : Engine.currentUrl;

  if (pendingReload) {
    audio.removeEventListener('loadedmetadata', pendingReload);
  }

  pendingReload = function onMeta() {
    audio.removeEventListener('loadedmetadata', onMeta);
    pendingReload = null;

    const pos = Engine.position.current;
    if (pos > 0 && audio.duration && pos < audio.duration - 1) {
      audio.currentTime = pos;
    }
  };

  audio.addEventListener('loadedmetadata', pendingReload);
  audio.src = url;
  audio.load();

  // play() subito (anche prima dei metadati): su iOS deve partire dal gesto
  // dell'utente; l'audio esce solo dopo lo spostamento ai metadati
  if (Engine.intent.shouldBePlaying) playSafely();
}

// ============================================
// ERRORI
// ============================================

/**
 * Gestisce un errore dell'elemento audio mentre si vuole ascoltare
 */
export function handleMediaError() {
  const audio = Engine.audio;
  const r = Engine.recovery;
  const err = audio.error;

  if (!Engine.intent.shouldBePlaying) return;

  // L'errore è l'esito del tentativo in corso: si chiude qui
  clearRecoveryTimers();
  r.isActive = true;

  // Errore di rete (2), decodifica (3) o sconosciuto: si riprova senza dubbi
  if (!err || err.code !== MEDIA_ERR_SRC_NOT_SUPPORTED) {
    r.inFlight = false;
    requestRecovery('error');
    return;
  }

  // Errore 4: puntata mancante o calo di rete? Lo dice il server
  r.inFlight = true; // blocca il monitor durante la verifica
  const url = Engine.currentUrl;

  probeEpisode(url).then(function(status) {
    // Nel frattempo è cambiata puntata o l'utente ha messo in pausa
    if (url !== Engine.currentUrl || !Engine.intent.shouldBePlaying) return;

    r.inFlight = false;

    if (status === 'missing') {
      episodeUnavailable();
    } else {
      requestRecovery('error');
    }
  });
}

/**
 * Verifica con una richiesta HEAD se la puntata esiste sul server
 * @param {string} url
 * @returns {Promise<'missing'|'available'|'unknown'>}
 */
function probeEpisode(url) {
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = setTimeout(function() {
    if (ctrl) ctrl.abort();
  }, PROBE_TIMEOUT);

  return fetch(url, { method: 'HEAD', cache: 'no-store', signal: ctrl ? ctrl.signal : undefined })
    .then(function(res) {
      if (res.status === 404 || res.status === 410 || res.status === 403) return 'missing';
      return 'available';
    })
    .catch(function() {
      return 'unknown'; // rete assente o timeout: trattato come problema di rete
    })
    .finally(function() {
      clearTimeout(timer);
    });
}

/**
 * La puntata non esiste: si ferma e lo comunica (anche allo shuffle,
 * tramite l'evento 'bside:unavailable' sull'elemento audio)
 */
function episodeUnavailable() {
  resetRecovery();
  Engine.intent.shouldBePlaying = false;
  showToast('Puntata non disponibile', 'error', 4000);
  Engine.audio.dispatchEvent(new CustomEvent('bside:unavailable'));
}
