#!/usr/bin/env python3
"""
B-SIDE fault proxy — test locale del recupero dello streaming.

Serve l'app dalla cartella del repo e inoltra l'audio di media.capital.it
sotto /media/, rallentato (per tenere il buffer piccolo) e con guasti
attivabili a comando. config.js viene riscritto al volo perché l'app usi
il proxy: il codice dell'app non va modificato.

Avvio:
    python3 tools/fault-proxy.py [--port 8090] [--rate 20000]
    poi apri http://localhost:8090

Comandi (anche da curl o dalla console del browser):
    /__fault?mode=hang              gli stream attivi smettono di inviare dati
                                    ma la connessione resta aperta (rete "morta")
    /__fault?mode=drop              gli stream attivi vengono chiusi di colpo
    /__fault?mode=outage&secs=20    chiude gli stream attivi e per N secondi
                                    rifiuta ogni nuova richiesta audio (anche HEAD)
    /__fault?mode=blackhole&secs=20 per N secondi le nuove richieste audio
                                    restano appese senza risposta
    /__fault?mode=none              annulla outage/blackhole
    /__fault?rate=40000             cambia la velocità (byte/s) dei nuovi stream
    /__status                       stato e ultime richieste (JSON)

Dal browser aggiungi un parametro sempre diverso (es. /__status?t=123): il
service worker dell'app mette in cache le GET e risponderebbe con la copia vecchia.
"""

import argparse
import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

UPSTREAM = 'https://media.capital.it'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHUNK = 4096
MAX_HANG = 600  # s: oltre questo uno stream appeso viene comunque chiuso

lock = threading.Lock()
state = {
    'rate': 20000,          # byte/s per stream (128 kbps = 16000 B/s)
    'outage_until': 0.0,
    'blackhole_until': 0.0,
}
streams = {}                # id -> {'path', 'range', 'sent', 'fault'}
log = []                    # ultime richieste audio
next_id = [0]


def now():
    return time.time()


def add_log(entry):
    entry['t'] = time.strftime('%H:%M:%S')
    with lock:
        log.append(entry)
        del log[:-60]
    print('[media] ' + ' '.join(f'{k}={v}' for k, v in entry.items()), flush=True)


class Handler(SimpleHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def log_message(self, fmt, *args):
        pass  # solo il log delle richieste audio

    def end_headers(self):
        # Mai cache per i file dell'app durante i test
        if not self.path.startswith('/media/'):
            self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    # ---------- routing ----------

    def do_HEAD(self):
        if self.path.startswith('/media/'):
            return self.proxy_media(head=True)
        return super().do_HEAD()

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith('/media/'):
            return self.proxy_media(head=False)
        if path == '/__fault':
            return self.control()
        if path == '/__status':
            return self.status()
        if path == '/js/config.js':
            return self.rewritten_config()
        return super().do_GET()

    # ---------- helpers ----------

    def send_json(self, obj, code=200):
        body = json.dumps(obj, indent=2).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def kill_connection(self):
        """Chiusura brusca (RST), come una rete che cade."""
        try:
            self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER,
                                       b'\x01\x00\x00\x00\x00\x00\x00\x00')
        except OSError:
            pass
        try:
            self.connection.close()  # con SO_LINGER=0 invia un RST
        except OSError:
            pass
        self.close_connection = True

    def rewritten_config(self):
        with open(os.path.join(ROOT, 'js', 'config.js'), 'rb') as f:
            src = f.read().decode()
        origin = 'http://' + (self.headers.get('Host') or 'localhost')
        src = src.replace("'https://media.capital.it'", repr(origin + '/media'))
        body = src.encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/javascript; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ---------- control ----------

    def control(self):
        q = {k: v[0] for k, v in parse_qs(urlsplit(self.path).query).items()}
        mode = q.get('mode')
        secs = float(q.get('secs', '20'))
        with lock:
            if 'rate' in q:
                state['rate'] = int(q['rate'])
            if mode in ('hang', 'drop'):
                for s in streams.values():
                    s['fault'] = mode
            elif mode == 'outage':
                for s in streams.values():
                    s['fault'] = 'drop'
                state['outage_until'] = now() + secs
            elif mode == 'blackhole':
                state['blackhole_until'] = now() + secs
            elif mode == 'none':
                state['outage_until'] = 0.0
                state['blackhole_until'] = 0.0
            affected = len(streams)
        print(f'[fault] mode={mode} secs={secs} rate={state["rate"]} active_streams={affected}', flush=True)
        self.send_json({'ok': True, 'mode': mode, 'active_streams': affected, 'rate': state['rate']})

    def status(self):
        with lock:
            t = now()
            self.send_json({
                'rate': state['rate'],
                'outage_left': max(0, round(state['outage_until'] - t, 1)),
                'blackhole_left': max(0, round(state['blackhole_until'] - t, 1)),
                'streams': list(streams.values()),
                'log': log[-30:],
            })

    # ---------- media proxy ----------

    def proxy_media(self, head):
        parts = urlsplit(self.path)
        upstream_path = parts.path[len('/media'):]
        rng = self.headers.get('Range', '')
        method = 'HEAD' if head else 'GET'
        tag = {'m': method, 'path': upstream_path.rsplit('/', 1)[-1],
               'q': parts.query or '-', 'range': rng or '-'}

        with lock:
            outage = now() < state['outage_until']
            blackhole = now() < state['blackhole_until']

        if outage:
            add_log({**tag, 'result': 'REFUSED(outage)'})
            return self.kill_connection()

        if blackhole:
            add_log({**tag, 'result': 'HANG(blackhole)'})
            while now() < state['blackhole_until']:
                time.sleep(0.5)
            return self.kill_connection()

        req = urllib.request.Request(UPSTREAM + upstream_path, method=method)
        if rng:
            req.add_header('Range', rng)
        try:
            up = urllib.request.urlopen(req, timeout=20)
        except urllib.error.HTTPError as e:
            add_log({**tag, 'result': f'upstream {e.code}'})
            body = b'' if head else b'not found'
            self.send_response(e.code)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Content-Type', 'text/plain')
            self.end_headers()
            self.wfile.write(body)
            return
        except Exception as e:  # noqa: BLE001
            add_log({**tag, 'result': f'upstream error {e}'})
            return self.kill_connection()

        self.send_response(up.status)
        for h in ('Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges'):
            if up.headers.get(h):
                self.send_header(h, up.headers[h])
        self.end_headers()

        if head:
            add_log({**tag, 'result': f'{up.status}'})
            up.close()
            return

        with lock:
            next_id[0] += 1
            sid = next_id[0]
            info = {'id': sid, 'path': tag['path'], 'range': tag['range'], 'sent': 0, 'fault': None}
            streams[sid] = info
            rate = state['rate']
        add_log({**tag, 'result': f'{up.status} stream#{sid} start'})

        outcome = 'complete'
        try:
            start = now()
            while True:
                fault = info['fault']
                if fault == 'drop':
                    outcome = 'DROPPED'
                    self.kill_connection()
                    break
                if fault == 'hang':
                    outcome = 'HUNG'
                    t0 = now()
                    while now() - t0 < MAX_HANG and info['fault'] == 'hang':
                        time.sleep(0.5)
                    self.kill_connection()
                    break
                data = up.read(CHUNK)
                if not data:
                    break
                self.wfile.write(data)
                info['sent'] += len(data)
                # throttling: non andare oltre `rate` byte/s
                ahead = info['sent'] / rate - (now() - start)
                if ahead > 0:
                    time.sleep(ahead)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            outcome = 'client closed'
        except Exception as e:  # noqa: BLE001
            outcome = f'error {e}'
        finally:
            up.close()
            with lock:
                streams.pop(sid, None)
            add_log({'m': 'END', 'path': tag['path'], 'result': f'stream#{sid} {outcome} after {info["sent"]} B'})


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--port', type=int, default=8090)
    ap.add_argument('--rate', type=int, default=20000, help='byte/s per stream (default 20000)')
    args = ap.parse_args()
    state['rate'] = args.rate

    server = ThreadingHTTPServer(('127.0.0.1', args.port), Handler)
    server.daemon_threads = True
    print(f'B-SIDE fault proxy on http://localhost:{args.port} (root {ROOT}, rate {args.rate} B/s)', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == '__main__':
    main()
