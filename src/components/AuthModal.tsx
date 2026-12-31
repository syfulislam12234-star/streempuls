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
  Eye,
  EyeOff,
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
  initialEmail?: string;
  onClose: () => void;
  onAuthSuccess: (user: UserProfile) => void;
  onOpenLegal?: (tab?: 'terms' | 'privacy', sectionId?: string) => void;
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  initialMode,
  initialEmail,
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
  const [isPasswordVisible, setIsPasswordVisible] = useState(false);
  const [isResetPasswordVisible, setIsResetPasswordVisible] = useState(false);
  const [isResetConfirmPasswordVisible, setIsResetConfirmPasswordVisible] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null);
  const [resetStep, setResetStep] = useState<0 | 1 | 2 | 3>(0);
  const [resetCode, setResetCode] = useState('');
  const [resetToken, setResetToken] = useState('');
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
      setResetToken('');
      setResetPassword('');
      setResetConfirmPassword('');
      setIsPasswordVisible(false);
      setIsResetPasswordVisible(false);
      setIsResetConfirmPasswordVisible(false);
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
    setEmail(initialEmail || '');
    setErrorMsg(null);
    setNoticeMsg(null);
    clearResetFlow();
  }, [isOpen, initialMode, initialEmail]);

  useEffect(() => {
    if (resendCooldown <= 0) return undefined;
    const timeout = window.setTimeout(() => setResendCooldown((seconds) => Math.max(0, seconds - 1)), 1000);
    return () => window.clearTimeout(timeout);
  }, [resendCooldown]);

  useEffect(() => {
    setIsPasswordVisible(false);
    setIsResetPasswordVisible(false);
    setIsResetConfirmPasswordVisible(false);
  }, [mode, resetStep]);

  const clearResetFlow = () => {
    setResetStep(0);
    setResetCode('');
    setResetToken('');
    setResetPassword('');
    setResetConfirmPassword('');
    setIsPasswordVisible(false);
    setIsResetPasswordVisible(false);
    setIsResetConfirmPasswordVisible(false);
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
      setErrorMsg('Please enter a valid email address. / সঠিক ইমেইল ঠিকানা দিন।');
      return;
    }
    if (resendCooldown > 0) {
      setErrorMsg('Please wait before requesting another code. / আবার কোড চাইতে কিছুক্ষণ অপেক্ষা করুন।');
      return;
    }
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const message = await apiClient.sendPasswordResetCode(normalizedEmail);
      setResetCode('');
      setResetPassword('');
      setResetConfirmPassword('');
      setResetToken('');
      setResetStep(2);
      setResendCooldown(60);
      setNoticeMsg(`${message} Check your inbox. / ইমেইল ইনবক্স দেখুন।`);
    } catch (error: any) {
      setErrorMsg(error?.message || 'Could not send the code. / কোড পাঠানো যায়নি।');
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyResetCode = async () => {
    if (!/^\d{6}$/.test(resetCode)) {
      setErrorMsg('Enter the 6-digit code. / ৬ সংখ্যার কোড দিন।');
      return;
    }
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const token = await apiClient.verifyPasswordResetCode(email.trim().toLowerCase(), resetCode);
      setResetToken(token);
      setResetStep(3);
      setNoticeMsg('Code verified. Set your new password. / কোড যাচাই হয়েছে। নতুন পাসওয়ার্ড দিন।');
    } catch (error: any) {
      setErrorMsg(error?.message || 'Could not verify the code. / কোড যাচাই করা যায়নি।');
    } finally {
      setIsLoading(false);
    }
  };

  const handleCompletePasswordReset = async () => {
    if (resetPassword.length < 8 || resetPassword !== resetConfirmPassword) {
      setErrorMsg(resetPassword.length < 8 ? 'Password must be at least 8 characters. / পাসওয়ার্ড কমপক্ষে ৮ অক্ষরের হতে হবে।' : 'Passwords do not match. / পাসওয়ার্ড মিলছে না।');
      return;
    }
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const message = await apiClient.verifyPasswordReset(email.trim().toLowerCase(), resetCode, resetPassword, resetToken);
      setResetStep(0);
      setResetToken('');
      setResetCode('');
      setResetPassword('');
      setResetConfirmPassword('');
      setNoticeMsg(`${message} / পাসওয়ার্ড পরিবর্তন হয়েছে। এখন সাইন ইন করুন।`);
    } catch (error: any) {
      setErrorMsg(error?.message || 'Could not reset your password. / পাসওয়ার্ড পরিবর্তন করা যায়নি।');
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
            ×
          </button>
        </div>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-red-950/80 border border-red-800 text-red-200 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <button onClick={() => setErrorMsg(null)} className="text-red-400 font-bold ml-2">×</button>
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
            <p className="text-xs text-slate-300">Enter your account email. We’ll send a 6-digit reset code if an account exists. / আপনার ইমেইল দিন। অ্যাকাউন্ট থাকলে ৬ সংখ্যার রিসেট কোড পাঠানো হবে।</p>
            <label className="text-xs font-semibold text-slate-300 block">Email Address / ইমেইল ঠিকানা</label>
            <input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="user@example.com" className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
            <button type="button" disabled={isLoading} onClick={() => { void handleSendResetCode(); }} className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold flex items-center justify-center">
              {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Send code / কোড পাঠান'}
            </button>
            <button type="button" onClick={() => { clearResetFlow(); setErrorMsg(null); setNoticeMsg(null); }} className="w-full text-xs text-slate-400 hover:text-white">Back to sign in / সাইন ইন-এ ফিরুন</button>
          </div>
        ) : mode === 'login' && resetStep === 2 ? (
          <div className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={resetCode} onChange={(event) => setResetCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" className="w-full px-3.5 py-2.5 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
            <button type="button" disabled={isLoading} onClick={() => { void handleVerifyResetCode(); }} className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold">Verify</button>
          </div>
        ) : mode === 'login' && resetStep === 3 ? (
          <div className="space-y-3 rounded-xl border border-slate-700 bg-slate-950/60 p-4">
            <label className="text-xs font-semibold text-slate-300 block">New password / নতুন পাসওয়ার্ড</label>
            <div className="relative">
              <input type={isResetPasswordVisible ? 'text' : 'password'} autoComplete="new-password" minLength={8} maxLength={72} value={resetPassword} onChange={(event) => setResetPassword(event.target.value)} className="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
              <button type="button" aria-label={isResetPasswordVisible ? 'Hide password' : 'Show password'} onClick={() => setIsResetPasswordVisible((visible) => !visible)} className="absolute inset-y-0 right-2 flex items-center px-1 text-slate-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 rounded">
                {isResetPasswordVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <label className="text-xs font-semibold text-slate-300 block">Confirm password / পাসওয়ার্ড নিশ্চিত করুন</label>
            <div className="relative">
              <input type={isResetConfirmPasswordVisible ? 'text' : 'password'} autoComplete="new-password" minLength={8} maxLength={72} value={resetConfirmPassword} onChange={(event) => setResetConfirmPassword(event.target.value)} className="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-900 border border-slate-800 text-white text-xs" />
              <button type="button" aria-label={isResetConfirmPasswordVisible ? 'Hide password' : 'Show password'} onClick={() => setIsResetConfirmPasswordVisible((visible) => !visible)} className="absolute inset-y-0 right-2 flex items-center px-1 text-slate-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 rounded">
                {isResetConfirmPasswordVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
            <button type="button" disabled={isLoading || !resetToken} onClick={() => { void handleCompletePasswordReset(); }} className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-50 text-white text-xs font-bold">Reset password / পাসওয়ার্ড পরিবর্তন করুন</button>
            <button type="button" disabled={isLoading} onClick={() => { setResetStep(2); setResetToken(''); setResetPassword(''); setResetConfirmPassword(''); setIsResetPasswordVisible(false); setIsResetConfirmPasswordVisible(false); setErrorMsg(null); setNoticeMsg(null); }} className="w-full text-left text-xs text-slate-400 hover:text-white">Back to code / কোডে ফিরে যান</button>
          </div>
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
            <div className="relative">
              <input
                id="auth-password"
                type={isPasswordVisible ? 'text' : 'password'}
                required
                minLength={mode === 'register' ? 8 : 1}
                maxLength={72}
                autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={mode === 'register' ? 'At least 8 characters' : 'Enter your password'}
                className="w-full px-3.5 py-2.5 pr-10 rounded-xl bg-slate-950 border border-slate-800 text-white text-xs focus:border-red-500 focus:outline-none"
              />
              <button type="button" aria-label={isPasswordVisible ? 'Hide password' : 'Show password'} onClick={() => setIsPasswordVisible((visible) => !visible)} className="absolute inset-y-0 right-2 flex items-center px-1 text-slate-400 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-500 rounded">
                {isPasswordVisible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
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

        {mode === 'login' && resetStep === 0 && <button type="button" onClick={() => { clearResetFlow(); setErrorMsg(null); setNoticeMsg(null); setResetStep(1); }} className="w-full text-right text-xs text-red-300 hover:text-red-200">Forgot password? / পাসওয়ার্ড ভুলে গেছেন?</button>}

        {/* Toggle between Register & Login */}
        {!(mode === 'login' && resetStep === 2) && <>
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
                : resetStep > 0 ? 'Back to Sign In / সাইন ইন-এ ফিরুন' : 'New to StreamPulse? Create Account / Sign Up'}
            </button>
          </div>
        </>}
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