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
      id: sale.id, createdAt: undefined, totalCents: 302, itemCount: 1,
    });
    assert.ok(Number.isFinite(Date.parse(summaries[0].createdAt)));
  } finally {
    catalog.close();
  }
});
