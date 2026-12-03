// ============================================
// B-SIDE - Audio (Eventi e Controlli Playback)
// ============================================

import { Engine, isPlaying, setIsPlaying } from './engine.js';
import { formatTime, formatDate, buildUrl } from './utils.js';
import { savePositionToStorage, loadPositionFromStorage } from './storage.js';
import { resetRecovery, requestRecovery, handleMediaError, onForeground, markProgress, reloadSource } from './network.js';
import { elements, updatePlayIcon, updateBufferHealth, getProgressDragging, updateNav, updateActiveSegment } from './ui.js';
import { updateFav } from './favorites.js';
import { updateMediaSession, updatePositionState } from './mediasession.js';

// Optional shuffle navigator: when shuffle mode is active it overrides the
// prev/next day buttons next to the play control. Injected by random.js at
// init time to keep the dependency one-way (audio.js never imports random.js).
let shuffleNavigator = null;
export function setShuffleNavigator(nav) {
  shuffleNavigator = nav;
}

/**
 * Inizializza il tracciamento della posizione
 */
export function initPositionTracking() {
  Engine.position.saveInterval = setInterval(function() {
    if (isPlaying && Engine.audio.currentTime > 0 && !Engine.recovery.isActive) {
      Engine.position.current = Engine.audio.currentTime;

      if (Math.abs(Engine.audio.currentTime - Engine.position.lastSaved) > 5) {
        savePositionToStorage(elements.datePicker.value);
      }
    }
  }, 1000);
}

/**
 * Inizializza la gestione del ciclo di vita della pagina
 */
export function initLifecycleManagement() {
  document.addEventListener('visibilitychange', function() {
    if (document.hidden) {
      if (isPlaying) {
        Engine.position.current = Engine.audio.currentTime;
      }
      savePositionToStorage(elements.datePicker.value);
    } else {
      onForeground();
    }
  });
}

/**
 * Inizializza tutti gli eventi audio
 */
export function initAudioEvents() {
  const audio = Engine.audio;

  audio.addEventListener('loadedmetadata', function() {
    elements.remainingTime.textContent = '-' + formatTime(audio.duration);
    updatePositionState();
  });

  audio.addEventListener('canplay', function() {
    if (Engine.intent.shouldBePlaying && audio.paused) {
      if (Engine.position.current > 0 && audio.duration && Engine.position.current < audio.duration - 1) {
        audio.currentTime = Engine.position.current;
      }
      audio.play().catch(function() {});
    }
  });

  // Il successo del recupero lo conferma il monitor (network.js) quando
  // l'audio avanza davvero: 'playing' da solo non basta
  audio.addEventListener('playing', function() {
    setIsPlaying(true);
    updatePlayIcon(true);
    updatePositionState();
  });

  audio.addEventListener('pause', function() {
    setIsPlaying(false);
    updatePlayIcon(false);
  });

  audio.addEventListener('timeupdate', function() {
    if (getProgressDragging()) return;

    // Durante un recupero la posizione resta quella dello stallo
    if (!audio.paused && audio.currentTime > 0 && !Engine.recovery.isActive) {
      Engine.position.current = audio.currentTime;
    }

    updateBufferHealth();

    const pct = (audio.currentTime / audio.duration) * 100 || 0;
    elements.progressFill.style.width = pct + '%';
    elements.currentTime.textContent = formatTime(audio.currentTime);
    elements.remainingTime.textContent = '-' + formatTime(audio.duration - audio.currentTime);
    updateActiveSegment(audio.currentTime, audio.duration);
  });

  // Stalli (waiting/stalled senza ripresa) li rileva il monitor di network.js
  // dall'avanzamento reale dell'audio.

  audio.addEventListener('error', function() {
    if (Engine.position.current > 0) {
      savePositionToStorage(elements.datePicker.value);
    }

    setIsPlaying(false);
    updatePlayIcon(false);

    // Puntata mancante o problema di rete: lo decide handleMediaError
    handleMediaError();
  });

  audio.addEventListener('ended', function() {
    setIsPlaying(false);
    updatePlayIcon(false);
    Engine.intent.shouldBePlaying = false;
    Engine.position.current = 0;
    resetRecovery();
    localStorage.removeItem('bside-pos-' + elements.datePicker.value);
  });
}

/**
 * Aggiorna il player per una nuova data
 */
export function updatePlayer() {
  const d = elements.datePicker.value;
  const url = buildUrl(d);

  resetRecovery();

  Engine.currentUrl = url;
  Engine.position.current = loadPositionFromStorage(d);
  Engine.position.lastSaved = Engine.position.current;
  Engine.intent.shouldBePlaying = false;

  Engine.audio.src = url;

  elements.episodeDate.textContent = formatDate(d);
  elements.dateDisplay.textContent = formatDate(d);

  setIsPlaying(false);
  updatePlayIcon(false);

  elements.progressFill.style.width = '0%';
  elements.bufferBar.style.width = '0%';
  elements.currentTime.textContent = formatTime(Engine.position.current);
  elements.remainingTime.textContent = '-0:00';
}

/**
 * Inizializza i controlli del player
 */
export function initPlayerControls() {
  // Date picker
  elements.datePickerBtn.addEventListener('click', function() {
    elements.datePicker.showPicker();
  });

  elements.datePicker.addEventListener('change', function() {
    updatePlayer();
    updateNav();
    updateFav();
    updateMediaSession();
  });

  // Play/Pause
  elements.playBtn.addEventListener('click', handlePlayPause);

  // Skip buttons
  elements.skipBack.addEventListener('click', function() {
    const t = Math.max(0, Engine.audio.currentTime - 30);
    Engine.position.current = t;
    Engine.audio.currentTime = t;
  });

  elements.skipForward.addEventListener('click', function() {
    const t = Engine.audio.currentTime + 30;
    Engine.position.current = t;
    Engine.audio.currentTime = t;
  });

  // Day navigation (buttons next to the play control).
  // In shuffle mode these become "previous / next in the shuffle".
  elements.prevDay.addEventListener('click', function() {
    if (shuffleNavigator && shuffleNavigator.isActive()) { shuffleNavigator.prev(); return; }
    changeDay(-1);
  });

  elements.nextDay.addEventListener('click', function() {
    if (shuffleNavigator && shuffleNavigator.isActive()) { shuffleNavigator.next(); return; }
    changeDay(1);
  });

  // Date-bar arrows: always plain day navigation.
  elements.prevDayNav.addEventListener('click', function() {
    changeDay(-1);
  });

  elements.nextDayNav.addEventListener('click', function() {
    changeDay(1);
  });
}

/**
 * Gestisce il click su play/pause
 */
function handlePlayPause() {
  if (isPlaying) {
    pausePlayback();
  } else {
    startPlayback();
  }
}

/**
 * Mette in pausa per scelta dell'utente (pulsante o controlli di sistema)
 */
export function pausePlayback() {
  Engine.intent.shouldBePlaying = false;
  resetRecovery();
  if (Engine.audio.currentTime > 0) {
    Engine.position.current = Engine.audio.currentTime;
  }
  Engine.audio.pause();
  savePositionToStorage(elements.datePicker.value);
}

/**
 * Avvia o riprende la riproduzione per scelta dell'utente.
 * Annulla un eventuale recupero in corso e riprova subito.
 */
export function startPlayback() {
  const audio = Engine.audio;

  Engine.intent.shouldBePlaying = true;
  resetRecovery();
  markProgress();

  // Sorgente assente, in errore o mai caricata: si ricarica
  // (anti-cache solo dopo un errore)
  if (!audio.src || audio.error || audio.readyState === 0) {
    Engine.currentUrl = buildUrl(elements.datePicker.value);
    reloadSource({ cacheBust: !!audio.error });
    return;
  }

  const targetTime = Engine.position.current;
  if (targetTime > 0 && audio.duration && targetTime < audio.duration - 1 &&
      Math.abs(audio.currentTime - targetTime) > 1) {
    audio.currentTime = targetTime;
  }

  audio.play().catch(function(e) {
    if (e && e.name === 'NotAllowedError') {
      Engine.intent.shouldBePlaying = false;
    } else {
      requestRecovery('play-failed', { delay: 0 });
    }
  });
}

/**
 * Cambia giorno
 * @param {number} delta - Numero di giorni da aggiungere/sottrarre
 */
function changeDay(delta) {
  const d = new Date(elements.datePicker.value);
  d.setDate(d.getDate() + delta);
  const str = d.toISOString().split('T')[0];

  if (str <= elements.datePicker.max) {
    elements.datePicker.value = str;
    updatePlayer();
    updateNav();
    updateFav();
    updateMediaSession();
  }
}
