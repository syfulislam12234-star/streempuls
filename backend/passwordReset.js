import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import nodemailer from 'nodemailer';
import bcrypt from 'bcryptjs';

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const RESET_PROOF_TTL_MS = 5 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeResetEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function createResetMailer(env = process.env) {
  const port = Number.parseInt(env.SES_SMTP_PORT || '', 10);
  if (!env.SES_SMTP_HOST || !port || !env.SES_SMTP_USER || !env.SES_SMTP_PASS || !env.SES_FROM_EMAIL) {
    throw new Error('Password reset email is not configured.');
  }
  return nodemailer.createTransport({
    host: env.SES_SMTP_HOST,
    port,
    secure: port === 465,
    auth: { user: env.SES_SMTP_USER, pass: env.SES_SMTP_PASS },
  });
}

function hashCode(email, code) {
  return createHash('sha256').update(`${email}:${code}`).digest('hex');
}

function safeEqualText(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

async function findAuthUserByEmail(admin, email) {
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const users = data?.users || [];
    const found = users.find((candidate) => normalizeResetEmail(candidate.email) === email);
    if (found) return found;
    if (users.length < 1000) return null;
  }
  throw new Error('Supabase Auth user lookup exceeded the supported pagination limit.');
}

export function createPasswordResetService({ database, admin = database.auth.admin, mailer, fromEmail, now = () => Date.now(), makeCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0'), resetTokenSecret = process.env.PASSWORD_RESET_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || randomBytes(32).toString('hex') }) {
  if (!database) throw new TypeError('A database client is required.');

  function signResetProof(email, codeHash, expiresAt) {
    const payload = Buffer.from(JSON.stringify({ email, codeHash, expiresAt })).toString('base64url');
    const signature = createHmac('sha256', resetTokenSecret).update(payload).digest('base64url');
    return `${payload}.${signature}`;
  }

  function verifyResetProof(token, email, codeHash) {
    if (typeof token !== 'string') return false;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return false;
    const expected = createHmac('sha256', resetTokenSecret).update(payload).digest('base64url');
    if (!safeEqualText(signature, expected)) return false;
    try {
      const proof = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      return proof.email === email && proof.codeHash === codeHash
        && Number.isFinite(proof.expiresAt) && proof.expiresAt > now();
    } catch {
      return false;
    }
  }

  async function sendCode(email) {
    const normalizedEmail = normalizeResetEmail(email);
    if (!EMAIL_PATTERN.test(normalizedEmail)) return { valid: false };
    const code = makeCode();
    if (!/^\d{6}$/.test(code)) throw new Error('OTP generator returned an invalid code.');
    const createdAt = new Date(now()).toISOString();
    const { data: profile, error: profileLookupError } = await database.from('profiles').select('id').eq('email', normalizedEmail).maybeSingle();
    if (profileLookupError) throw profileLookupError;
    const authUser = await findAuthUserByEmail(admin, normalizedEmail);
    if (!profile && !authUser) return { valid: true };

    const row = {
      email: normalizedEmail,
      code_hash: hashCode(normalizedEmail, code),
      expires_at: new Date(now() + OTP_TTL_MS).toISOString(),
      attempts: 0,
      created_at: createdAt,
    };

    const { error } = await database.from('password_reset_otps').upsert(row, { onConflict: 'email' });
    if (error) throw error;

    // Always return the same public response. Only known accounts receive mail.
    if (profile || authUser) {
      try {
        if (!mailer) throw new Error('Password reset email is not configured.');
        await mailer.sendMail({
          from: fromEmail,
          to: normalizedEmail,
          subject: 'Your StreamPuls password reset code',
          text: `Your StreamPuls password reset code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
          html: `<p>Your StreamPuls password reset code is <strong>${code}</strong>.</p><p>It expires in 10 minutes. If you did not request this, ignore this email.</p>`,
        });
      } catch (error) {
        console.error('[Password Reset] SES SMTP delivery failed:', error?.message || error);
        const { error: cleanupError } = await database.from('password_reset_otps').delete().eq('email', normalizedEmail).eq('code_hash', row.code_hash);
        if (cleanupError) console.error('[Password Reset] Could not remove an undelivered code:', cleanupError?.message || cleanupError);
        throw error;
      }
    }
    return { valid: true };
  }

  async function readCurrentOtp(normalizedEmail) {
    const { data, error } = await database.from('password_reset_otps')
      .select('email,code_hash,expires_at,attempts,used_at,reset_claim').eq('email', normalizedEmail).maybeSingle();
    if (error) throw error;
    return data;
  }

  async function incrementAttempt(normalizedEmail, record) {
    const { data, error } = await database.from('password_reset_otps')
      .update({ attempts: Number(record.attempts) + 1 })
      .eq('email', normalizedEmail).eq('code_hash', record.code_hash).eq('attempts', Number(record.attempts))
      .is('used_at', null).gt('expires_at', new Date(now()).toISOString()).select('email').maybeSingle();
    if (error) throw error;
    return data;
  }

  async function verifyCode({ email, code }) {
    const normalizedEmail = normalizeResetEmail(email);
    if (!EMAIL_PATTERN.test(normalizedEmail) || typeof code !== 'string' || !/^\d{6}$/.test(code)) {
      return { ok: false, status: 400, error: 'Enter a valid email and 6-digit code.' };
    }
    const record = await readCurrentOtp(normalizedEmail);
    if (!record || record.used_at || Date.parse(record.expires_at) <= now() || Number(record.attempts) >= MAX_ATTEMPTS) {
      return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
    }
    const suppliedHash = hashCode(normalizedEmail, code);
    const matches = safeEqualText(suppliedHash, record.code_hash);
    const attemptUpdate = await incrementAttempt(normalizedEmail, record);
    if (!attemptUpdate || !matches) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
    const resetToken = signResetProof(normalizedEmail, record.code_hash, Math.min(now() + RESET_PROOF_TTL_MS, Date.parse(record.expires_at)));
    return { ok: true, resetToken };
  }

  async function verifyAndReset({ email, code, password, resetToken }) {
    const normalizedEmail = normalizeResetEmail(email);
    if (!EMAIL_PATTERN.test(normalizedEmail) || typeof code !== 'string' || !/^\d{6}$/.test(code)
      || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return { ok: false, status: 400, error: 'Enter a valid email, 6-digit code, and password (8–72 bytes).' };
    }

    const record = await readCurrentOtp(normalizedEmail);
    if (!record || record.used_at || Date.parse(record.expires_at) <= now() || Number(record.attempts) >= MAX_ATTEMPTS
      || !verifyResetProof(resetToken, normalizedEmail, record.code_hash)) {
      return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
    }

    const supplied = Buffer.from(hashCode(normalizedEmail, code), 'hex');
    const stored = Buffer.from(record.code_hash || '', 'hex');
    const matches = stored.length === supplied.length && timingSafeEqual(stored, supplied);
    if (!matches) {
      const attemptUpdate = await incrementAttempt(normalizedEmail, record);
      if (!attemptUpdate) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
      return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
    }

    const claim = randomUUID();
    const { data: claimed, error: claimError } = await database.from('password_reset_otps')
      .update({ reset_claim: claim })
      .eq('email', normalizedEmail).eq('code_hash', record.code_hash).eq('attempts', Number(record.attempts))
      .is('used_at', null).is('reset_claim', null).gt('expires_at', new Date(now()).toISOString())
      .select('email').maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };

    try {
      const { data: profile, error: profileLookupError } = await database.from('profiles').select('id').eq('email', normalizedEmail).maybeSingle();
      if (profileLookupError) throw profileLookupError;
      const authUser = await findAuthUserByEmail(admin, normalizedEmail);
      if (!profile && !authUser) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
      if (authUser) {
        const { error: authUpdateError } = await admin.updateUserById(authUser.id, { password });
        if (authUpdateError) throw authUpdateError;
      }
      // The established StreamPuls login uses public.profiles, so synchronize its hash.
      const passwordHash = await bcrypt.hash(password, 12);
      const { error: profileError } = await database.from('profiles').update({ password_hash: passwordHash, password_salt: null, updated_at: new Date(now()).toISOString() }).eq('id', profile?.id || authUser.id);
      if (profileError) throw profileError;
      const { data: consumed, error: consumeError } = await database.from('password_reset_otps')
        .update({ used_at: new Date(now()).toISOString(), reset_claim: null })
        .eq('email', normalizedEmail).eq('code_hash', record.code_hash).eq('attempts', Number(record.attempts))
        .eq('reset_claim', claim).is('used_at', null).gt('expires_at', new Date(now()).toISOString())
        .select('email').maybeSingle();
      if (consumeError) throw consumeError;
      if (!consumed) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
      return { ok: true };
    } catch (error) {
      const { error: releaseError } = await database.from('password_reset_otps')
        .update({ reset_claim: null }).eq('email', normalizedEmail).eq('reset_claim', claim).is('used_at', null);
      if (releaseError) console.error('[Password Reset] Could not release failed reset claim:', releaseError?.message || releaseError);
      throw error;
    }
  }

  return { sendCode, verifyCode, verifyAndReset };
}
