import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const productionServer = fs.readFileSync(path.join(repoRoot, 'backend/server.js'), 'utf8');
const frontendClient = fs.readFileSync(path.join(repoRoot, 'src/services/apiClient.ts'), 'utf8');

test('affiliate promo route uses the deployed creator promo schema and inserts a missing code', () => {
  assert.match(productionServer, /app\.get\('\/api\/v1\/promocodes\/user\/:userId'/);
  assert.match(productionServer, /\.from\('creator_promo_codes'\)[\s\S]*?\.or\(`creator_id\.eq\.\$\{userId\},user_id\.eq\.\$\{userId\}`\)[\s\S]*?\.maybeSingle\(\)/);
  assert.match(productionServer, /discount_percentage:\s*15/);
  assert.match(productionServer, /commission_amount:/);
  assert.match(productionServer, /\.insert\(\{[\s\S]*?creator_id:\s*userId,[\s\S]*?user_id:\s*userId/);
  assert.match(productionServer, /data:\s*promoCode,[\s\S]*?summary:/);
});

test('affiliate withdrawals route returns creator_withdrawals rows or an empty array', () => {
  assert.match(productionServer, /app\.get\('\/api\/v1\/promocodes\/withdrawals\/:userId'/);
  assert.match(productionServer, /\.from\('creator_withdrawals'\)[\s\S]*?\.or\(`creator_id\.eq\.\$\{req\.params\.userId\},user_id\.eq\.\$\{req\.params\.userId\}`\)/);
  assert.match(productionServer, /const withdrawals = Array\.isArray\(data\) \? data : \[\]/);
  assert.match(productionServer, /data: withdrawals, withdrawals/);
});

test('frontend reads matching referral endpoints and normalizes raw Supabase field names', () => {
  assert.match(frontendClient, /\/api\/v1\/promocodes\/user\/\$\{encodeURIComponent\(userId\)\}/);
  assert.match(frontendClient, /\/api\/v1\/promocodes\/withdrawals\/\$\{encodeURIComponent\(userId\)\}/);
  assert.match(frontendClient, /promo\.discount_percent \?\? promo\.discount_percentage/);
  assert.match(frontendClient, /promo\.reward_bdt_per_use \?\? promo\.commission_amount/);
  assert.match(frontendClient, /Array\.isArray\(data\.withdrawals\)/);
});
