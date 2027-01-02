const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openCatalog } = require('../catalog.cjs');

test('converts a confirmed order once and closes receiving with missing items', () => {
  const catalog = openCatalog(':memory:');
  try {
    const supplier = catalog.saveSupplier('Proveedor', null);
    const { quotation: order } = catalog.saveQuotation('Pedido', null, supplier.id);
    assert.equal(catalog.createPurchase(order.id, '0002344124253').status, 'unconfirmed');
    assert.equal(catalog.addManualQuotationItem(order.id, { name: 'Piezas', quantity: 3, code: 'P1', unit: 'pieza' }), true);
    assert.equal(catalog.addManualQuotationItem(order.id, { name: 'Cajas', quantity: 2, code: 'C1', unit: 'caja' }), true);
    for (const item of catalog.listQuotationItems(order.id)) {
      assert.equal(catalog.setQuotationItemCost(order.id, item.id, 750), true);
      assert.equal(catalog.setQuotationItemReviewed(order.id, item.id, item.quantity, true), true);
    }
    assert.equal(catalog.saveQuotation('Pedido', order.id, undefined, 'confirmed').status, 'saved');
    const created = catalog.createPurchase(order.id, '0002344124253');
    assert.equal(created.status, 'saved');
    assert.deepEqual(catalog.createPurchase(order.id, '0002344124253'), created);
    assert.equal(catalog.saveQuotation('Cambio', order.id, null, 'pending').status, 'linked-purchase');
    assert.equal(catalog.deleteQuotation(order.id), false);
    catalog.saveSupplier('Proveedor renombrado', supplier.id);
    const [purchase] = catalog.listPurchases();
    assert.equal(purchase.supplierName, 'Proveedor');
    assert.equal(purchase.orderNumber, '0002344124253');
    assert.equal(catalog.savePurchaseOrderNumber(created.id, ' oc-2026/01 '), 'saved');
    assert.equal(catalog.listPurchases()[0].orderNumber, 'OC-2026/01');

    const { quotation: secondOrder } = catalog.saveQuotation('Otro pedido', null, null);
    assert.equal(catalog.addManualQuotationItem(secondOrder.id, { name: 'Piezas', quantity: 1, code: 'P2', unit: 'pieza' }), true);
    const [secondItem] = catalog.listQuotationItems(secondOrder.id);
    assert.equal(catalog.setQuotationItemCost(secondOrder.id, secondItem.id, 100), true);
    assert.equal(catalog.setQuotationItemReviewed(secondOrder.id, secondItem.id, 1, true), true);
    const confirmed = catalog.saveQuotation(secondOrder.name, secondOrder.id, null, 'confirmed');
    assert.equal(confirmed.status, 'saved');
    assert.equal(confirmed.quotation.status, 'confirmed');
    assert.equal(confirmed.quotation.supplierId, null);
    assert.equal(catalog.createPurchase(secondOrder.id, '').status, 'invalid-reference');
    assert.equal(catalog.createPurchase(secondOrder.id, 'oc-2026/01').status, 'duplicate-reference');
    const secondPurchase = catalog.createPurchase(confirmed.quotation.id, 'CMP-AB1234');
    assert.equal(secondPurchase.status, 'saved');
    assert.equal(catalog.savePurchaseReceipt(secondPurchase.id, 0, 'received', [3, 2], [125, 50], [{ name: 'Extra', itemCode: 'EX1' }]), 'saved');
    const surplus = catalog.listPurchases().find(({ id }) => id === secondPurchase.id);
    assert.equal(surplus.items[0].quantity, 1);
    assert.equal(surplus.items[0].receivedQuantity, 3);
    assert.equal(surplus.items[1].quantity, 0);
    assert.equal(surplus.items[1].receivedQuantity, 2);
    assert.equal(catalog.recordPurchasePayment(secondPurchase.id, '00000000-0000-4000-8000-000000000003', 475, 'cash'), 'saved');
    assert.equal(catalog.listPurchases().find(({ id }) => id === secondPurchase.id).status, 'paid');
    assert.equal(catalog.savePurchaseOrderNumber(secondPurchase.id, 'Oc-2026/01'), 'duplicate');
    assert.equal(purchase.status, 'pending');
    assert.deepEqual(purchase.items.map(({ quantity, unitCostCents }) => [quantity, unitCostCents]), [[3, 750], [2, 750]]);
    assert.equal(catalog.savePurchaseReceipt(created.id, 0, 'pending', [1, 0], [800, 900]), 'saved');
    assert.equal(catalog.savePurchaseReceipt(created.id, 0, 'received', [2, 0]), 'stale');
    assert.equal(catalog.savePurchaseReceipt(created.id, 1, 'received', [0, 0]), 'invalid');
    assert.equal(catalog.savePurchaseReceipt(created.id, 1, 'received', [2, 0], [-1, 900]), 'invalid');
    assert.equal(catalog.savePurchaseReceipt(created.id, 1, 'received', [2, 0]), 'saved');
    assert.equal(catalog.savePurchaseReceipt(created.id, 2, 'received', [2, 0], [1000, 900]), 'stale');
    assert.deepEqual(catalog.listQuotationItems(order.id).map(({ unitCostCents }) => unitCostCents), [750, 750]);
    const closed = catalog.listPurchases().find(({ id }) => id === created.id);
    assert.equal(closed.status, 'received');
    assert.deepEqual(closed.items.map(({ receivedQuantity }) => receivedQuantity), [2, 0]);
    assert.deepEqual(closed.items.map(({ unitCostCents, invoicedUnitCostCents }) => [unitCostCents, invoicedUnitCostCents]), [[750, 800], [750, 900]]);
    const first = '00000000-0000-4000-8000-000000000001';
    const second = '00000000-0000-4000-8000-000000000002';
    assert.equal(catalog.recordPurchasePayment(created.id, first, 1000, 'cash'), 'saved');
    assert.equal(catalog.recordPurchasePayment(created.id, first, 1000, 'cash'), 'saved');
    assert.equal(catalog.listPurchases().find(({ id }) => id === created.id).status, 'received');
    assert.equal(catalog.recordPurchasePayment(created.id, second, 601, 'transfer'), 'overbalance');
    const evidence = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lWsAAAAASUVORK5CYII=';
    assert.equal(catalog.recordPurchasePayment(created.id, second, 600, 'transfer', 'data:text/html;base64,AAAA'), 'invalid');
    assert.equal(catalog.recordPurchasePayment(created.id, second, 600, 'transfer', evidence), 'saved');
    const paid = catalog.listPurchases().find(({ id }) => id === created.id);
    assert.equal(paid.status, 'paid');
    assert.deepEqual(paid.payments.map(({ amountCents, method }) => [amountCents, method]), [[1000, 'cash'], [600, 'transfer']]);
    assert.deepEqual(paid.payments.map(({ hasEvidence }) => hasEvidence), [0, 1]);
    assert.equal(catalog.getPurchasePaymentEvidence(paid.payments[1].id), evidence);
    assert.equal(catalog.savePurchasePaymentEvidence(paid.payments[0].id, evidence), true);
    assert.equal(catalog.getPurchasePaymentEvidence(paid.payments[0].id), evidence);
    assert.equal(catalog.savePurchasePaymentEvidence(paid.payments[0].id, evidence), false);
  } finally {
    catalog.close();
  }
});

test('manages custom units and preserves live references when renaming', () => {
  const catalog = openCatalog(':memory:');
  try {
    assert.ok(catalog.listUnits().includes('pieza'));
    assert.equal(catalog.saveUnit(' Par '), 'saved');
    assert.equal(catalog.saveUnit('PAR'), 'duplicate');
    assert.equal(catalog.saveProduct({ code: '001', name: 'Guantes', unit: 'par', priceCents: 500 }, null).status, 'saved');
    assert.equal(catalog.deleteUnit('par'), 'in-use');
    assert.equal(catalog.saveUnit('Juego', 'par'), 'saved');
    assert.equal(catalog.listProducts()[0].unit, 'juego');
    assert.equal(catalog.deleteUnit('juego'), 'in-use');
    assert.equal(catalog.saveProduct({ code: '002', name: 'Guantes', unit: 'par', priceCents: 500 }, null).status, 'invalid-unit');
    assert.equal(catalog.deleteUnit('bolsa'), 'deleted');
    assert.ok(!catalog.listUnits().includes('bolsa'));
  } finally {
    catalog.close();
  }
});

test('bulk import preserves omitted product fields when matched by either identifier', () => {
  const catalog = openCatalog(':memory:');
  try {
    const brandId = catalog.listBrands().find(({ name }) => name === 'Truper').id;
    const categoryId = catalog.listCategories().find(({ id }) => id !== 1).id;
    const code = '001';
    const barcode = 'BAR-000000001';
    const saved = catalog.saveProduct({
      code, barcode, barcodeFormat: 'code128', name: 'Llave ajustable', secondaryCode: 'KEY-1',
      description: 'Descripción original', brandId, categoryId, size: '15 pulgadas',
      content: 'Una pieza', unit: 'pieza', stock: 9, priceCents: 1000, buyPriceCents: 800,
      offerPriceCents: 900, offerEnabled: true, offerEndsOn: '2027-01-31',
      photo: 'data:image/png;base64,AAAA',
    }, null);
    assert.equal(saved.status, 'saved');
    const expected = () => {
      const { revision, ...values } = catalog.find(code);
      assert.ok(revision);
      return values;
    };
    const original = expected();

    assert.deepEqual(catalog.importProducts([{ number: 2, product: { code, priceCents: 1200 } }]),
      { imported: 0, updated: 1, errors: [] });
    assert.deepEqual(expected(), { ...original, priceCents: 1200 });

    assert.deepEqual(catalog.importProducts([{ number: 3, product: { barcode, stock: 0 } }]),
      { imported: 0, updated: 1, errors: [] });
    assert.deepEqual(expected(), { ...original, priceCents: 1200, stock: 0 });
  } finally {
    catalog.close();
  }
});

test('bulk import still accepts new rows without a mapped name or code', () => {
  const catalog = openCatalog(':memory:');
  try {
    assert.deepEqual(catalog.importProducts([{ number: 2, product: { priceCents: 1200 } }]),
      { imported: 1, updated: 0, errors: [] });
    const [product] = catalog.listProducts();
    assert.equal(product.name, '');
    assert.equal(product.itemCode, null);
    assert.equal(product.priceCents, 1200);
  } finally {
    catalog.close();
  }
});

test('bulk import creates missing groups, reuses them, and preserves omitted groups', () => {
  const catalog = openCatalog(':memory:');
  try {
    const imported = catalog.importProducts([
      { number: 2, brandName: 'Marca Nueva', categoryName: 'Línea Nueva', product: { code: '001', name: 'Uno' } },
      { number: 3, brandName: ' marca nueva ', categoryName: 'linea nueva', product: { code: '002', name: 'Dos' } },
      { number: 4, product: { code: '003', name: 'Tres' } },
    ]);
    assert.deepEqual(imported, { imported: 3, updated: 0, errors: [] });
    const first = catalog.find('001');
    const second = catalog.find('002');
    const third = catalog.find('003');
    assert.ok(first.brandId > 1 && first.categoryId > 1);
    assert.equal(first.brandId, second.brandId);
    assert.equal(first.categoryId, second.categoryId);
    assert.equal(catalog.listBrands().filter(({ name }) => name === 'Marca Nueva').length, 1);
    assert.equal(catalog.listCategories().filter(({ name }) => name === 'Línea Nueva').length, 1);
    assert.equal(third.brandId, 1);
    assert.equal(third.categoryId, 1);

    assert.deepEqual(catalog.importProducts([
      { number: 2, brandName: 'Marca Alterna', categoryName: 'Categoría Alterna', product: { code: '001' } },
      { number: 3, product: { code: '002', priceCents: 2100 } },
    ]), { imported: 0, updated: 2, errors: [] });
    assert.equal(catalog.find('001').brand, 'Marca Alterna');
    assert.equal(catalog.find('001').category, 'Categoría Alterna');
    assert.equal(catalog.find('002').brandId, first.brandId);
    assert.equal(catalog.find('002').categoryId, first.categoryId);
  } finally {
    catalog.close();
  }
});

test('invalid bulk imports roll back newly created groups', () => {
  const catalog = openCatalog(':memory:');
  try {
    const result = catalog.importProducts([
      { number: 2, brandName: 'Marca temporal', categoryName: 'Categoría temporal', product: { code: '001' } },
      { number: 3, product: { code: '002', stock: -1 } },
    ]);
    assert.equal(result.errors.length, 1);
    assert.equal(catalog.listProducts().length, 0);
    assert.ok(!catalog.listBrands().some(({ name }) => name === 'Marca temporal'));
    assert.ok(!catalog.listCategories().some(({ name }) => name === 'Categoría temporal'));
  } finally {
    catalog.close();
  }
});
