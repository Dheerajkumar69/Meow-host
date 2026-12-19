import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { PlatformWebSocketClient, type WsEventHandler, type WsFilter } from '../lib/ws';
import type { WsConnectionState } from '../lib/types';
import { useAuth } from './AuthContext';

interface WsContextValue {
  connectionState: WsConnectionState;
  subscribe: (channel: string, filter: WsFilter, handler: WsEventHandler) => () => void;
}

const WsContext = createContext<WsContextValue | null>(null);

export function WsProvider({ children }: { children: ReactNode }) {
  const { status, markUnauthenticated } = useAuth();
  const clientRef = useRef<PlatformWebSocketClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new PlatformWebSocketClient();
  }
  const [connectionState, setConnectionState] = useState<WsConnectionState>('disconnected');

  useEffect(() => {
    const client = clientRef.current!;
    client.setUnauthorizedHandler(markUnauthenticated);
    const unsubscribeState = client.onStateChange(setConnectionState);
    return () => {
      unsubscribeState();
      client.setUnauthorizedHandler(null);
    };
  }, [markUnauthenticated]);

  useEffect(() => {
    const client = clientRef.current!;
    if (status === 'authenticated') {
      client.connect();
    } else {
      client.disconnect();
    }
    return () => {
      client.disconnect();
    };
  }, [status]);

  const subscribe = useCallback(
    (channel: string, filter: WsFilter, handler: WsEventHandler) =>
      clientRef.current!.subscribe(channel, filter, handler),
    [],
  );

  const value = useMemo(
    () => ({ connectionState, subscribe }),
    [connectionState, subscribe],
  );

  return <WsContext.Provider value={value}>{children}</WsContext.Provider>;
}

export function useWs(): WsContextValue {
  const ctx = useContext(WsContext);
  if (!ctx) throw new Error('useWs must be used within WsProvider');
  return ctx;
}
