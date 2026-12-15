const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { openCatalog } = require('../catalog.cjs');

test('records one sale across retries and validates fractional line totals', () => {
  const catalog = openCatalog(':memory:');
  try {
    const requestId = randomUUID();
    const items = [{ name: 'Cable', code: null, quantity: 1.5, unit: 'metro', cents: 201, totalCents: 302 }];
    assert.deepEqual(catalog.listSales(), []);
    assert.deepEqual(catalog.recordSale(requestId, [{ ...items[0], totalCents: 301 }]), { status: 'invalid' });
    const sale = catalog.recordSale(requestId, items);
    assert.equal(sale.status, 'saved');
    assert.deepEqual(catalog.recordSale(requestId, items), sale);
    assert.deepEqual(catalog.recordSale(requestId, [{ ...items[0], name: 'Otro cable' }]), { status: 'invalid' });
    const summaries = catalog.listSales();
    assert.equal(summaries.length, 1);
    assert.deepEqual({ ...summaries[0], createdAt: undefined }, {
      id: sale.id, createdAt: undefined, totalCents: 302, itemCount: 1, canceledAt: null, paymentMethod: null, cardCharge: null, productSummary: '1.5 Cable',
    });
    assert.ok(Number.isFinite(Date.parse(summaries[0].createdAt)));
    const { cancellationCode } = catalog.getSaleTicket(sale.id);
    assert.match(cancellationCode, /^[A-F0-9]{12}$/);
    assert.equal(catalog.cancelSale(sale.id), null);
    assert.equal(catalog.cancelSale(sale.id, 'wrong'), null);
    assert.equal(catalog.listSales()[0].canceledAt, null);
    const canceledAt = catalog.cancelSale(sale.id, cancellationCode.toLowerCase());
    assert.ok(Number.isFinite(Date.parse(canceledAt)));
    assert.equal(catalog.cancelSale(sale.id, cancellationCode), canceledAt);
    assert.deepEqual(catalog.listSales().map((row) => ({ ...row })), [{ ...summaries[0], canceledAt }]);
    assert.equal(catalog.cancelSale(sale.id + 1, cancellationCode), null);
    const longName = 'Llave ajustable '.repeat(10).trim();
    catalog.recordSale(randomUUID(), [{ ...items[0], name: longName }, { ...items[0], name: 'Silicón' }], null, 'card');
    const { productSummary, paymentMethod } = catalog.listSales()[0];
    assert.equal(paymentMethod, 'card');
    assert.ok(productSummary.startsWith('1.5 Llave ajustable'));
    assert.ok(productSummary.endsWith('…'));
    assert.ok(Array.from(productSummary).length <= 100);
    const transfer = catalog.recordSale(randomUUID(), items, null, 'transfer');
    assert.equal(transfer.status, 'saved');
    assert.equal(catalog.listSales()[0].paymentMethod, 'transfer');
    assert.equal(catalog.getSaleTicket(transfer.id).paymentMethod, 'transfer');
  } finally {
    catalog.close();
  }
});

test('applies the configured card charge and keeps the original charge on retries', () => {
  const catalog = openCatalog(':memory:');
  try {
    const items = [{ name: 'Cable', quantity: 1, cents: 1001, totalCents: 1001 }];
    const settings = { name: 'Mercado Pago', basisPoints: 500, payer: 'business' };
    const requestId = randomUUID();
    assert.equal(catalog.saveCardCharge(settings), true);
    assert.equal(catalog.recordSale(requestId, items, null, 'card').status, 'charge-changed');
    const sale = catalog.recordSale(requestId, items, null, 'card', settings);
    assert.equal(sale.status, 'saved');
    assert.equal(catalog.listSales()[0].totalCents, 951);
    assert.deepEqual(catalog.getSaleTicket(sale.id).cardCharge, { ...settings, cents: 50 });

    const customer = { ...settings, payer: 'customer' };
    assert.equal(catalog.saveCardCharge(customer), true);
    assert.deepEqual(catalog.recordSale(requestId, items, null, 'card', settings), sale);
    assert.equal(catalog.recordSale(randomUUID(), items, null, 'card', customer).status, 'saved');
    assert.equal(catalog.listSales()[0].totalCents, 1051);
    assert.equal(catalog.recordSale(randomUUID(), items, null, 'transfer').status, 'saved');
    assert.equal(catalog.listSales()[0].totalCents, 1001);
  } finally {
    catalog.close();
  }
});
