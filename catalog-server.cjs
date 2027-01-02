const { createServer } = require('node:http');
const https = require('node:https');
const { timingSafeEqual } = require('node:crypto');
const { mkdirSync, readFileSync, statSync } = require('node:fs');
const path = require('node:path');
const { homedir } = require('node:os');
const { openCatalog } = require('./catalog.cjs');
const catalogOperations = [
  'getBusinessInfo', 'saveBusinessInfo',
  'listBulkProducts', 'findBulkProductByBarcode', 'createBulkProduct', 'updateBulkProduct', 'deleteBulkProduct',
  'find', 'getProductUnitsSold', 'getBarcodeSettings', 'saveBarcodeSettings', 'suggestInternalCode', 'duplicateProduct', 'saveProduct', 'assignBarcode', 'deleteProduct',
  'listQuotationItems', 'setQuotationItemCost', 'addQuotationItem', 'addManualQuotationItem', 'updateManualQuotationItem', 'promoteManualQuotationItem', 'updateQuotationItem', 'deleteQuotationItem', 'setQuotationItemReviewed',
  'listKits', 'findKitByBarcode', 'createKit', 'renameKit', 'setKitCoupon', 'deleteKit', 'listKitProducts', 'addKitProduct', 'addKitBulkProduct', 'saveKitManualProduct', 'updateKitProduct', 'removeKitProduct',
  'listSuppliers', 'saveSupplier', 'deleteSupplier', 'listSupplierProducts', 'importSupplierProducts', 'saveSupplierProduct', 'copyProductPurchasePrice', 'copySupplierPurchasePrices', 'deleteSupplierProduct',
  'listCoupons', 'createCoupon', 'updateCouponLimits', 'deleteCoupon', 'getCardCharge', 'saveCardCharge', 'getPurchaseCostCardRate', 'savePurchaseCostCardRate', 'listSales', 'markSaleCommissionPaid', 'requestCommissionPayment', 'getCommissionPaymentReceipt', 'listCommissionPayments', 'recordSale', 'getSaleTicket', 'cancelSale', 'deleteSale',
  'listQuotations', 'saveQuotation', 'deleteQuotation', 'listCustomers', 'saveCustomer', 'quoteCustomerPrices', 'listPurchases', 'createPurchase', 'savePurchaseReceipt', 'savePurchaseOrderNumber', 'recordPurchasePayment', 'getPurchasePaymentEvidence', 'savePurchasePaymentEvidence',
  'listBrands', 'saveBrand', 'deleteBrand', 'listCategories', 'saveCategory', 'deleteCategory', 'listUnits', 'saveUnit', 'deleteUnit',
  'updateProducts', 'importProducts', 'listProductPhotos', 'listProducts',
];

const maxRequestBytes = 128 * 1024 * 1024;
const operations = new Set(catalogOperations);

function createCatalogServer(catalog, token, tls) {
  if (!/^[a-f0-9]{64}$/i.test(token ?? '')) {
    throw new Error('MARKET_SERVER_TOKEN debe contener 64 caracteres hexadecimales.');
  }
  const authorization = Buffer.from('Bearer ' + token);
  const handle = async (request, response) => {
    function reply(status, body) {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(body));
    }

    if (request.method !== 'POST' || request.url !== '/api/v1/catalog') {
      request.resume();
      return reply(404, { error: 'Ruta no disponible.' });
    }
    const provided = Buffer.from(request.headers.authorization ?? '');
    if (provided.length !== authorization.length || !timingSafeEqual(provided, authorization)) {
      request.resume();
      return reply(401, { error: 'Acceso no autorizado.' });
    }
    if (request.headers['content-type'] !== 'application/json') {
      request.resume();
      return reply(415, { error: 'Se requiere JSON.' });
    }

    let payload;
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        bytes += chunk.length;
        if (bytes > maxRequestBytes) {
          response.setHeader('Connection', 'close');
          return reply(413, { error: 'La solicitud es demasiado grande.' });
        }
        chunks.push(chunk);
      }
      payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return reply(400, { error: 'Solicitud inválida.' });
    }

    const { operation, args } = payload ?? {};
    const maxArgs = operation === 'recordSale' ? 9 : operation === 'savePurchaseReceipt' ? 6 : ['createCoupon', 'recordPurchasePayment', 'saveCustomer'].includes(operation) ? 5 : 4;
    if (!operations.has(operation) || !Array.isArray(args) || args.length > maxArgs) {
      return reply(400, { error: 'Operación inválida.' });
    }
    if (operation === 'saveProduct' && args[1] !== null && !/^[a-f0-9]{64}$/.test(args[2] ?? '')) {
      return reply(400, { error: 'Se requiere la revisión original del producto.' });
    }

    try {
      if (operation === 'requestCommissionPayment') {
        return reply(200, { result: catalog.requestCommissionPayment(request.headers['x-marketplace-user'], args[0]) });
      }
      if (operation === 'recordSale') {
        const username = request.headers['x-marketplace-user'] ?? null;
        if (username !== null && !/^[A-Za-z0-9_.-]{3,40}$/.test(username)) {
          return reply(400, { error: 'Usuario de la venta inválido.' });
        }
        const rate = request.headers['x-marketplace-commission-bps'] ?? '0';
        if (!/^\d{1,5}$/.test(rate) || Number(rate) > 10000) {
          return reply(400, { error: 'Comisión de la venta inválida.' });
        }
        let sellerName = null;
        try { sellerName = decodeURIComponent(request.headers['x-marketplace-seller-name'] ?? '').trim() || null; }
        catch { /* Older or malformed headers fall back to the username. */ }
        const saleArgs = Array.from({ length: 8 }, (_, index) => args[index]);
        return reply(200, { result: catalog.recordSale(...saleArgs, username, Number(rate), sellerName, args[8]) });
      }
      return reply(200, { result: catalog[operation](...args) });
    } catch {
      return reply(500, { error: 'No se pudo completar la operación.' });
    }
  };

  return tls ? https.createServer(tls, handle) : createServer(handle);
}

if (require.main === module) {
  const { MARKET_DB_PATH, MARKET_SERVER_TOKEN: token, MARKET_TLS_CERT: certPath, MARKET_TLS_KEY: keyPath } = process.env;
  const dataDir = process.platform === 'win32' && process.env.APPDATA
    ? path.join(process.env.APPDATA, 'marketplace-lookup')
    : path.join(homedir(), '.marketplace');
  const filename = MARKET_DB_PATH ?? path.join(dataDir, 'products.sqlite');
  const host = process.env.MARKET_BIND_HOST ?? '127.0.0.1';
  const port = Number(process.env.MARKET_PORT ?? 4180);
  if (!filename || !path.isAbsolute(filename)) {
    throw new Error('MARKET_DB_PATH debe ser una ruta absoluta.');
  }
  const database = statSync(filename, { throwIfNoEntry: false });
  if (database && !database.isFile()) {
    throw new Error('MARKET_DB_PATH debe apuntar a un archivo SQLite.');
  }
  if (!/^[a-f0-9]{64}$/i.test(token ?? '')) {
    throw new Error('MARKET_SERVER_TOKEN debe contener 64 caracteres hexadecimales.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('MARKET_PORT inválido.');
  if (Boolean(certPath) !== Boolean(keyPath)) throw new Error('Configura MARKET_TLS_CERT y MARKET_TLS_KEY juntos.');
  const tls = certPath && { cert: readFileSync(certPath), key: readFileSync(keyPath) };
  mkdirSync(path.dirname(filename), { recursive: true });
  const catalog = openCatalog(filename);
  const server = createCatalogServer(catalog, token, tls);
  server.on('error', (error) => { console.error(error.message); process.exitCode = 1; catalog.close(); });
  server.listen(port, host, () => console.log('Catálogo disponible en ' + host + ':' + port));
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close(() => catalog.close()));
  }
}

module.exports = { createCatalogServer };
