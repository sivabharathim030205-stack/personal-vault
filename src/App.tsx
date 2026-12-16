import { useCallback, useEffect, useState } from 'react';
import { getCurrentUser, logoutAccount } from './api/client';
import { AuthScreen } from './components/AuthScreen';
import { Dashboard } from './components/Dashboard';
import { OfflineIndicator } from './components/OfflineIndicator';
import { SplashScreen } from './components/SplashScreen';
import type { ThemeMode, User } from './types';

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
    getCurrentUser()
      .then((current) => {
        if (!active) return;
        if (current) {
          setUser(current);
          applyTheme(current.themePreference);
        }
      })
      .finally(() => {
        if (active) setBootstrapping(false);
      });
    return () => {
      active = false;
    };
  }, [applyTheme]);

  const handleToggleTheme = (explicit?: ThemeMode) => {
    applyTheme(explicit ?? (theme === 'dark' ? 'light' : 'dark'));
  };

  const handleLogout = async () => {
    await logoutAccount();
    setUser(null);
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
          onLogout={handleLogout}
        />
      ) : (
        <AuthScreen
          theme={theme}
          onToggleTheme={() => handleToggleTheme()}
          onAuthenticated={(authedUser) => {
            setUser(authedUser);
            applyTheme(authedUser.themePreference);
          }}
        />
      )}
      <OfflineIndicator />
    </>
  );
}
