import {
  CheckCircle2,
  Circle,
  Eye,
  EyeOff,
  Lock,
  Moon,
  RefreshCw,
  ShieldCheck,
  Sun,
} from 'lucide-react';
import React, { useCallback, useEffect, useState } from 'react';
import { getAuthStatus, loginAccount, setupVaultPassword } from '../api/client';
import type { ThemeMode, User } from '../types';
import { PWAInstallButton } from './PWAInstallButton';

interface AuthScreenProps {
  theme: ThemeMode;
  notice?: string | null;
  onToggleTheme: () => void;
  onAuthenticated: (user: User, inactivityTimeoutMs: number) => void;
}

export const AuthScreen: React.FC<AuthScreenProps> = ({
  theme,
  notice,
  onToggleTheme,
  onAuthenticated,
}) => {
  const [checkingStatus, setCheckingStatus] = useState(true);
  const [requiresSetup, setRequiresSetup] = useState(false);
  const [connectionWarning, setConnectionWarning] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(notice ?? null);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  useEffect(() => {
    if (notice) {
      setStatusBanner(notice);
    }
  }, [notice]);

  const loadVaultStatus = useCallback(async () => {
    setCheckingStatus(true);
    setConnectionWarning(null);
    try {
      const status = await getAuthStatus();
      setRequiresSetup(Boolean(status.requiresSetup));
    } catch (err) {
      setConnectionWarning(
        err instanceof Error
          ? err.message
          : 'Unable to reach CipherVault API. Please check your configuration and try again.'
      );
    } finally {
      setCheckingStatus(false);
    }
  }, []);

  useEffect(() => {
    void loadVaultStatus();
  }, [loadVaultStatus]);

  const lengthOk = password.length >= 8;
  const upperOk = /[A-Z]/.test(password);
  const lowerOk = /[a-z]/.test(password);
  const numberOrSymbolOk = /[\d\W_]/.test(password);
  const passwordsMatch = password.length > 0 && password === confirmPassword;
  const passwordStrong = lengthOk && upperOk && lowerOk && numberOrSymbolOk;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!password) {
      setError('Please enter your password.');
      return;
    }

    if (requiresSetup) {
      if (!passwordStrong) {
        setError(
          'Password must be at least 8 characters and include uppercase, lowercase, and a number or symbol.'
        );
        return;
      }
      if (password !== confirmPassword) {
        setError('Passwords do not match.');
        return;
      }

      setSubmitting(true);
      try {
        const result = await setupVaultPassword(password, confirmPassword);
        setPassword('');
        setConfirmPassword('');
        setShowPassword(false);
        setShowConfirmPassword(false);
        setRequiresSetup(false);
        setStatusBanner(
          result.message || 'Vault password created. Enter your password to unlock your vault.'
        );
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Unable to set vault password.');
      } finally {
        setSubmitting(false);
      }
      return;
    }

    setSubmitting(true);
    try {
      const session = await loginAccount(password);
      setPassword('');
      setConfirmPassword('');
      setStatusBanner(null);
      onAuthenticated(session.user, session.inactivityTimeoutMs);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Incorrect password. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen w-full grid grid-cols-1 lg:grid-cols-12 bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100">
      {/* Left Editorial Vault Panel */}
      <div className="relative hidden lg:flex lg:col-span-6 flex-col justify-between overflow-hidden bg-slate-950 p-10">
        {!heroImgFailed ? (
          <img
            src="/src/assets/images/vault_security_hero_1797400262514.jpg"
            alt="Architectural private document vault interior"
            referrerPolicy="no-referrer"
            onError={() => setHeroImgFailed(true)}
            className="absolute inset-0 h-full w-full object-cover opacity-80"
          />
        ) : (
          <div
            aria-hidden="true"
            className="absolute inset-0 bg-gradient-to-br from-slate-950 via-indigo-950 to-slate-900"
          />
        )}
        <div
          aria-hidden="true"
          className="absolute inset-0 bg-gradient-to-t from-slate-950 via-slate-950/55 to-slate-950/35"
        />

        <div className="relative z-10 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-md">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <span className="font-display text-lg font-bold tracking-tight text-white">
            CipherVault
          </span>
        </div>

        <div className="relative z-10 max-w-lg space-y-6">
          <h1 className="font-display text-3xl xl:text-4xl font-semibold tracking-tight text-white leading-tight text-balance">
            Your private documents, encrypted before they ever touch storage.
          </h1>
          <p className="text-sm text-slate-300 leading-relaxed">
            Store passports, tax filings, contracts, and medical records inside a private
            single-user archive protected by authenticated encryption.
          </p>

          <dl className="grid grid-cols-3 gap-6 border-t border-white/15 pt-6 text-xs">
            <div>
              <dt className="text-slate-400">Storage Cipher</dt>
              <dd className="mt-1 font-mono font-medium text-white">AES-256-GCM</dd>
            </div>
            <div>
              <dt className="text-slate-400">Password Hash</dt>
              <dd className="mt-1 font-mono font-medium text-white">Bcrypt (12)</dd>
            </div>
            <div>
              <dt className="text-slate-400">Auto-Lock</dt>
              <dd className="mt-1 font-mono font-medium text-white">15 Min Idle</dd>
            </div>
          </dl>
        </div>
      </div>

      {/* Right Single-Password Unlock / First-Time Setup Screen */}
      <div className="lg:col-span-6 flex flex-col justify-between p-6 sm:p-10">
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 lg:hidden">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-600 text-white">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <span className="font-display text-base font-bold tracking-tight">CipherVault</span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <PWAInstallButton />
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
              className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <div className="mx-auto w-full max-w-md py-10">
          <div className="mb-8 text-center sm:text-left">
            <div className="mx-auto sm:mx-0 mb-4 flex h-12 w-12 items-center justify-center rounded-xl bg-indigo-600/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20">
              <Lock className="h-6 w-6" />
            </div>
            <h2 className="font-display text-2xl font-semibold tracking-tight text-slate-900 dark:text-white">
              {requiresSetup ? 'Welcome to CipherVault' : 'CipherVault'}
            </h2>
            <p className="mt-1.5 text-sm text-slate-600 dark:text-slate-400">
              {requiresSetup
                ? 'Set a master password to secure your private personal document vault.'
                : 'Enter your master password to unlock your encrypted vault.'}
            </p>
          </div>

          {connectionWarning && (
            <div
              role="status"
              className="mb-5 flex items-start justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-300"
            >
              <span>{connectionWarning}</span>
              <button
                type="button"
                onClick={() => void loadVaultStatus()}
                className="inline-flex items-center gap-1 shrink-0 font-medium underline hover:opacity-80 cursor-pointer"
              >
                <RefreshCw className="h-3 w-3" />
                Retry
              </button>
            </div>
          )}

          {statusBanner && !error && (
            <div
              role="status"
              className="mb-5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300"
            >
              {statusBanner}
            </div>
          )}

          {error && (
            <div
              role="alert"
              className="mb-5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-700 dark:text-rose-300"
            >
              {error}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label
                htmlFor="vault-password"
                className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
              >
                Password
              </label>
              <div className="relative">
                <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                <input
                  id="vault-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={requiresSetup ? 8 : 1}
                  autoFocus
                  autoComplete={requiresSetup ? 'new-password' : 'current-password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={requiresSetup ? 'Create a strong password' : 'Enter your password'}
                  className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-10 pr-11 py-3 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>
            </div>

            {requiresSetup && (
              <>
                <div>
                  <label
                    htmlFor="vault-password-confirm"
                    className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1.5"
                  >
                    Confirm Password
                  </label>
                  <div className="relative">
                    <Lock className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400" />
                    <input
                      id="vault-password-confirm"
                      type={showConfirmPassword ? 'text' : 'password'}
                      required
                      minLength={8}
                      autoComplete="new-password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                      placeholder="Confirm your password"
                      className="w-full rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 pl-10 pr-11 py-3 text-sm text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20"
                    />
                    <button
                      type="button"
                      onClick={() => setShowConfirmPassword((prev) => !prev)}
                      aria-label={
                        showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                      }
                      title={
                        showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                      }
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                    >
                      {showConfirmPassword ? (
                        <EyeOff className="h-4 w-4" />
                      ) : (
                        <Eye className="h-4 w-4" />
                      )}
                    </button>
                  </div>
                </div>

                <ul className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-100/70 dark:bg-slate-900/60 p-3 space-y-1.5 text-xs">
                  {[
                    { ok: lengthOk, label: 'At least 8 characters' },
                    { ok: upperOk && lowerOk, label: 'Both uppercase and lowercase letters' },
                    { ok: numberOrSymbolOk, label: 'At least one number or symbol' },
                    { ok: passwordsMatch, label: 'Passwords match' },
                  ].map((rule) => (
                    <li
                      key={rule.label}
                      className={`flex items-center gap-2 ${
                        rule.ok
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : 'text-slate-500 dark:text-slate-400'
                      }`}
                    >
                      {rule.ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <Circle className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>{rule.label}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}

            <button
              type="submit"
              disabled={submitting || checkingStatus}
              className="mt-2 w-full rounded-lg bg-indigo-600 px-4 py-3 text-sm font-medium text-white hover:bg-indigo-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-slate-950 disabled:opacity-60 transition-colors cursor-pointer"
            >
              {checkingStatus
                ? 'Checking Vault...'
                : submitting
                ? requiresSetup
                  ? 'Saving Password...'
                  : 'Unlocking Vault...'
                : requiresSetup
                ? 'Set Password'
                : 'Unlock Vault'}
            </button>
          </form>
        </div>

        <p className="text-center text-xs text-slate-500 dark:text-slate-500">
          Single-user private vault. Files are encrypted with AES-256-GCM.
        </p>
      </div>
    </div>
  );
};
