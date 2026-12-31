import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import nodemailer from 'nodemailer';
import bcrypt from 'bcryptjs';

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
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

export function createPasswordResetService({ database, admin = database.auth.admin, mailer, fromEmail, now = () => Date.now(), makeCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0') }) {
  if (!database) throw new TypeError('A database client is required.');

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

  async function verifyAndReset({ email, code, password }) {
    const normalizedEmail = normalizeResetEmail(email);
    if (!EMAIL_PATTERN.test(normalizedEmail) || typeof code !== 'string' || !/^\d{6}$/.test(code)
      || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') < 8 || Buffer.byteLength(password, 'utf8') > 72) {
      return { ok: false, status: 400, error: 'Enter a valid email, 6-digit code, and password (8–72 bytes).' };
    }

    const { data: record, error: readError } = await database.from('password_reset_otps')
      .select('email,code_hash,expires_at,attempts').eq('email', normalizedEmail).maybeSingle();
    if (readError) throw readError;
    if (!record || Date.parse(record.expires_at) <= now() || Number(record.attempts) >= MAX_ATTEMPTS) {
      return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
    }

    const supplied = Buffer.from(hashCode(normalizedEmail, code), 'hex');
    const stored = Buffer.from(record.code_hash || '', 'hex');
    const matches = stored.length === supplied.length && timingSafeEqual(stored, supplied);
    const { data: attemptUpdate, error: attemptError } = await database.from('password_reset_otps')
      .update({ attempts: Number(record.attempts) + 1 })
      .eq('email', normalizedEmail).eq('code_hash', record.code_hash).eq('attempts', Number(record.attempts))
      .gt('expires_at', new Date(now()).toISOString()).select('email').maybeSingle();
    if (attemptError) throw attemptError;
    if (!attemptUpdate) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };
    if (!matches) return { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' };

    const { error: consumeError } = await database.from('password_reset_otps')
      .delete().eq('email', normalizedEmail).eq('code_hash', record.code_hash).eq('attempts', Number(record.attempts) + 1);
    if (consumeError) throw consumeError;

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
    return { ok: true };
  }

  return { sendCode, verifyAndReset };
}
