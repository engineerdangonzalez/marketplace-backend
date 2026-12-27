const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { openCatalog } = require('../catalog.cjs');

test('lists the coupons saved with a sale after the coupons are deleted', () => {
  const catalog = openCatalog(':memory:');
  try {
    const items = [{ name: 'Cable', quantity: 1, cents: 10000, totalCents: 10000 }];
    assert.equal(catalog.createCoupon('PROMO', 2500, true), 'saved');
    assert.equal(catalog.createCoupon('EXTRA', 1000, true), 'saved');
    const coupons = catalog.listCoupons();
    const sale = catalog.recordSale(randomUUID(), items, null, 'cash', null, coupons);
    assert.equal(sale.status, 'saved');
    for (const { id } of coupons) assert.equal(catalog.deleteCoupon(id), true);
    assert.deepEqual(catalog.listSales()[0].coupons, coupons.map(({ id, code, basisPoints, stackable }) => ({ id, code, basisPoints, stackable })));
  } finally {
    catalog.close();
  }
});

test('scopes a linked coupon to complete kits and keeps its sale history', () => {
  const catalog = openCatalog(':memory:');
  try {
    assert.equal(catalog.importProducts([{ number: 2, product: { code: '001', name: 'Cable', priceCents: 500 } }]).imported, 1);
    const { id: productId } = catalog.listProducts().find(({ code }) => code === '001');
    const kit = catalog.createKit('KIT');
    assert.equal(catalog.addKitProduct(kit.id, productId, 2), true);
    assert.equal(catalog.createCoupon('KITFREE', 10000, false, 1), 'saved');
    const [coupon] = catalog.listCoupons();
    assert.equal(catalog.setKitCoupon(kit.id, coupon.id), true);
    const applied = [{ ...coupon, kitId: kit.id }];
    const item = { name: 'Cable', cents: 500, kitId: kit.id, productId, quantity: 2, totalCents: 1000 };
    const standalone = { name: 'Pluma', cents: 250, quantity: 1, totalCents: 250 };
    assert.equal(catalog.recordSale(randomUUID(), [{ ...item, quantity: 1, totalCents: 500 }], null, null, null, applied).status, 'coupon-changed');
    const key = randomUUID();
    const sale = catalog.recordSale(key, [item, standalone], null, 'cash', null, applied);
    assert.equal(sale.status, 'saved');
    assert.equal(catalog.listSales()[0].totalCents, 250);
    assert.equal(catalog.getSaleTicket(sale.id).items[0].kitId, kit.id);
    assert.equal(catalog.listCoupons()[0].uses, 1);
    assert.equal(catalog.recordSale(randomUUID(), [item], null, null, null, applied).status, 'coupon-exhausted');
    assert.equal(catalog.deleteCoupon(coupon.id), true);
    assert.equal(catalog.listKits()[0].couponId, null);
    assert.deepEqual(catalog.recordSale(key, [item, standalone], null, 'cash', null, applied), sale);
  } finally {
    catalog.close();
  }
});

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
      id: sale.id, createdAt: undefined, totalCents: 302, itemCount: 1, canceledAt: null, paymentMethod: null, cardCharge: null, productSummary: '1.5 Cable', coupons: [], recordedBy: null, commissionCents: null, commissionStatus: null, commissionPaymentMethod: null,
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

test('records mixed payments and applies fees and change to the relevant portions', () => {
  const catalog = openCatalog(':memory:');
  try {
    const items = [{ name: 'Cable', quantity: 1, cents: 1000, totalCents: 1000 }];
    const settings = { name: 'Tarjeta', basisPoints: 500, payer: 'customer' };
    const split = { cash: 300, card: 500, transfer: 200 };
    const requestId = randomUUID();
    catalog.saveCardCharge(settings);
    assert.equal(catalog.recordSale(requestId, items, null, null, settings, [], 299, split).status, 'invalid');
    assert.equal(catalog.recordSale(requestId, items, null, null, settings, [], 500, { ...split, transfer: 199 }).status, 'invalid');
    const sale = catalog.recordSale(requestId, items, null, null, settings, [], 500, split, 'Cajero', 750);
    assert.equal(sale.status, 'saved');
    const summary = catalog.listSales()[0];
    assert.equal(summary.totalCents, 1025);
    assert.deepEqual(summary.splitPayment, split);
    assert.equal(summary.recordedBy, 'Cajero');
    assert.equal(summary.commissionCents, 75);
    assert.equal(summary.commissionStatus, 'waiting');
    assert.equal(catalog.markSaleCommissionPaid(sale.id), false);
    const ticket = catalog.getSaleTicket(sale.id);
    assert.deepEqual(ticket.splitPayment, split);
    assert.equal(ticket.cashReceivedCents, 500);
    assert.equal(ticket.cardCharge.cents, 25);
    assert.deepEqual(catalog.recordSale(requestId, items, null, null, settings, [], 500, split, 'Cajero'), sale);
    assert.equal(catalog.recordSale(requestId, items, null, null, settings, [], 500, split, 'Otro').status, 'invalid');
    assert.equal(catalog.recordSale(requestId, items, null, null, settings, [], 500, { ...split, cash: 350, transfer: 150 }).status, 'invalid');
  } finally {
    catalog.close();
  }
});

test('confirms commissions only after the cancellation window and pays them once', () => {
  const { DatabaseSync } = require('node:sqlite');
  const { mkdtempSync, unlinkSync, rmdirSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'market-commission-'));
  const filename = join(directory, 'sales.sqlite');
  let catalog;
  try {
    catalog = openCatalog(filename);
    const items = [{ name: 'Cable', quantity: 1, cents: 1000, totalCents: 1000 }];
    const sale = () => catalog.recordSale(randomUUID(), items, null, null, null, [], null, null, 'Cajero', 500).id;
    const mature = sale();
    const canceled = sale();
    const waiting = sale();
    const db = new DatabaseSync(filename);
    try {
      const old = new Date(Date.now() - 16 * 86_400_000).toISOString();
      db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(old, mature);
      db.prepare('UPDATE sales SET created_at = ?, canceled_at = ? WHERE id = ?').run(old, old, canceled);
      db.prepare('UPDATE sales SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 15 * 86_400_000).toISOString(), waiting);
    } finally {
      db.close();
    }

    assert.equal(catalog.markSaleCommissionPaid(canceled), false);
    assert.equal(catalog.markSaleCommissionPaid(waiting), false);
    const statuses = new Map(catalog.listSales().map(({ id, commissionStatus }) => [id, commissionStatus]));
    assert.equal(statuses.get(canceled), 'waiting');
    assert.equal(statuses.get(waiting), 'waiting');
    assert.equal(statuses.get(mature), 'confirmed');
    assert.equal(catalog.markSaleCommissionPaid([mature, waiting], 'transfer'), false);
    assert.equal(catalog.markSaleCommissionPaid([mature], 'transfer'), true);
    assert.equal(catalog.listSales().find((sale) => sale.id === mature).commissionPaymentMethod, 'transfer');
    assert.equal(catalog.markSaleCommissionPaid(mature), false);
    assert.equal(catalog.listSales().find(({ id }) => id === mature).commissionStatus, 'paid');
  } finally {
    catalog?.close();
    unlinkSync(filename);
    rmdirSync(directory);
  }
});

test('zero commission amounts have no payable commission', () => {
  const catalog = openCatalog(':memory:');
  try {
    const items = [{ name: 'Cable', quantity: 1, cents: 100, totalCents: 100 }];
    for (const rate of [0, 1]) {
      assert.equal(catalog.recordSale(randomUUID(), items, null, null, null, [], null, null, 'Admin', rate).status, 'saved');
    }
    for (const sale of catalog.listSales()) {
      assert.equal(sale.commissionCents, null);
      assert.equal(sale.commissionStatus, null);
      assert.equal(catalog.markSaleCommissionPaid(sale.id), false);
    }
  } finally {
    catalog.close();
  }
});
