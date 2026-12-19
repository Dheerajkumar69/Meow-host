import type { WsConnectionState } from './types';

export interface WsFilter {
  deploymentId?: string;
  appId?: string;
}

export type WsEventHandler = (payload: Record<string, unknown>, timestamp: string) => void;

interface SubscriptionEntry {
  id: number;
  channel: string;
  filter: WsFilter;
  handler: WsEventHandler;
}

function filterKey(channel: string, filter: WsFilter): string {
  return `${channel}|${filter.appId ?? ''}|${filter.deploymentId ?? ''}`;
}

export class PlatformWebSocketClient {
  private socket: WebSocket | null = null;
  private state: WsConnectionState = 'disconnected';
  private closedByCaller = false;
  private reconnectAttempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private nextSubId = 1;
  private subscriptions = new Map<number, SubscriptionEntry>();
  private stateListeners = new Set<(state: WsConnectionState) => void>();
  private onUnauthorized: (() => void) | null = null;

  public setUnauthorizedHandler(handler: (() => void) | null): void {
    this.onUnauthorized = handler;
  }

  public getState(): WsConnectionState {
    return this.state;
  }

  public onStateChange(listener: (state: WsConnectionState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private setState(next: WsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  public connect(): void {
    if (this.closedByCaller) {
      this.closedByCaller = false;
    }
    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return;
    }

    this.clearTimers();
    this.setState(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/api/v1/ws`;

    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.addEventListener('open', () => {
      if (this.socket !== ws) return;
      this.reconnectAttempt = 0;
      this.setState('connected');
      this.sendAllSubscriptions();
      this.startPing();
    });

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(event.data) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === 'event' && typeof msg.channel === 'string' && msg.payload && typeof msg.payload === 'object') {
        const payload = msg.payload as Record<string, unknown>;
        const timestamp = typeof msg.timestamp === 'string' ? msg.timestamp : new Date().toISOString();
        for (const sub of this.subscriptions.values()) {
          if (sub.channel !== msg.channel) continue;
          if (sub.filter.deploymentId && payload.deploymentId !== sub.filter.deploymentId) continue;
          if (sub.filter.appId && payload.appId !== sub.filter.appId) continue;
          sub.handler(payload, timestamp);
        }
      }
    });

    ws.addEventListener('close', (event) => {
      if (this.socket === ws) {
        this.socket = null;
      }
      this.clearTimers();

      if (event.code === 4401) {
        this.closedByCaller = true;
        this.setState('unauthorized');
        this.onUnauthorized?.();
        return;
      }

      if (this.closedByCaller) {
        this.setState('disconnected');
        return;
      }

      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // Close event handles reconnection.
    });
  }

  public disconnect(): void {
    this.closedByCaller = true;
    this.clearTimers();
    if (this.socket) {
      try {
        this.socket.close(1000, 'Client disconnect');
      } catch {
        // Ignore close errors.
      }
      this.socket = null;
    }
    this.setState('disconnected');
  }

  public subscribe(channel: string, filter: WsFilter, handler: WsEventHandler): () => void {
    const id = this.nextSubId++;
    const entry: SubscriptionEntry = { id, channel, filter, handler };
    this.subscriptions.set(id, entry);

    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      const allForChannel = Array.from(this.subscriptions.values()).filter(
        (sub) => sub.channel === channel,
      );
      this.sendSubscribe(channel, this.computeChannelFilter(allForChannel));
    }

    return () => {
      const removed = this.subscriptions.get(id);
      if (!removed) return;
      this.subscriptions.delete(id);

      const stillSameChannel = Array.from(this.subscriptions.values()).some(
        (sub) => sub.channel === channel,
      );
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;

      if (!stillSameChannel) {
        this.send({ type: 'unsubscribe', channel });
      } else {
        // Re-sync the server-side single filter per channel to avoid dropping sibling subscribers.
        const remaining = Array.from(this.subscriptions.values()).filter(
          (sub) => sub.channel === channel,
        );
        const merged = this.computeChannelFilter(remaining);
        this.sendSubscribe(channel, merged);
      }
    };
  }

  private computeChannelFilter(entries: readonly SubscriptionEntry[]): WsFilter {
    if (entries.length === 0) return {};
    const first = entries[0]!;
    const sameApp = entries.every((e) => e.filter.appId === first.filter.appId);
    const sameDep = entries.every((e) => e.filter.deploymentId === first.filter.deploymentId);
    return {
      ...(sameApp && first.filter.appId ? { appId: first.filter.appId } : {}),
      ...(sameDep && first.filter.deploymentId ? { deploymentId: first.filter.deploymentId } : {}),
    };
  }

  private sendAllSubscriptions(): void {
    const byChannel = new Map<string, SubscriptionEntry[]>();
    for (const sub of this.subscriptions.values()) {
      const list = byChannel.get(sub.channel) ?? [];
      list.push(sub);
      byChannel.set(sub.channel, list);
    }
    const sent = new Set<string>();
    for (const [channel, entries] of byChannel.entries()) {
      const merged = this.computeChannelFilter(entries);
      const key = filterKey(channel, merged);
      if (sent.has(key)) continue;
      sent.add(key);
      this.sendSubscribe(channel, merged);
    }
  }

  private sendSubscribe(channel: string, filter: WsFilter): void {
    const hasFilter = Boolean(filter.appId || filter.deploymentId);
    this.send({
      type: 'subscribe',
      channel,
      ...(hasFilter ? { filter } : {}),
    });
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    try {
      this.socket.send(JSON.stringify(payload));
    } catch {
      // Close handler will recover.
    }
  }

  private startPing(): void {
    if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
    this.pingTimer = window.setInterval(() => {
      this.send({ type: 'ping' });
    }, 25_000);
  }

  private scheduleReconnect(): void {
    if (this.closedByCaller) return;
    this.setState('reconnecting');
    const exp = Math.min(this.reconnectAttempt, 5);
    const baseMs = 500 * Math.pow(2, exp);
    const jitter = Math.floor(Math.random() * 250);
    const delay = Math.min(10_000, baseMs + jitter);
    this.reconnectAttempt += 1;

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}
