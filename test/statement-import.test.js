import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBankStatement } from '../src/reconciliation.js';

const paypalHeader = 'Date,Time,Name,Type,Status,Currency,Gross,Fee,Net,Transaction ID';

test('PayPal activity uses net, preserves IDs and names, and reports ignored rows', () => {
  const csv = '\uFEFF' + [paypalHeader,
    '11/30/2026,10:00:00,"Customer, Inc.",Express Checkout Payment,Completed,AUD,100.00,-3.20,96.80,TX1',
    '11/30/2026,10:00:00,"Customer, Inc.",Express Checkout Payment,Completed,AUD,100.00,-3.20,96.80,TX1',
    '12/01/2026,10:00:00,Store,Payment,Pending,AUD,-20.00,0.00,-20.00,TX2',
    '12/01/2026,10:00:00,Buyer,Refund,Completed,AUD,-15.00,0.00,-15.00,TX3',
  ].join('\r\n');
  const result = parseBankStatement(csv, { dateFormat: 'MDY', currency: 'AUD' });
  assert.equal(result.source, 'paypal');
  assert.deepEqual(result.transactions.map(t => [t.id, t.date, t.amountCents]), [
    ['TX1', '2026-11-30', 9680], ['TX3', '2026-12-01', -1500],
  ]);
  assert.equal(result.transactions[0].description, 'Customer, Inc. — Express Checkout Payment');
  assert.equal(result.skippedRows.length, 2);
});

test('bank debit/credit exports support separators, multiline quoted descriptions, and currency amounts', () => {
  for (const separator of [',', ';', '\t']) {
    const csv = [
      ['Transaction Date', 'Description', 'Debit', 'Credit'].join(separator),
      ['30/11/2026', '"Shop\nwith ""quotes"""', '"$1,234.50"', ''].join(separator),
      ['01/12/2026', 'Payment', '', '100.00'].join(separator),
    ].join('\r\n');
    const result = parseBankStatement(csv);
    assert.deepEqual(result.transactions.map(t => t.amountCents), [-123450, 10000]);
    assert.equal(result.transactions[0].description, 'Shop\nwith "quotes"');
  }
});

test('date order is selectable and impossible dates and invalid amounts are reported', () => {
  const csv = 'Date,Description,Amount\n02/03/2026,Valid,10.00\n31/02/2026,Invalid,20.00\n03/03/2026,Bad money,unknown';
  assert.equal(parseBankStatement(csv, { dateFormat: 'MDY' }).transactions[0].date, '2026-02-03');
  const parsed = parseBankStatement(csv, { dateFormat: 'DMY' });
  assert.equal(parsed.transactions[0].date, '2026-03-02');
  assert.equal(parsed.skippedRows.length, 2);
});

test('currency mismatches, mixed currencies, conflicting PayPal IDs, and unusable CSVs fail clearly', () => {
  const row = '30/11/2026,10:00:00,Buyer,Payment,Completed,USD,100.00,-3.00,97.00,T1';
  assert.throws(() => parseBankStatement(`${paypalHeader}\n${row}`, { currency: 'AUD' }), /uses AUD/);
  assert.throws(() => parseBankStatement(`${paypalHeader}\n${row}\n${row.replace('USD', 'AUD').replace('T1', 'T2')}`), /multiple currencies/);
  assert.throws(() => parseBankStatement(`${paypalHeader}\n${row}\n${row.replace('97.00', '96.00')}`), /conflicting rows/);
  assert.throws(() => parseBankStatement('Date,Description,Amount\n30/11/2026,X,0'), /No valid/);
  assert.throws(() => parseBankStatement('Date,Description,Amount\n30/11/2026,"unclosed,10'), /unterminated/);
  assert.throws(() => parseBankStatement('Date,Name,Gross\n30/11/2026,X,100', { source: 'paypal' }), /Net column/);
  assert.throws(() => parseBankStatement('Date,Amount\n30/11/2026,100', { source: 'unknown' }), /statement source/);
});

test('bank signed amounts, exact cents, sign inversion, and zero/invalid row reporting', () => {
  const result = parseBankStatement('Date,Description,Amount\n2026-11-30,Withdrawal,(10.05)\n2026-12-01,Deposit,+0.29\n2026-12-02,Zero,0\n2026-12-03,Too many decimals,1.001', { invertSign: true });
  assert.deepEqual(result.transactions.map(t => t.amountCents), [1005, -29]);
  assert.equal(result.skippedRows.length, 2);
});
