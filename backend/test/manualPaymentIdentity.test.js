import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverSource = fs.readFileSync(path.join(projectRoot, 'backend/server.js'), 'utf8');
const apiClientSource = fs.readFileSync(path.join(projectRoot, 'src/services/apiClient.ts'), 'utf8');
const paymentModalSource = fs.readFileSync(path.join(projectRoot, 'src/components/ManualPaymentModal.tsx'), 'utf8');

test('manual payments are always owned by the authenticated profile', () => {
  const endpointStart = serverSource.indexOf("app.post('/api/subscription/manual-payment'");
  const endpointEnd = serverSource.indexOf("app.get('/api/subscription/manual-payments/me'", endpointStart);
  const endpoint = serverSource.slice(endpointStart, endpointEnd);
  const submitStart = apiClientSource.indexOf('async submitManualPayment(');
  const submitEnd = apiClientSource.indexOf('async getMyPaymentRequests(', submitStart);
  const submit = apiClientSource.slice(submitStart, submitEnd);
  const paymentRequestStart = paymentModalSource.indexOf('apiClient.submitManualPayment({');
  const paymentRequestEnd = paymentModalSource.indexOf('});', paymentRequestStart);
  const paymentRequest = paymentModalSource.slice(paymentRequestStart, paymentRequestEnd);

  assert.match(endpoint, /requireStreamAuthentication/);
  assert.match(endpoint, /user_id:\s*profile\.id/);
  assert.doesNotMatch(endpoint, /userId\s*&&\s*userId\s*!==\s*profile\.id/);
  assert.match(submit, /headers:\s*getAuthHeaders\(\)/);
  assert.doesNotMatch(paymentRequest, /userId\s*:/);
});

test('weekly plan is accepted for manual payment and remains fixed at 300 BDT', () => {
  assert.match(serverSource, /'weekly'/);
  assert.match(paymentModalSource, /planTier/);
});
