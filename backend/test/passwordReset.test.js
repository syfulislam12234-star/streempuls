import assert from 'node:assert/strict';
import test from 'node:test';
import { createPasswordResetService, createResetMailer } from '../passwordReset.js';

function makeDatabase({ profile = { id: 'user-1' }, authUser = { id: 'user-1', email: 'person@example.com' }, profileUpdateError = null } = {}) {
  const state = { otp: null, profile, profileUpdate: null, otpDeleteCount: 0 };
  const admin = {
    async listUsers() { return { data: { users: authUser ? [authUser] : [] }, error: null }; },
    async updateUserById(id, attributes) { state.authUpdate = { id, attributes }; return { error: null }; },
  };
  const database = {
    auth: { admin },
    from(table) {
      const query = { table, op: 'select', filters: [], payload: null };
      query.select = () => query;
      query.upsert = (payload) => { query.op = 'upsert'; query.payload = payload; return query; };
      query.update = (payload) => { query.op = 'update'; query.payload = payload; return query; };
      query.delete = () => { query.op = 'delete'; return query; };
      query.eq = (field, value) => { query.filters.push([field, value]); return query; };
      query.is = (field, value) => { query.filters.push([`is:${field}`, value]); return query; };
      query.gt = (field, value) => { query.filters.push([`gt:${field}`, value]); return query; };
      query.select = () => query;
      query.maybeSingle = async () => {
        if (table === 'profiles') return { data: state.profile, error: null };
        const matches = state.otp && query.filters.every(([field, value]) => field.startsWith('gt:')
          ? Date.parse(state.otp[field.slice(3)]) > Date.parse(value)
          : field.startsWith('is:')
            ? state.otp[field.slice(3)] === value
          : state.otp[field] === value);
        if (query.op === 'update' && matches) Object.assign(state.otp, query.payload);
        if (query.op === 'delete' && matches) state.otp = null;
        return { data: matches ? (query.op === 'update' ? { email: state.otp.email } : state.otp) : null, error: null };
      };
      query.then = (resolve, reject) => {
        if (query.op === 'upsert') {
          state.otp = { ...query.payload, used_at: null, reset_claim: null };
          return Promise.resolve({ error: null }).then(resolve, reject);
        }
        if (table === 'profiles' && query.op === 'update') {
          state.profileUpdate = query.payload;
          return Promise.resolve({ error: profileUpdateError }).then(resolve, reject);
        }
        if (table === 'password_reset_otps' && query.op === 'update') {
          const matches = state.otp && query.filters.every(([field, value]) => field.startsWith('gt:')
            ? Date.parse(state.otp[field.slice(3)]) > Date.parse(value)
            : field.startsWith('is:')
              ? state.otp[field.slice(3)] === value
              : state.otp[field] === value);
          if (matches) Object.assign(state.otp, query.payload);
          return Promise.resolve({ error: null }).then(resolve, reject);
        }
        if (table === 'password_reset_otps' && query.op === 'delete') {
          state.otpDeleteCount += 1;
          const matches = state.otp && query.filters.every(([field, value]) => state.otp[field] === value);
          if (matches) state.otp = null;
          return Promise.resolve({ error: null }).then(resolve, reject);
        }
        return Promise.resolve({ error: null }).then(resolve, reject);
      };
      return query;
    },
  };
  return { database, state };
}

test('password reset send stores only a hash and sends a 6-digit code through the mailer', async () => {
  const { database, state } = makeDatabase();
  let sent;
  const service = createPasswordResetService({
    database,
    mailer: { async sendMail(message) { sent = message; } },
    fromEmail: 'support@example.com',
    makeCode: () => '012345',
    now: () => 1_700_000_000_000,
  });
  const result = await service.sendCode(' Person@Example.com ');
  assert.deepEqual(result, { valid: true });
  assert.match(state.otp.code_hash, /^[a-f0-9]{64}$/);
  assert.equal(state.otp.attempts, 0);
  assert.equal(Date.parse(state.otp.expires_at) - Date.parse(state.otp.created_at), 600_000);
  assert.match(sent.text, /012345/);
  assert.equal(state.otp.code_hash.includes('012345'), false);
});

test('password reset verification rejects bad OTPs and locks after five attempts', async () => {
  const { database, state } = makeDatabase();
  const service = createPasswordResetService({ database, mailer: { async sendMail() {} }, now: () => 1_700_000_000_000, makeCode: () => '123456' });
  await service.sendCode('person@example.com');
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const result = await service.verifyCode({ email: 'person@example.com', code: '000000' });
    assert.equal(result.ok, false);
  }
  assert.equal(state.otp.attempts, 5);
  assert.equal((await service.verifyCode({ email: 'person@example.com', code: '123456' })).ok, false);
});

test('verify-code returns a short-lived proof without consuming the OTP', async () => {
  const { database, state } = makeDatabase();
  const service = createPasswordResetService({ database, mailer: { async sendMail() {} }, now: () => 1_700_000_000_000, makeCode: () => '123456', resetTokenSecret: 'test-secret' });
  await service.sendCode('person@example.com');
  const verified = await service.verifyCode({ email: 'person@example.com', code: '123456' });
  assert.equal(verified.ok, true);
  assert.equal(typeof verified.resetToken, 'string');
  assert.equal(state.otp.used_at, null);
  assert.equal(state.otp.reset_claim, null);
  assert.equal(state.otp.attempts, 1);
});

test('verify-code rejects invalid, expired, and max-attempt OTP records', async () => {
  let now = 1_700_000_000_000;
  const { database, state } = makeDatabase();
  const service = createPasswordResetService({ database, mailer: { async sendMail() {} }, now: () => now, makeCode: () => '123456', resetTokenSecret: 'test-secret' });
  await service.sendCode('person@example.com');
  assert.equal((await service.verifyCode({ email: 'person@example.com', code: '000000' })).ok, false);
  assert.equal(state.otp.attempts, 1);
  state.otp.attempts = 5;
  assert.equal((await service.verifyCode({ email: 'person@example.com', code: '123456' })).ok, false);
  state.otp.attempts = 0;
  now += 600_001;
  assert.equal((await service.verifyCode({ email: 'person@example.com', code: '123456' })).ok, false);
});

test('valid proof updates Supabase Auth and profile, then marks OTP used and blocks replay', async () => {
  const { database, state } = makeDatabase();
  const service = createPasswordResetService({ database, mailer: { async sendMail() {} }, now: () => 1_700_000_000_000, makeCode: () => '123456', resetTokenSecret: 'test-secret' });
  await service.sendCode('person@example.com');
  const verified = await service.verifyCode({ email: 'person@example.com', code: '123456' });
  assert.equal(state.otp.used_at, null);
  const request = { email: 'person@example.com', code: '123456', password: 'new-secure-password', resetToken: verified.resetToken };
  const result = await service.verifyAndReset(request);
  assert.deepEqual(result, { ok: true });
  assert.equal(state.authUpdate.id, 'user-1');
  assert.equal(state.authUpdate.attributes.password, 'new-secure-password');
  assert.match(state.profileUpdate.password_hash, /^\$2[aby]\$/);
  assert.equal(state.otp.used_at, new Date(1_700_000_000_000).toISOString());
  assert.deepEqual(await service.verifyAndReset(request), { ok: false, status: 400, error: 'The code is invalid or expired. Request a new code.' });
  assert.equal(state.otpDeleteCount, 0);
});

test('verify-reset rejects a missing, forged, or email-mismatched proof', async () => {
  const { database } = makeDatabase();
  const service = createPasswordResetService({ database, mailer: { async sendMail() {} }, makeCode: () => '123456', resetTokenSecret: 'test-secret' });
  await service.sendCode('person@example.com');
  const verified = await service.verifyCode({ email: 'person@example.com', code: '123456' });
  const request = { email: 'person@example.com', code: '123456', password: 'new-secure-password' };
  assert.equal((await service.verifyAndReset({ ...request, resetToken: 'forged' })).ok, false);
  assert.equal((await service.verifyAndReset({ ...request, resetToken: verified.resetToken, email: 'other@example.com' })).ok, false);
});

test('failed password persistence leaves OTP unused and releases its reset claim', async () => {
  const { database, state } = makeDatabase({ profileUpdateError: new Error('profile write failed') });
  const service = createPasswordResetService({ database, mailer: { async sendMail() {} }, makeCode: () => '123456', resetTokenSecret: 'test-secret' });
  await service.sendCode('person@example.com');
  const verified = await service.verifyCode({ email: 'person@example.com', code: '123456' });
  await assert.rejects(service.verifyAndReset({
    email: 'person@example.com',
    code: '123456',
    password: 'new-secure-password',
    resetToken: verified.resetToken,
  }), /profile write failed/);
  assert.equal(state.otp.used_at, null);
  assert.equal(state.otp.reset_claim, null);
});

test('SMTP configuration requires all documented SES settings', () => {
  assert.throws(() => createResetMailer({}), /not configured/);
});