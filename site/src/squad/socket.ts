// WebSocket with automatic reconnect (phones drop connections whenever the player switches apps).
import { parseServerMessage, type ClientMessage, type ServerMessage } from './protocol';

export type ConnState = 'connecting' | 'open' | 'reconnecting' | 'stopped';

export interface SquadSocketOptions {
  url: string;
  onOpen: () => void;
  onMessage: (m: ServerMessage) => void;
  onState: (s: ConnState, info: { attempt: number; nextInMs: number | null }) => void;
  /** Server closed with an application code (4000–4999): no reconnect. */
  onRefused: (code: number, reason: string) => void;
}

const BACKOFF = [1000, 2000, 4000, 8000, 15000];

export class SquadSocket {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: number | undefined;
  private stopped = false;
  private everOpened = false;
  state: ConnState = 'connecting';

  constructor(private o: SquadSocketOptions) {
    window.addEventListener('online', this.retryNow);
    document.addEventListener('visibilitychange', this.onVisible);
  }

  connect(): void {
    if (this.stopped) return;
    window.clearTimeout(this.timer);
    this.setState(this.everOpened ? 'reconnecting' : 'connecting', null);
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.o.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      if (ws !== this.ws) return;
      this.attempt = 0;
      this.everOpened = true;
      this.setState('open', null);
      this.o.onOpen();
    });
    ws.addEventListener('message', (ev) => {
      if (ws !== this.ws) return;
      const msg = parseServerMessage(ev.data);
      if (msg) this.o.onMessage(msg);
    });
    ws.addEventListener('close', (ev) => {
      if (ws !== this.ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (ev.code >= 4000 && ev.code <= 4999) {
        this.stop();
        this.o.onRefused(ev.code, (ev.reason || '').slice(0, 200));
        return;
      }
      this.scheduleReconnect();
    });
    // 'error' is always followed by 'close'; nothing to do here.
  }

  send(msg: ClientMessage): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
      return true;
    }
    return false;
  }

  /** Stop for good (left the room, kicked, or the room closed). */
  stop(sendBye = false): void {
    if (sendBye) this.send({ type: 'bye' });
    this.stopped = true;
    window.clearTimeout(this.timer);
    window.removeEventListener('online', this.retryNow);
    document.removeEventListener('visibilitychange', this.onVisible);
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      try {
        ws.close(1000, 'bye');
      } catch {
        /* already closing */
      }
    }
    this.setState('stopped', null);
  }

  private scheduleReconnect() {
    const base = BACKOFF[Math.min(this.attempt, BACKOFF.length - 1)];
    const wait = Math.round(base * (0.8 + Math.random() * 0.4));
    this.attempt++;
    this.setState(this.everOpened ? 'reconnecting' : 'connecting', wait);
    this.timer = window.setTimeout(() => this.connect(), wait);
  }

  private setState(s: ConnState, nextInMs: number | null) {
    this.state = s;
    this.o.onState(s, { attempt: this.attempt, nextInMs });
  }

  private retryNow = () => {
    if (!this.stopped && !this.ws) {
      this.attempt = 0;
      this.connect();
    }
  };

  private onVisible = () => {
    if (document.visibilityState === 'visible') this.retryNow();
  };
}
