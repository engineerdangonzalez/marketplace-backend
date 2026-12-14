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
      id: sale.id, createdAt: undefined, totalCents: 302, itemCount: 1, canceledAt: null, paymentMethod: null, productSummary: '1.5 Cable',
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
  } finally {
    catalog.close();
  }
});
