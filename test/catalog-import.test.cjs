const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openCatalog } = require('../catalog.cjs');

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
