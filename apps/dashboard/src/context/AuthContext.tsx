import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { api, setUnauthorizedHandler } from '../lib/api';
import { ApiError } from '../lib/api-error';
import { setMemoryCsrfToken } from '../lib/csrf';
import type { PublicUser } from '../lib/types';

export type AuthStatus = 'loading' | 'setup' | 'unauthenticated' | 'authenticated' | 'error';

interface AuthContextValue {
  status: AuthStatus;
  platformName: string;
  setupTokenRequired: boolean;
  user: PublicUser | null;
  permissions: string[];
  bootError: string | null;
  can: (permission: string) => boolean;
  refreshAuth: () => Promise<void>;
  completeLogin: (user: PublicUser, csrfToken: string) => Promise<void>;
  logout: () => Promise<void>;
  markUnauthenticated: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [platformName, setPlatformName] = useState('MeowDeploy');
  const [setupTokenRequired, setSetupTokenRequired] = useState(false);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [bootError, setBootError] = useState<string | null>(null);

  const markUnauthenticated = useCallback(() => {
    setMemoryCsrfToken(null);
    setUser(null);
    setPermissions([]);
    setStatus((prev) => (prev === 'setup' ? 'setup' : 'unauthenticated'));
  }, []);

  const refreshAuth = useCallback(async () => {
    setBootError(null);
    try {
      const setup = await api.getSetupStatus();
      setPlatformName(setup.platformName || 'MeowDeploy');
      setSetupTokenRequired(setup.setupTokenRequired);

      if (!setup.initialized) {
        setMemoryCsrfToken(null);
        setUser(null);
        setPermissions([]);
        setStatus('setup');
        return;
      }

      try {
        const me = await api.getMe();
        setMemoryCsrfToken(me.csrfToken);
        setUser(me.user);
        setPermissions(me.permissions);
        setStatus('authenticated');
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setMemoryCsrfToken(null);
          setUser(null);
          setPermissions([]);
          setStatus('unauthenticated');
          return;
        }
        throw err;
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to connect to the MeowDeploy server.';
      setBootError(message);
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(markUnauthenticated);
    void refreshAuth();
    return () => {
      setUnauthorizedHandler(null);
    };
  }, [markUnauthenticated, refreshAuth]);

  const completeLogin = useCallback(
    async (_loggedInUser: PublicUser, csrfToken: string) => {
      setMemoryCsrfToken(csrfToken);
      const me = await api.getMe();
      setMemoryCsrfToken(me.csrfToken);
      setUser(me.user);
      setPermissions(me.permissions);
      setSetupTokenRequired(false);
      setStatus('authenticated');
    },
    [],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // Clear local session state even if server session was already revoked.
    }
    setMemoryCsrfToken(null);
    setUser(null);
    setPermissions([]);
    setStatus('unauthenticated');
  }, []);

  const can = useCallback(
    (permission: string) => permissions.includes(permission),
    [permissions],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      platformName,
      setupTokenRequired,
      user,
      permissions,
      bootError,
      can,
      refreshAuth,
      completeLogin,
      logout,
      markUnauthenticated,
    }),
    [
      status,
      platformName,
      setupTokenRequired,
      user,
      permissions,
      bootError,
      can,
      refreshAuth,
      completeLogin,
      logout,
      markUnauthenticated,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
