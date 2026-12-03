// ============================================
// B-SIDE - Engine (Stato Globale)
// ============================================

/**
 * Engine - Oggetto centrale per la gestione dello stato dell'applicazione
 */
export const Engine = {
  audio: null,
  currentUrl: '',

  // Tracciamento posizione
  position: {
    current: 0,
    lastSaved: 0,
    saveInterval: null
  },

  // Stato rete
  network: {
    isOnline: navigator.onLine,
    type: null,
    downlink: null,
    rtt: null,
    quality: 100
  },

  // Avanzamento reale della riproduzione (usato per rilevare gli stalli)
  progress: {
    lastTime: 0,       // currentTime all'ultimo controllo
    lastChangeAt: 0,   // ultimo istante (ms) in cui l'audio è avanzato davvero
    lastTickAt: 0,     // istante (ms) dell'ultimo controllo
    monitor: null      // setInterval del monitor
  },

  // Sistema di recovery
  recovery: {
    isActive: false,   // c'è un problema in corso di risoluzione
    inFlight: false,   // un tentativo (o una verifica) è in esecuzione
    attempt: 0,
    maxAttempts: 30,
    strategy: 'seek',
    timer: null,       // prossimo tentativo programmato
    attemptTimer: null // tempo massimo concesso al tentativo in corso
  },

  // Intento utente
  intent: {
    shouldBePlaying: false
  }
};

// Stato UI globale
export let isPlaying = false;
export function setIsPlaying(value) {
  isPlaying = value;
}

// Deferred prompt per installazione PWA
export let deferredPrompt = null;
export function setDeferredPrompt(value) {
  deferredPrompt = value;
}
