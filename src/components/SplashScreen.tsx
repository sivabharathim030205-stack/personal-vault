import { ShieldCheck } from 'lucide-react';
import React from 'react';

export const SplashScreen: React.FC = () => {
  return (
    <div className="min-h-screen w-full flex flex-col items-center justify-center bg-slate-50 dark:bg-[#090D16] text-slate-900 dark:text-slate-100 px-6">
      <div className="flex flex-col items-center gap-4 animate-vault-in">
        <div className="h-14 w-14 rounded-2xl bg-indigo-600 flex items-center justify-center shadow-lg shadow-indigo-600/20">
          <ShieldCheck className="h-7 w-7 text-white" />
        </div>
        <div className="text-center">
          <p className="font-display text-lg font-semibold tracking-tight">CipherVault</p>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
            Verifying encrypted session...
          </p>
        </div>
      </div>
    </div>
  );
};
