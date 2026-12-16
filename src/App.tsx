import { useCallback, useEffect, useRef, useState } from 'react';
import { getSession, logoutAccount, SESSION_EXPIRED_EVENT } from './api/client';
import { AuthScreen } from './components/AuthScreen';
import { Dashboard } from './components/Dashboard';
import { OfflineIndicator } from './components/OfflineIndicator';
import { SplashScreen } from './components/SplashScreen';
import type { ThemeMode, User } from './types';

const DEFAULT_INACTIVITY_MS = 15 * 60 * 1000;

function readInitialTheme(): ThemeMode {
  try {
    const saved = localStorage.getItem('ciphervault_theme');
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [bootstrapping, setBootstrapping] = useState(true);
  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  const [inactivityMs, setInactivityMs] = useState<number>(DEFAULT_INACTIVITY_MS);
  const lastActivityRef = useRef<number>(Date.now());

  const applyTheme = useCallback((next: ThemeMode) => {
    setTheme(next);
    if (next === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    try {
      localStorage.setItem('ciphervault_theme', next);
    } catch {
      // ignore storage restrictions
    }
  }, []);

  useEffect(() => {
    let active = true;
    getSession()
      .then((session) => {
        if (!active) return;
        if (session) {
          setUser(session.user);
          setInactivityMs(session.inactivityTimeoutMs);
          lastActivityRef.current = Date.now();
          applyTheme(session.user.themePreference);
        }
      })
      .finally(() => {
        if (active) setBootstrapping(false);
      });
    return () => {
      active = false;
    };
  }, [applyTheme]);

  const lockVault = useCallback(async (message?: string) => {
    await logoutAccount();
    setUser(null);
    setLockNotice(message ?? 'Vault locked.');
  }, []);

  useEffect(() => {
    const handleExpired = (ev: Event) => {
      const detail = (ev as CustomEvent<{ message?: string }>).detail;
      setUser(null);
      setLockNotice(
        detail?.message || 'Vault automatically locked after 15 minutes of inactivity.'
      );
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, handleExpired);
    return () => {
      window.removeEventListener(SESSION_EXPIRED_EVENT, handleExpired);
    };
  }, []);

  useEffect(() => {
    if (!user) return;

    lastActivityRef.current = Date.now();
    let timerId = 0;

    const triggerIdleLock = () => {
      void lockVault('Vault automatically locked after 15 minutes of inactivity.');
    };

    const scheduleTimer = () => {
      window.clearTimeout(timerId);
      const elapsed = Date.now() - lastActivityRef.current;
      const remaining = Math.max(0, inactivityMs - elapsed);
      timerId = window.setTimeout(triggerIdleLock, remaining);
    };

    const recordActivity = () => {
      lastActivityRef.current = Date.now();
      scheduleTimer();
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (Date.now() - lastActivityRef.current >= inactivityMs) {
          triggerIdleLock();
        } else {
          scheduleTimer();
        }
      }
    };

    const events: Array<keyof WindowEventMap> = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'scroll',
    ];
    for (const ev of events) {
      window.addEventListener(ev, recordActivity, { passive: true });
    }
    document.addEventListener('visibilitychange', handleVisibility);
    scheduleTimer();

    return () => {
      window.clearTimeout(timerId);
      for (const ev of events) {
        window.removeEventListener(ev, recordActivity);
      }
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [user, inactivityMs, lockVault]);

  const handleToggleTheme = (explicit?: ThemeMode) => {
    applyTheme(explicit ?? (theme === 'dark' ? 'light' : 'dark'));
  };

  if (bootstrapping) {
    return (
      <>
        <SplashScreen />
        <OfflineIndicator />
      </>
    );
  }

  return (
    <>
      {user ? (
        <Dashboard
          user={user}
          theme={theme}
          onToggleTheme={handleToggleTheme}
          onUserUpdated={(updated) => {
            setUser(updated);
            applyTheme(updated.themePreference);
          }}
          onLogout={() => void lockVault('Vault locked.')}
        />
      ) : (
        <AuthScreen
          theme={theme}
          notice={lockNotice}
          onToggleTheme={() => handleToggleTheme()}
          onAuthenticated={(authedUser, timeoutMs) => {
            setLockNotice(null);
            setInactivityMs(timeoutMs);
            lastActivityRef.current = Date.now();
            setUser(authedUser);
            applyTheme(authedUser.themePreference);
          }}
        />
      )}
      <OfflineIndicator />
    </>
  );
}
