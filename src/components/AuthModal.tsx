import React, { useEffect, useState } from 'react';
import {
  X,
  User,
  Mail,
  Lock,
  ArrowRight,
  ShieldCheck,
  UserPlus,
  LogIn,
  Loader2,
  CheckCircle2,
  AlertCircle,
  Database,
  Zap,
} from 'lucide-react';
import { apiClient, UserProfile } from '../services/apiClient';
import { validateAllowedEmailDomain } from '../utils/emailAllowlist';
import { LegalTermsModal } from './LegalTermsModal';

interface AuthModalProps {
  isOpen: boolean;
  initialMode?: 'register' | 'login';
  onClose: () => void;
  onAuthSuccess: (user: UserProfile) => void;
  onOpenLegal?: (tab?: 'terms' | 'privacy', sectionId?: string) => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  initialMode,
  onClose,
  onAuthSuccess,
  onOpenLegal,
}) => {
  const [hasAccountOnDevice, setHasAccountOnDevice] = useState(() => {
    try {
      return localStorage.getItem('streempulse_has_account') === '1';
    } catch {
      return false;
    }
  });
  const [mode, setMode] = useState<'register' | 'login'>(() => initialMode || (hasAccountOnDevice ? 'login' : 'register'));
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [resetStep, setResetStep] = useState<0 | 1 | 2 | 3>(0);
  const [resetCode, setResetCode] = useState('');
  const [resetPassword, setResetPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');
  const [resendCooldown, setResendCooldown] = useState(0);
  const [localShowLegal, setLocalShowLegal] = useState(false);
  const [localInitialTab, setLocalInitialTab] = useState<'terms' | 'privacy'>('terms');
  const [localInitialSection, setLocalInitialSection] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!isOpen) {
      setResetStep(0);
      setResetCode('');
      setResetPassword('');
      setResetConfirmPassword('');
      setResendCooldown(0);
      setErrorMsg(null);
      setNoticeMsg(null);
      return;
    }

    let hasAccount = false;
    try {
      hasAccount = localStorage.getItem('streempulse_has_account') === '1';
    } catch {}
    setHasAccountOnDevice(hasAccount);
    setMode(initialMode || (hasAccount ? 'login' : 'register'));
    setErrorMsg(null);
    setNoticeMsg(null);
    clearResetFlow();
  }, [isOpen, initialMode]);

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timeout = window.setTimeout(() => setResendCooldown((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => window.clearTimeout(timeout);
  }, [resendCooldown]);

  const clearResetFlow = () => {
    setResetStep(0);
    setResetCode('');
    setResetPassword('');
    setResetConfirmPassword('');
    setResendCooldown(0);
  };

  const handleClose = () => {
    clearResetFlow();
    setErrorMsg(null);
    setNoticeMsg(null);
    onClose();
  };

  const rememberAccountOnDevice = () => {
    try {
      localStorage.setItem('streempulse_has_account', '1');
    } catch {}
    setHasAccountOnDevice(true);
  };

  const handleOpenLegalClick = (tab?: 'terms' | 'privacy', sectionId?: string) => {
    if (onOpenLegal) {
      onOpenLegal(tab, sectionId);
    } else {
      setLocalInitialTab(tab || 'terms');
      setLocalInitialSection(sectionId);
      setLocalShowLegal(true);
    }
  };

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalizedEmail = email.trim().toLowerCase();
    const normalizedFullName = fullName.trim();
    if (!normalizedEmail) {
      setErrorMsg('Please enter an email address.');
      return;
    }
    if (!password) {
      setErrorMsg('Please enter a password.');
      return;
    }
    if (mode === 'register' && !normalizedFullName) {
      setErrorMsg('Please enter your full name.');
      return;
    }

    setIsLoading(true);
    setErrorMsg(null);
    setNoticeMsg(null);

    try {
      let user: UserProfile | null;
      if (mode === 'register') {
        const emailDomainError = validateAllowedEmailDomain(normalizedEmail);
        if (emailDomainError) {
          setErrorMsg(emailDomainError);
          return;
        }
        user = await apiClient.registerUser({
          email: normalizedEmail,
          password,
          full_name: normalizedFullName,
        });
      } else {
        user = await apiClient.loginUser({
          email: normalizedEmail,
          password,
        });
      }

      if (mode === 'register' || user) rememberAccountOnDevice();

      if (!user) {
        setMode('login');
        setPassword('');
        setNoticeMsg('Your account was created. Check your inbox to confirm your email, then sign in.');
        return;
      }

      onAuthSuccess(user);
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || 'Authentication request failed.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSendResetCode = async () => {
    const normalizedEmail = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      setErrorMsg('Please enter a valid email address. / αª╕αªáαª┐αªò αªçαª«αºçαªçαª▓ αªáαª┐αªòαª╛αª¿αª╛ αªªαª┐αª¿αÑñ');
      return;
    }
    if (resendCooldown > 0) {
      setErrorMsg('Please wait before requesting another code. / αªåαª¼αª╛αª░ αªòαºïαªí αªÜαª╛αªçαªñαºç αªòαª┐αª¢αºüαªòαºìαª╖αªú αªàαª¬αºçαªòαºìαª╖αª╛ αªòαª░αºüαª¿αÑñ');
      return;
    }
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const message = await apiClient.sendPasswordResetCode(normalizedEmail);
      setResetStep(2);
      setResendCooldown(60);
      setNoticeMsg(`${message} Check your inbox. / αªçαª«αºçαªçαª▓ αªçαª¿αª¼αªòαºìαª╕ αªªαºçαªûαºüαª¿αÑñ`);
    } catch (error: any) {
      setErrorMsg(error?.message || 'Could not send the code. / αªòαºïαªí αª¬αª╛αªáαª╛αª¿αºï αª»αª╛αª»αª╝αª¿αª┐αÑñ');
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyReset = async () => {
    if (!/^\d{6}$/.test(resetCode)) {
      setErrorMsg('Enter the 6-digit code. / αº¼ αª╕αªéαªûαºìαª»αª╛αª░ αªòαºïαªí αªªαª┐αª¿αÑñ');
      return;
    }
    if (resetPassword.length < 8 || resetPassword !== resetConfirmPassword) {
      setErrorMsg(resetPassword.length < 8 ? 'Password must be at least 8 characters. / αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí αªòαª«αª¬αªòαºìαª╖αºç αº« αªàαªòαºìαª╖αª░αºçαª░ αª╣αªñαºç αª╣αª¼αºçαÑñ' : 'Passwords do not match. / αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí αª«αª┐αª▓αª¢αºç αª¿αª╛αÑñ');
      return;
    }
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const message = await apiClient.verifyPasswordReset(email.trim().toLowerCase(), resetCode, resetPassword);
      setResetStep(3);
      setNoticeMsg(`${message} / αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí αª¬αª░αª┐αª¼αª░αºìαªñαª¿ αª╣αª»αª╝αºçαª¢αºçαÑñ αªÅαªûαª¿ αª╕αª╛αªçαª¿ αªçαª¿ αªòαª░αºüαª¿αÑñ`);
    } catch (error: any) {
      setErrorMsg(error?.message || 'Could not reset your password. / αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí αª¬αª░αª┐αª¼αª░αºìαªñαª¿ αªòαª░αª╛ αª»αª╛αª»αª╝αª¿αª┐αÑñ');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-4">
      <div className="w-full max-w-md rounded-3xl bg-slate-900 border border-slate-800 p-6 sm:p-7 space-y-5 shadow-2xl animate-in fade-in zoom-in-95 duration-150">
        <div className="flex items-center justify-between pb-3 border-b border-slate-800">
          <div className="flex items-center space-x-2.5">
            <div className="w-8 h-8 rounded-xl bg-red-600/10 border border-red-500/20 text-red-500 flex items-center justify-center">
              {mode === 'register' ? <UserPlus className="w-4 h-4" /> : <LogIn className="w-4 h-4" />}
            </div>
            <div>
              <h3 className="text-base font-bold text-white tracking-tight">
                {mode === 'register' ? 'Register New Account' : 'Sign In to StreamPulse'}
              </h3>
              <p className="text-[11px] text-slate-400">
                {mode === 'register'
                  ? 'New accounts default to unpaid/pending subscription status'
                  : 'Access your 24/7 live streaming dashboard'}
              </p>
            </div>
          </div>
          <button
            onClick={handleClose}
            className="text-slate-400 hover:text-white text-sm cursor-pointer"
          >
            Γ£ò
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-red-950/80 border border-red-800 text-red-200 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <button onClick={() => setErrorMsg(null)} className="text-red-400 font-bold ml-2">Γ£ò</button>
          </div>
        )}

        {noticeMsg && (
          <div className="p-3 rounded-xl bg-emerald-950/70 border border-emerald-800 text-emerald-100 text-xs flex items-start space-x-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>{noticeMsg}</span>
          </div>
        )}

        {/* Form */}
        {mode === 'login' && resetStep === 1 ? (
          <div className="space-y-4 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <p className="text-xs text-slate-300">Enter your account email. WeΓÇÖll send a 6-digit reset code if an account exists. / αªåαª¬αª¿αª╛αª░ αªçαª«αºçαªçαª▓ αªªαª┐αª¿αÑñ αªàαºìαª»αª╛αªòαª╛αªëαª¿αºìαªƒ αªÑαª╛αªòαª▓αºç αº¼ αª╕αªéαªûαºìαª»αª╛αª░ αªòαºïαªí αª¬αª╛αªáαª╛αª¿αºï αª╣αª¼αºçαÑñ</p>
            <label className="text-xs font-semibold text-slate-300 block">Email Address / αªçαª«αºçαªçαª▓</label>
            <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="user@example.com" className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
            <button type="button" disabled={isLoading} onClick={() => { void handleSendResetCode(); }} className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center">
              {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Send code / αªòαºïαªí αª¬αª╛αªáαª╛αª¿'}
            </button>
            <button type="button" onClick={() => { clearResetFlow(); setErrorMsg(null); setNoticeMsg(null); }} className="w-full text-xs text-slate-400 hover:text-white">Back to sign in / αª╕αª╛αªçαª¿ αªçαª¿-αªÅ αª½αª┐αª░αºüαª¿</button>
          </div>
        ) : mode === 'login' && resetStep === 2 ? (
          <div className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <p className="text-xs text-slate-300">Enter the code sent to {email}. / {email} αªáαª┐αªòαª╛αª¿αª╛αª»αª╝ αª¬αª╛αªáαª╛αª¿αºï αªòαºïαªí αªªαª┐αª¿αÑñ</p>
            <label className="text-xs font-semibold text-slate-300 block">6-digit email code / αº¼ αª╕αªéαªûαºìαª»αª╛αª░ αªòαºïαªí</label>
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={resetCode} onChange={(event) => setResetCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
            <label className="text-xs font-semibold text-slate-300 block">New password / αª¿αªñαºüαª¿ αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí</label>
            <input type="password" autoComplete="new-password" value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
            <label className="text-xs font-semibold text-slate-300 block">Confirm password / αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí αª¿αª┐αª╢αºìαªÜαª┐αªñ αªòαª░αºüαª¿</label>
            <input type="password" autoComplete="new-password" value={resetConfirmPassword} onChange={(event) => setResetConfirmPassword(event.target.value)} className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
            <div className="flex items-center justify-between">
              <button type="button" disabled={isLoading} onClick={handleVerifyReset} className="text-xs font-semibold text-emerald-300 hover:text-emerald-200">Verify & reset / αª¬αª░αª┐αª¼αª░αºìαªñαª¿ αªòαª░αºüαª¿</button>
              <button type="button" disabled={isLoading || resendCooldown > 0} onClick={() => { void handleSendResetCode(); }} className="text-xs text-slate-400 hover:text-white disabled:opacity-50">{resendCooldown > 0 ? `Resend in ${resendCooldown}s / ${resendCooldown} αª╕αºçαªòαºçαª¿αºìαªí αª¬αª░` : 'Resend code / αªåαª¼αª╛αª░ αª¬αª╛αªáαª╛αª¿'}</button>
            </div>
            <button type="button" disabled={isLoading} onClick={() => { setResetStep(1); setResetCode(''); setResetPassword(''); setResetConfirmPassword(''); setResendCooldown(0); setErrorMsg(null); setNoticeMsg(null); }} className="w-full text-left text-xs text-slate-400 hover:text-white">Back / Change email ┬╖ αªçαª«αºçαªçαª▓ αª¬αª░αª┐αª¼αª░αºìαªñαª¿</button>
          </div>
        ) : mode === 'login' && resetStep === 3 ? (
          <button type="button" onClick={() => { clearResetFlow(); setNoticeMsg(null); setErrorMsg(null); }} className="w-full text-xs font-semibold text-emerald-300">Back to sign in / αª╕αª╛αªçαª¿ αªçαª¿ αªòαª░αºüαª¿</button>
        ) : <form onSubmit={handleSubmit} className="space-y-4">
          {mode === 'register' && (
            <div className="space-y-1">
              <label className="text-xs font-semibold text-slate-300 block">Full Name</label>
              <input
                type="text"
                required
                maxLength={120}
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="e.g. Alex Johnson"
                className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:border-red-500 focus:outline-none"
              />
            </div>
          )}

          <div className="space-y-1">
            <label className="text-xs font-semibold text-slate-300 block">Email Address *</label>
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="user@example.com"
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:border-red-500 focus:outline-none"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="auth-password" className="text-xs font-semibold text-slate-300 block">Password *</label>
            <input
              id="auth-password"
              type="password"
              required
              minLength={mode === 'register' ? 8 : 1}
              maxLength={72}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder={mode === 'register' ? 'At least 8 characters' : 'Enter your password'}
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:border-red-500 focus:outline-none"
            />
          </div>

          {/* Secure Token Authentication Indicator */}
          <div className="p-3 rounded-xl bg-slate-950 border border-slate-800 flex items-center space-x-2.5 text-xs text-slate-300">
            <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
            <div className="leading-snug">
              <span className="font-semibold text-white block">Secure Account Access</span>
              <span className="text-[11px] text-slate-400">Authenticated session management with token verification</span>
            </div>
          </div>

          {/* Legal Compliance Terms Agreement Note */}
          <div className="p-2.5 rounded-xl bg-slate-950/70 border border-slate-800/80 text-[11px] text-slate-400 space-y-1">
            <div className="flex items-start space-x-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
              <div className="leading-relaxed">
                By {mode === 'register' ? 'registering' : 'signing in'}, you agree to StreamPulse&apos;s{' '}
                <button
                  type="button"
                  onClick={() => handleOpenLegalClick('terms')}
                  className="text-red-400 hover:text-red-300 underline font-semibold cursor-pointer"
                >
                  Terms of Service
                </button>
                ,{' '}
                <button
                  type="button"
                  onClick={() => handleOpenLegalClick('privacy')}
                  className="text-red-400 hover:text-red-300 underline font-semibold cursor-pointer"
                >
                  Privacy Policy
                </button>
                , and{' '}
                <button
                  type="button"
                  onClick={() => handleOpenLegalClick('terms', 'aup')}
                  className="text-amber-400 hover:text-amber-300 underline font-semibold cursor-pointer"
                >
                  Acceptable Use Policy (AUP)
                </button>
                .
              </div>
            </div>
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold transition-all duration-300 ease-in-out hover:scale-[1.02] active:scale-[0.98] shadow-md hover:shadow-lg hover:shadow-red-500/20 cursor-pointer flex items-center justify-center space-x-2"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : mode === 'register' ? (
              <>
                <UserPlus className="w-4 h-4" />
                <span>Create Account</span>
              </>
            ) : (
              <>
                <LogIn className="w-4 h-4" />
                <span>Sign In</span>
              </>
            )}
          </button>
        </form>}

        {mode === 'login' && resetStep === 0 && <button type="button" onClick={() => { clearResetFlow(); setErrorMsg(null); setNoticeMsg(null); setResetStep(1); }} className="w-full text-right text-xs text-red-300 hover:text-red-200">Forgot password? / αª¬αª╛αª╕αªôαª»αª╝αª╛αª░αºìαªí αª¡αºüαª▓αºç αªùαºçαª¢αºçαª¿?</button>}

        {/* Toggle between Register & Login */}
        <>
          <div className="text-center pt-2">
            <button
              type="button"
              onClick={() => {
                if (mode === 'login' && resetStep > 0) {
                  clearResetFlow();
                } else {
                  setMode(mode === 'register' ? 'login' : 'register');
                }
                clearResetFlow();
                setErrorMsg(null);
                setNoticeMsg(null);
              }}
              className="text-xs text-slate-400 hover:text-white underline transition-all duration-300 ease-in-out cursor-pointer"
            >
              {mode === 'register'
                ? 'Already have an account? Sign In'
                : resetStep > 0 ? 'Back to Sign In / αª╕αª╛αªçαª¿ αªçαª¿-αªÅ αª½αª┐αª░αºüαª¿' : 'New to StreamPulse? Create Account / Sign Up'}
            </button>
          </div>
        </>
      </div>

      {/* Local Legal Terms Modal Fallback */}
      <LegalTermsModal
        isOpen={localShowLegal}
        onClose={() => setLocalShowLegal(false)}
        initialTab={localInitialTab}
        initialSectionId={localInitialSection}
      />
    </div>
  );
};