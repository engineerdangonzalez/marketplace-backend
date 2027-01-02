const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { openCatalog } = require('../catalog.cjs');

test('applies customer purchase costs or discounts and saves the customer with the sale', () => {
  const catalog = openCatalog(':memory:');
  try {
    assert.equal(catalog.saveCustomer(null, 'Cliente A', 'cost', 0, true), 'saved');
    assert.equal(catalog.saveCustomer(null, 'Cliente B', 'discount', 1000, true), 'saved');
    assert.equal(catalog.saveProduct({ code: 'C100', name: 'Producto', priceCents: 1000, buyPriceCents: 600, offerPriceCents: 900, offerEnabled: true }, null).status, 'saved');
    assert.equal(catalog.saveProduct({ code: 'C200', name: 'Variable', priceCents: 800, buyPriceCents: 400, variablePrice: true }, null).status, 'saved');
    const [cost, discount] = catalog.listCustomers();
    assert.match(cost.customerNumber, /^CL-\d{6}$/);
    assert.match(discount.customerNumber, /^CL-\d{6}$/);
    assert.notEqual(cost.customerNumber, discount.customerNumber);
    const items = [catalog.find('C100'), catalog.find('C200')].map((product) => ({
      productId: product.id, code: product.code, name: product.name, quantity: 1,
      cents: product.offerPriceCents ?? product.priceCents, totalCents: product.offerPriceCents ?? product.priceCents,
      variablePrice: Boolean(product.variablePrice),
    }));
    assert.deepEqual(catalog.quoteCustomerPrices(cost.id, items), [600, 800]);
    assert.deepEqual(catalog.quoteCustomerPrices(discount.id, items), [900, 800]);
    const priced = [{ ...items[0], baseCents: 900, cents: 600, totalCents: 600 }, items[1]];
    assert.equal(catalog.recordSale(randomUUID(), items, null, 'cash', null, [], null, null, null, 0, null, cost.id).status, 'customer-changed');
    assert.equal(catalog.createCoupon('COSTTEST', 500, false), 'saved');
    const [coupon] = catalog.listCoupons();
    const stackedDiscount = [{ ...items[0], baseCents: 900, cents: 810, totalCents: 810 }, items[1]];
    assert.equal(catalog.recordSale(randomUUID(), stackedDiscount, null, 'cash', null, [], null, null, null, 0, null, discount.id).status, 'customer-changed');
    const regularDiscount = [{ ...items[0], baseCents: 1000, cents: 900, totalCents: 900 }, items[1]];
    assert.equal(catalog.recordSale(randomUUID(), regularDiscount, null, 'cash', null, [coupon], null, null, null, 0, null, discount.id).status, 'customer-changed');
    assert.equal(catalog.recordSale(randomUUID(), priced, null, 'cash', null, [coupon], null, null, null, 0, null, cost.id).status, 'customer-changed');
    const key = randomUUID();
    const sale = catalog.recordSale(key, priced, null, 'cash', null, [], null, null, 'Cajero', 500, null, cost.id);
    assert.equal(sale.status, 'saved');
    assert.equal(catalog.saveCustomer(cost.id, 'Cliente renombrado', 'cost', 0, false), 'saved');
    assert.deepEqual(catalog.recordSale(key, priced, null, 'cash', null, [], null, null, 'Cajero', 500, null, cost.id), sale);
    assert.equal(catalog.listSales()[0].customer.name, 'Cliente A');
    assert.equal(catalog.listCustomers().find(({ id }) => id === cost.id).customerNumber, cost.customerNumber);
    assert.equal(catalog.listSales()[0].totalCents, 1400);
    assert.equal(catalog.listSales()[0].commissionCents, null);
    assert.equal(catalog.listSales()[0].commissionStatus, null);
  } finally {
    catalog.close();
  }
});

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

test('variable-price products ignore offers and both sale and kit coupons', () => {
  const catalog = openCatalog(':memory:');
  try {
    const saved = catalog.saveProduct({
      code: 'COPPER', name: 'Copper', priceCents: 1000, offerPriceCents: 800, offerEnabled: true, variablePrice: true,
    }, null).product;
    assert.equal(saved.variablePrice, 1);
    assert.equal(saved.offerEnabled, 0);
    assert.equal(catalog.saveProduct({ code: 'OTHER', name: 'Other', priceCents: 200 }, null).status, 'saved');
    const products = catalog.listProducts();
    const copper = products.find(({ code }) => code === 'COPPER');
    const eligible = products.find(({ code }) => code === 'OTHER');
    const kit = catalog.createKit('Mixed kit');
    assert.equal(catalog.addKitProduct(kit.id, copper.id, 1), true);
    assert.equal(catalog.addKitProduct(kit.id, eligible.id, 1), true);
    assert.equal(catalog.createCoupon('KIT', 5000, true), 'saved');
    assert.equal(catalog.createCoupon('SALE', 5000, true), 'saved');
    const coupons = catalog.listCoupons();
    const kitCoupon = coupons.find(({ code }) => code === 'KIT');
    assert.equal(catalog.setKitCoupon(kit.id, kitCoupon.id), true);
    const applied = [{ ...kitCoupon, kitId: kit.id }, coupons.find(({ code }) => code === 'SALE')];
    const protectedLine = { name: copper.name, productId: copper.id, kitId: kit.id, quantity: 1, cents: 1000, totalCents: 1000, variablePrice: true };
    const eligibleLine = { name: eligible.name, productId: eligible.id, kitId: kit.id, quantity: 1, cents: 200, totalCents: 200 };
    assert.equal(catalog.recordSale(randomUUID(), [{ ...protectedLine, variablePrice: false }, eligibleLine], null, 'cash', null, applied).status, 'invalid');
    assert.equal(catalog.recordSale(randomUUID(), [{ ...protectedLine, cents: 800, totalCents: 800 }, eligibleLine], null, 'cash', null, applied).status, 'invalid');
    const requestId = randomUUID();
    const sale = catalog.recordSale(requestId, [protectedLine, eligibleLine], null, 'cash', null, applied);
    assert.equal(sale.status, 'saved');
    assert.equal(catalog.listSales()[0].totalCents, 1050);
    assert.equal(catalog.getSaleTicket(sale.id).items[0].variablePrice, true);
    assert.deepEqual(catalog.recordSale(requestId, [protectedLine, eligibleLine], null, 'cash', null, applied), sale);
  } finally {
    catalog.close();
  }
});

test('splits card fees for variable-price products and prorates mixed payment after discounts', () => {
  const catalog = openCatalog(':memory:');
  try {
    assert.equal(catalog.saveProduct({ code: 'COPPER', name: 'Copper', priceCents: 45000, variablePrice: true }, null).status, 'saved');
    const [copper] = catalog.listProducts();
    const settings = { name: 'Cargo por tarjeta', basisPoints: 500, payer: 'business' };
    assert.equal(catalog.saveCardCharge(settings), true);
    assert.equal(catalog.createCoupon('PROMO', 2000, false), 'saved');
    const coupons = catalog.listCoupons();
    const items = [
      { name: copper.name, productId: copper.id, quantity: 1, cents: 45000, totalCents: 45000, variablePrice: true },
      { name: 'Regular', quantity: 1, cents: 58500, totalCents: 58500 },
    ];

    const fullCharge = { ...settings, cents: 4703, customerCents: 2250, businessCents: 2453 };
    const cardSale = catalog.recordSale(randomUUID(), items, null, 'card', fullCharge, coupons);
    assert.equal(cardSale.status, 'saved');
    assert.deepEqual(catalog.getSaleTicket(cardSale.id).cardCharge, fullCharge);

    const split = { cash: 45900, card: 45900, transfer: 0 };
    const mixedCharge = { ...settings, cents: 2351, customerCents: 1125, businessCents: 1226 };
    assert.equal(catalog.recordSale(randomUUID(), items, null, null, { ...mixedCharge, customerCents: 0 }, coupons, 45900, split).status, 'charge-changed');
    const mixedSale = catalog.recordSale(randomUUID(), items, null, null, mixedCharge, coupons, 45900, split);
    assert.equal(mixedSale.status, 'saved');
    const summary = catalog.listSales().find(({ id }) => id === mixedSale.id);
    assert.deepEqual(summary.cardCharge, mixedCharge);
    assert.deepEqual(summary.paymentAmounts, { cash: 45900, card: 47025, transfer: 0 });
    assert.deepEqual(catalog.listSales().find(({ id }) => id === cardSale.id).paymentAmounts, { cash: 0, card: 94050, transfer: 0 });
    assert.equal(summary.totalCents, 90574);

    const assignedItems = [{ ...items[0], paymentMethod: 'cash' }, { ...items[1], paymentMethod: 'card' }];
    const assignedSplit = { cash: 45000, card: 46800, transfer: 0 };
    const assignedCharge = { ...settings, cents: 2340, customerCents: 0, businessCents: 2340 };
    assert.equal(catalog.recordSale(randomUUID(), assignedItems, null, null, assignedCharge, coupons, 45900, split).status, 'invalid');
    const assigned = catalog.recordSale(randomUUID(), assignedItems, null, null, assignedCharge, coupons, 45000, assignedSplit);
    assert.equal(assigned.status, 'saved');
    const assignedTicket = catalog.getSaleTicket(assigned.id);
    assert.deepEqual(assignedTicket.items.map(({ paymentMethod }) => paymentMethod), ['cash', 'card']);
    assert.deepEqual(assignedTicket.cardCharge, assignedCharge);

    const copperOnCard = [{ ...items[0], paymentMethod: 'card' }, { ...items[1], paymentMethod: 'transfer' }];
    const copperCharge = { ...settings, cents: 2363, customerCents: 2250, businessCents: 113 };
    const copperSale = catalog.recordSale(randomUUID(), copperOnCard, null, null, copperCharge, coupons, null, { cash: 0, card: 45000, transfer: 46800 });
    assert.equal(copperSale.status, 'saved');
    assert.deepEqual(catalog.getSaleTicket(copperSale.id).cardCharge, copperCharge);
  } finally {
    catalog.close();
  }
});

test('inherits variable pricing from the linked catalog product', () => {
  const catalog = openCatalog(':memory:');
  try {
    assert.equal(catalog.saveProduct({ code: '46052', name: 'Cable', priceCents: 50000, variablePrice: true }, null).status, 'saved');
    const bulk = catalog.createBulkProduct({
      productCode: '46052', unit: 'metro', unitPriceCents: 1800, barcode: 'BULK-CABLE',
    }).product;
    assert.equal(catalog.findBulkProductByBarcode('BULK-CABLE').variablePrice, 1);
    assert.equal(catalog.listBulkProducts('46052')[0].variablePrice, 1);
    const settings = { name: 'Cargo por tarjeta', basisPoints: 500, payer: 'business' };
    assert.equal(catalog.saveCardCharge(settings), true);
    const items = [
      { name: 'Cable', code: '46052', productId: 'bulk:' + bulk.id, unit: 'metro', quantity: 33, cents: 1800, totalCents: 59400, variablePrice: true },
      { name: 'Otros productos', quantity: 1, cents: 24200, totalCents: 24200 },
    ];
    const charge = { ...settings, cents: 4329, customerCents: 2970, businessCents: 1359 };
    const sale = catalog.recordSale(randomUUID(), items, null, 'card', charge);
    assert.equal(sale.status, 'saved');
    assert.deepEqual(catalog.getSaleTicket(sale.id).cardCharge, charge);
    assert.equal(catalog.saveProduct({ code: '46052', name: 'Cable', variablePrice: false }, '46052').status, 'saved');
    assert.equal(catalog.findBulkProductByBarcode('BULK-CABLE').variablePrice, 0);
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
      id: sale.id, folio: catalog.getSaleTicket(sale.id).cancellationCode, createdAt: undefined, totalCents: 302, itemCount: 1, canceledAt: null, paymentMethod: null, cardCharge: null, productSummary: '1.5 Cable', coupons: [], recordedBy: null, commissionCents: null, commissionStatus: null, commissionPaymentMethod: null,
    });
    assert.ok(Number.isFinite(Date.parse(summaries[0].createdAt)));
    const { cancellationCode } = catalog.getSaleTicket(sale.id);
    assert.match(cancellationCode, /^[A-F0-9]{12}$/);
    assert.equal(catalog.getSaleTicket(sale.id).folio, cancellationCode);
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
    assert.deepEqual(catalog.getSaleTicket(sale.id).cardCharge, { ...settings, cents: 50, customerCents: 0, businessCents: 50 });

    const updated = { ...settings, basisPoints: 600 };
    assert.equal(catalog.saveCardCharge({ ...updated, payer: 'customer' }), true);
    assert.deepEqual({ ...catalog.getCardCharge() }, updated);
    assert.deepEqual(catalog.recordSale(requestId, items, null, 'card', settings), sale);
    assert.equal(catalog.recordSale(randomUUID(), items, null, 'card', updated).status, 'saved');
    assert.equal(catalog.listSales()[0].totalCents, 941);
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
    const settings = { name: 'Tarjeta', basisPoints: 500, payer: 'business' };
    const split = { cash: 300, card: 500, transfer: 200 };
    const requestId = randomUUID();
    catalog.saveCardCharge(settings);
    assert.equal(catalog.recordSale(requestId, items, null, null, settings, [], 299, split).status, 'invalid');
    assert.equal(catalog.recordSale(requestId, items, null, null, settings, [], 500, { ...split, transfer: 199 }).status, 'invalid');
    const sale = catalog.recordSale(requestId, items, null, null, settings, [], 500, split, 'Cajero', 750);
    assert.equal(sale.status, 'saved');
    const summary = catalog.listSales()[0];
    assert.equal(summary.totalCents, 975);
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
    assert.equal(catalog.markSaleCommissionPaid([mature], 'transfer'), false);
    assert.equal(catalog.requestCommissionPayment('Otro', [mature]), false);
    assert.equal(catalog.requestCommissionPayment('Cajero', [mature, waiting]), false);
    assert.equal(catalog.listSales().find(({ id }) => id === mature).commissionRequestedAt, undefined);
    assert.equal(catalog.requestCommissionPayment('Cajero', [canceled]), false);
    assert.equal(catalog.requestCommissionPayment('Cajero', [mature]), true);
    const requestedAt = catalog.listSales().find(({ id }) => id === mature).commissionRequestedAt;
    assert.ok(Number.isFinite(Date.parse(requestedAt)));
    assert.equal(catalog.requestCommissionPayment('Cajero', [mature]), true);
    assert.equal(catalog.listSales().find(({ id }) => id === mature).commissionRequestedAt, requestedAt);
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
