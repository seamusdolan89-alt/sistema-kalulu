'use strict';

// Import estatico y no window.SGA_Familia: el modulo que necesita el wizard se
// lo trae solo. Depender del preload de app.js significaba que una pestaña
// abierta desde antes del deploy tuviera el codigo nuevo con el bootstrap
// viejo, y el wizard no se abriera nunca sin decir nada.
import Familia from './familia.js';
import Buscador from './buscador_productos.js?v=4';
import GruposSustitutos from './grupos_sustitutos.js';
import CodigosProveedor from './codigos_proveedor.js';

const ComprasV2 = (() => {

  // ── Helpers ──────────────────────────────────────────────────────────────────
  const ge    = id => document.getElementById(id);
  const fmt$  = n  => window.SGA_Utils.formatCurrency(n);
  const uuid  = () => window.SGA_Utils.generateUUID();
  const nowISO = () => window.SGA_Utils.formatISODate(new Date());
  const todayDate = () => new Date().toISOString().slice(0, 10);
  const db = () => window.SGA_DB;
  const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

  const UNIDADES_COMPRA = ['Unidad', 'Pack', 'Caja', 'Display', 'Kg', 'Lt', 'Bolsa', 'Docena'];

  function formatARS(n) {
    const [intPart, decPart] = Math.abs(n).toFixed(2).split('.');
    const intFormatted = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return '$ ' + intFormatted + ',' + decPart;
  }
  function parseARS(s) {
    // Acepta tanto "," como "." como separador decimal (el numpad puede
    // insertar cualquiera de los dos según el fix de utils.js). Se toma el
    // separador que aparece más a la derecha como el decimal — cualquier
    // separador anterior a ese se asume de miles y se descarta. Así
    // "1.234,56", "1234,56" y "1234.56" se interpretan todos como 1234.56.
    s = String(s).replace(/\$/g, '').trim();
    const lastSep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    if (lastSep === -1) return parseFloat(s) || 0;
    const intPart = s.slice(0, lastSep).replace(/[.,]/g, '');
    const decPart = s.slice(lastSep + 1).replace(/[^\d]/g, '');
    return parseFloat(intPart + '.' + decPart) || 0;
  }

  // ── State ────────────────────────────────────────────────────────────────────
  const state = {
    proveedorId:        null,
    proveedorNombre:    null,
    proveedorSaldo:     0,      // positive = nosotros le debemos | negative = nos deben
    proveedorCreditoDisponible: 0, // adelantos/pagos del proveedor sin imputar a ninguna compra
    aplicarSaldo:       false,
    metodoCarga:        null,   // 'tradicional' | 'foto' — paso 0
    _fotoBase64:        null,   // transient: foto de factura para OCR (sin el prefijo data:)
    _fotoMediaType:     null,
    _confirmandoIdx:    null,   // idx del item que se está confirmando por escaneo (carga por foto)
    condicionPago:      'pendiente',
    condicionCompra:    '',     // Factura A / B / C / Remito / Ticket
    facturaPv:          '',
    numeroFactura:      '',
    fecha:              todayDate(),
    fechaVencimiento:   '',
    totalFactura:       0,
    subtotalNeto:       0,      // solo Factura A
    iva105:             0,
    iva21:              0,
    impInterno:         0,
    percepcionIva:      0,
    percepcionIibb:     0,
    items:              [],     // cart items
    // Ajustes de stock pedidos desde "⋯" en Revisión -- encolados acá porque
    // todavía no existe compraId (se crea recién en commitCompra). Nada se
    // escribe a la base hasta confirmar el ingreso.
    pendingAjustes:     [],
    pausadaId:          null,
    ajustePendienteId:  null,
    sesionActiva:       null,
    currentUser:        null,
    // provider fiscal info (read-only, from DB)
    proveedorCondicionIva:  null,
    proveedorAgRetIva:      0,
    proveedorAgRetIibb:     0,
    // transient UI
    searchResults:        [],
    searchHighlight:      -1,
    searchQuerySaved:     '',   // typed query before arrow navigation
    modoMuestra:          false, // true: el próximo producto elegido en el buscador se agrega como línea de muestra (no se fusiona con una línea existente del mismo producto)
    provResults:          [],
    provHighlight:        -1,
    herenciaSincronizados: [], // products synced via herencia modal during post-compra
    // remito mode
    modoRemito:          false,
    vinculandoRemitoId:  null,
    remitoNumero:        '',
    // edición de una compra ya confirmada (desde Operaciones de Stock)
    editandoCompraId:    null,
    editandoSucursalId:  null,
    // edición de un remito pendiente de factura (solo admin, desde el panel de
    // remitos pendientes). Comparte editandoSucursalId con la de compras: nunca
    // se editan las dos a la vez.
    editandoRemitoId:    null,
  };

  // ── Ajuste de precios pendiente (post-compra) ───────────────────────────────
  // Reemplaza la clave única de localStorage 'compras_resumen_pending': ahora es
  // una fila sincronizable, así se puede ver y retomar desde otra computadora
  // (antes solo se podía "desde Operaciones de Stock" en la MISMA máquina donde
  // se pausó — bug real reportado 22/9/2026, ver CLAUDE.md). Un solo pendiente a
  // la vez por sucursal, igual que el comportamiento anterior.
  //
  // El id es un uuid random, NO determinístico por sucursal: un id fijo
  // reutilizable choca con el borrado-con-marca de siempre (fueEliminado no
  // tiene "undo") — al descartar un pendiente y pausar otro reusando el MISMO
  // id, cualquier compu que ya hubiera visto el borrado del primero ignoraría
  // el segundo para siempre en silencio (el mismo bug real que motivó esta
  // tarea, esta vez en compras_pausadas). state.ajustePendienteId recuerda el
  // id de la fila activa durante la sesión (se completa al leerla con
  // getAjustePendiente) para que un guardado posterior actualice esa fila en
  // vez de crear una nueva.
  function getAjustePendiente() {
    const suc = state.currentUser?.sucursal_id;
    if (!suc) return null;
    const row = db().query(
      `SELECT id, snapshot FROM ajustes_precio_pendientes WHERE sucursal_id = ? ORDER BY updated_at DESC LIMIT 1`,
      [suc]
    )[0];
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.snapshot);
      state.ajustePendienteId = row.id;
      return parsed;
    } catch (e) { return null; }
  }
  function hayAjustePendiente() {
    return !!getAjustePendiente();
  }
  function saveAjustePendiente(payloadObj) {
    if (!state.currentUser) return;
    const suc = state.currentUser.sucursal_id;
    if (!state.ajustePendienteId) {
      // ¿ya había uno (de otra sesión/máquina) para esta sucursal? lo reemplaza
      // -- mismo comportamiento que tenía la clave única de localStorage.
      const existing = db().query(
        `SELECT id FROM ajustes_precio_pendientes WHERE sucursal_id = ?`, [suc]
      );
      for (const row of existing) {
        db().run(`DELETE FROM ajustes_precio_pendientes WHERE id = ?`, [row.id]);
        window.SGA_DB.registrarEliminacion('ajustes_precio_pendientes', row.id);
      }
      state.ajustePendienteId = uuid();
    }
    const ts = nowISO();
    db().run(`
      INSERT OR REPLACE INTO ajustes_precio_pendientes
        (id, sucursal_id, usuario_id, snapshot, created_at, updated_at, sync_status)
      VALUES (?, ?, ?, ?, COALESCE((SELECT created_at FROM ajustes_precio_pendientes WHERE id = ?), ?), ?, 'pending')`,
      [state.ajustePendienteId, suc, state.currentUser.id, JSON.stringify(payloadObj),
       state.ajustePendienteId, ts, ts]
    );
    window.SGA_Sync?.pushPending?.();
  }
  function clearAjustePendiente() {
    const suc = state.currentUser?.sucursal_id;
    const id = state.ajustePendienteId
      || (suc && db().query(`SELECT id FROM ajustes_precio_pendientes WHERE sucursal_id = ?`, [suc])[0]?.id);
    if (!id) return;
    db().run(`DELETE FROM ajustes_precio_pendientes WHERE id = ?`, [id]);
    window.SGA_DB.registrarEliminacion('ajustes_precio_pendientes', id);
    state.ajustePendienteId = null;
    window.SGA_Sync?.pushPending?.();
  }

  // ── DB helpers ───────────────────────────────────────────────────────────────
  // Saldo neto con el proveedor: positivo = le debemos, negativo = a favor.
  // Se calcula igual que en Cuentas Corrientes
  // (cuenta_corriente_proveedores.js), contra las compras, los gastos y los
  // pagos reales, para que las dos pantallas siempre coincidan. No hay ninguna
  // tabla que guarde el saldo: se arma en el momento, asi anular una compra lo
  // corrige solo.
  function getProveedorSaldo(proveedorId) {
    const deuda = db().query(
      `SELECT COALESCE(SUM(total), 0) AS total FROM compras
       WHERE proveedor_id = ? AND COALESCE(estado,'confirmada') != 'anulada'`,
      [proveedorId]
    );
    const pagado = db().query(
      `SELECT COALESCE(SUM(m.monto), 0) AS total
       FROM pagos_proveedores_metodos m
       JOIN pagos_proveedores p ON p.id = m.pago_id
       WHERE p.proveedor_id = ?`,
      [proveedorId]
    );
    return (parseFloat(deuda[0]?.total) || 0) - (parseFloat(pagado[0]?.total) || 0);
  }

  function _creditoDisponibleDePago(pagoId) {
    const totalPago = db().query(
      `SELECT COALESCE(SUM(monto), 0) AS total FROM pagos_proveedores_metodos WHERE pago_id = ?`,
      [pagoId]
    );
    const totalImputado = db().query(
      `SELECT COALESCE(SUM(monto_imputado), 0) AS total FROM imputaciones_pagos WHERE pago_id = ?`,
      [pagoId]
    );
    return (parseFloat(totalPago[0]?.total) || 0) - (parseFloat(totalImputado[0]?.total) || 0);
  }

  // Pagos del proveedor con crédito todavía sin imputar a ninguna compra
  // (ej. un adelanto pagado antes de cargar la factura) — más viejos
  // primero, mismo criterio "oldest-first" que usa el imputado automático
  // de Cuentas Corrientes al registrar un pago.
  function getPagosConCreditoDisponible(proveedorId) {
    const pagos = db().query(
      `SELECT id, fecha FROM pagos_proveedores WHERE proveedor_id = ? ORDER BY fecha ASC, rowid ASC`,
      [proveedorId]
    );
    return pagos
      .map(p => ({ id: p.id, fecha: p.fecha, credito: _creditoDisponibleDePago(p.id) }))
      .filter(p => p.credito > 0.01);
  }

  function getCreditoDisponibleProveedor(proveedorId) {
    return getPagosConCreditoDisponible(proveedorId).reduce((s, p) => s + p.credito, 0);
  }

  function getRemitosCount(proveedorId) {
    const r = db().query(
      `SELECT COUNT(*) AS n FROM remitos WHERE estado='pendiente'${proveedorId ? ' AND proveedor_id=?' : ''}`,
      proveedorId ? [proveedorId] : []
    );
    return parseInt(r[0]?.n) || 0;
  }

  function getSesionActiva(sucursalId) {
    const r = db().query(
      `SELECT id, fecha_apertura FROM sesiones_caja
       WHERE sucursal_id=? AND estado='abierta' LIMIT 1`,
      [sucursalId]
    );
    return r[0] || null;
  }

  // ── Cart math ────────────────────────────────────────────────────────────────
  // Líneas "ajuste" (envío / descuento pronto pago) no son productos: no tienen
  // cantidad/presentación/descuento%, solo un monto fijo con signo según tipo
  // y su propia alícuota de IVA — igual que un producto más a los fines del
  // cálculo de totales e IVA del carrito.
  function isAjuste(item) { return item.tipo === 'envio' || item.tipo === 'descuento'; }

  // Costo a usar para una línea de producto: el "Nuevo Costo" cargado, o el
  // costo actual del producto como respaldo SOLO si Nuevo Costo todavía no
  // es un número válido (recién agregado, sin tipear nada aún). OJO: usar
  // "||" acá sería un bug — un Nuevo Costo de $0 tipeado a propósito (ej.
  // una línea de muestra gratis) es "falsy" en JS y el "||" lo pisaría con
  // el costo real del producto, cobrando la muestra a precio completo.
  function costoUsado(item) {
    const cn = parseFloat(item.costoNuevo);
    return !isNaN(cn) ? cn : (parseFloat(item.costoActual) || 0);
  }

  // Costo unitario REAL: el de lista menos el descuento de la linea. Es lo que
  // de verdad costo reponer una unidad, y por lo tanto el que va a
  // productos.costo y del que salen la variacion y el precio sugerido.
  // costoUsado() sigue devolviendo el de lista, que es el que se guarda en
  // compra_items para que la linea coincida con la factura del proveedor.
  function costoNetoUsado(item) {
    const disc = Math.min(100, Math.max(0, parseFloat(item.descuento) || 0));
    return window.SGA_Utils.roundMoney(costoUsado(item) * (1 - disc / 100));
  }

  // Markup fijo (pedido del usuario, 30/9/2026): un producto con
  // productos.markup_fijo seteado recalcula su precio_venta SOLO, cada vez
  // que una compra confirmada le actualiza el costo — sin pasar por el paso
  // de revisar/aceptar precio sugerido de showSuccessScreen(). Se llama
  // siempre desde el mismo lugar (y en la misma transacción) que ya
  // actualiza productos.costo, tanto en commitCompra() como en
  // commitCompraEdicion(), para no duplicar la condición de "cuándo
  // corresponde tocar el producto" en dos lugares.
  // item: referencia viva dentro de state.items -- las propiedades que se
  // le agregan acá sobreviven al spread {...it} de showSuccessScreen() y
  // llegan hasta la fila de esa pantalla sin tener que volver a consultar
  // la DB (evita el problema de orden: para cuando showSuccessScreen lee
  // productos.precio_venta, este UPDATE ya corrió y lo pisó).
  function aplicarMarkupFijo(item, costoNuevo, ts, compraId = null) {
    const row = db().query('SELECT markup_fijo, precio_venta FROM productos WHERE id=?', [item.productoId])[0];
    if (row?.markup_fijo == null) return;
    const nuevoPrecio = window.SGA_Utils.roundTo10(costoNuevo * (1 + row.markup_fijo / 100));
    // Historial de precios: este cambio sale del markup predeterminado, no de una edicion manual.
    db().conOrigenCambio({ origen: 'markup_fijo', refTipo: 'compras', refId: compraId,
                           detalle: `Markup predeterminado ${row.markup_fijo}%` }, () => db().run(
      `UPDATE productos SET precio_venta=?, ultima_modificacion_precio=?, sync_status='pending', updated_at=? WHERE id=?`,
      [nuevoPrecio, ts, ts, item.productoId]
    ));
    item.markupFijo      = row.markup_fijo;
    item.markupPvAntes   = parseFloat(row.precio_venta) || 0;
    item.markupPvNuevo   = nuevoPrecio;
    item.markupAutoShown = true;
  }

  // Markup del PROVEEDOR actual (pedido del usuario, 18/11/2026): la pantalla
  // de Ajuste de Precios sugería el precio nuevo a partir de "cuánto subió el
  // costo", pero eso no dice nada de si el markup resultante es bueno -- solo
  // preserva el que ya tenía, sea sano o no. En vez de inventar un rango fijo
  // (que no tiene sentido igual para todos los proveedores), se arma una
  // distribución con el markup REAL de los productos que este proveedor te
  // vendió en los últimos 60 días: un producto que no le comprás hace meses
  // no dice nada de la política de precios vigente con ESE proveedor.
  // Devuelve null si hay muy pocos datos (<3) para que comparar sea honesto.
  const MARKUP_DIST_DIAS = 60;
  const MARKUP_DIST_MIN_N = 3;

  function getDistribucionMarkupProveedor(proveedorId, excluirCompraId = null) {
    if (!proveedorId) return null;
    const desde = new Date(Date.now() - MARKUP_DIST_DIAS * 86400000).toISOString().slice(0, 10);
    // Excluye la compra que se está ajustando AHORA: a esta altura
    // (commitCompra ya corrió) productos.costo de sus líneas ya es el nuevo,
    // pero productos.precio_venta todavía es el VIEJO -- a la espera de lo
    // que se decida en esta misma pantalla. Sin excluirla, la distribución
    // de este mismo proveedor se ensuciaría con ese desfasaje transitorio,
    // circular con lo que se está por clasificar.
    const rows = db().query(
      `SELECT DISTINCT p.id, p.precio_venta, p.costo
       FROM productos p
       JOIN compra_items ci ON ci.producto_id = p.id
       JOIN compras c ON c.id = ci.compra_id
       WHERE c.proveedor_id = ? AND c.fecha >= ?
         AND COALESCE(c.estado,'confirmada') != 'anulada'
         AND c.id != ?
         AND p.costo > 0 AND p.precio_venta > 0`,
      [proveedorId, desde, excluirCompraId || '']
    );
    const markups = rows.map(r => ((parseFloat(r.precio_venta) / parseFloat(r.costo)) - 1) * 100)
                         .sort((a, b) => a - b);
    if (markups.length < MARKUP_DIST_MIN_N) return null;
    // Percentil con interpolación lineal (nearest-rank daría saltos feos con n chico).
    const percentil = p => {
      const idx = (markups.length - 1) * p;
      const lo = Math.floor(idx), hi = Math.ceil(idx);
      return lo === hi ? markups[lo] : markups[lo] + (markups[hi] - markups[lo]) * (idx - lo);
    };
    return { n: markups.length, p33: percentil(0.33), p66: percentil(0.66) };
  }

  // bajo/normal/alto según en qué tercio de la distribución del proveedor cae.
  // null si no hay distribución (sin base) o el markup no se pudo calcular.
  function clasificarMarkup(markupPct, dist) {
    if (dist == null || markupPct == null || isNaN(markupPct)) return null;
    if (markupPct < dist.p33) return 'bajo';
    if (markupPct > dist.p66) return 'alto';
    return 'normal';
  }

  const MARKUP_BADGE_COLOR = { bajo: '#c62828', normal: '#2e7d32', alto: '#e65100' };

  // Devuelve el HTML del badge de markup (color según distribución del
  // proveedor) para usar tanto en el render inicial como en las actualizaciones
  // en vivo (ver updateMarkupBadge en showSuccessScreen).
  function markupBadgeHtml(markupPct, dist, idx = null) {
    if (markupPct == null || isNaN(markupPct)) return '';
    const clase = clasificarMarkup(markupPct, dist);
    const color = clase ? MARKUP_BADGE_COLOR[clase] : '#8090a0';
    const title = dist
      ? `Markup ${clase} frente a lo que le compraste a este proveedor en los últimos ${MARKUP_DIST_DIAS} días (n=${dist.n})`
      : 'Sin suficientes compras recientes de este proveedor para comparar';
    const idxAttr = idx != null ? ` data-idx="${idx}"` : '';
    return `<div class="cv2-post-markup-badge"${idxAttr} style="color:${color}" title="${esc(title)}">${markupPct.toFixed(1)}%</div>`;
  }

  function itemGross(item) {
    if (isAjuste(item)) {
      const m = Math.abs(parseFloat(item.monto) || 0);
      return item.tipo === 'descuento' ? -m : m;
    }
    return (parseFloat(item.cantidad)   || 0)
         * (parseFloat(item.udsPaquete) || 1)
         * costoUsado(item);
  }

  // subtotal = gross × (1 - descuento%) — los ajustes no tienen descuento% propio
  function itemSubtotal(item) {
    const gross = itemGross(item);
    if (isAjuste(item)) return gross;
    const disc  = Math.min(100, Math.max(0, parseFloat(item.descuento) || 0));
    return gross * (1 - disc / 100);
  }


  function calcDescuentoTotal() {
    return state.items.reduce((s, it) => s + (itemGross(it) - itemSubtotal(it)), 0);
  }

  function calcTotal() {
    return state.items.reduce((s, it) => s + itemSubtotal(it), 0);
  }

  // Los proveedores facturan el Impuesto Interno de dos formas, y las dos son
  // correctas (se detecta solo, comparando contra el "Subtotal Neto"):
  //  - INCLUIDO en el precio de cada línea (Oslé, 29/9/2026): el carrito supera
  //    al Neto justo por el interno.
  //  - APARTE (La Serenísima, 26/11/2026): el carrito coincide con el Neto y el
  //    interno se suma abajo, con las percepciones. Restarlo siempre marcaba
  //    "≠ carrito" en falso.
  // Si no coincide ninguna (carga incompleta o con un error) se asume "aparte".
  function internoIncluidoEnCostos() {
    const interno = parseFloat(state.impInterno) || 0;
    if (!isFacturaA() || interno <= 0 || !(state.subtotalNeto > 0)) return false;
    const carrito = calcTotal();
    const difAparte   = Math.abs(state.subtotalNeto - carrito);
    const difIncluido = Math.abs(state.subtotalNeto - (carrito - interno));
    return difIncluido <= TOLERANCIA_CONTROL && difIncluido < difAparte;
  }

  // Carrito llevado a lo que la cabecera llama "Subtotal Neto" — SOLO para el
  // control. El costo de cada línea se carga tal cual lo imprime el proveedor.
  function calcNetoParaControl() {
    return calcTotal() - (internoIncluidoEnCostos() ? parseFloat(state.impInterno) : 0);
  }

  // Importes de la cabecera que se pagan pero no salen de ningún renglón del
  // carrito: percepciones y, si no vino dentro de los precios, el interno.
  function calcOtrosImpuestos() {
    const vacio = { interno: 0, percIva: 0, percIibb: 0, total: 0 };
    if (!isFacturaA() || !state.items.length) return vacio;
    const interno  = internoIncluidoEnCostos() ? 0 : (parseFloat(state.impInterno) || 0);
    const percIva  = parseFloat(state.percepcionIva)  || 0;
    const percIibb = parseFloat(state.percepcionIibb) || 0;
    return { interno, percIva, percIibb, total: interno + percIva + percIibb };
  }

  // Monto real de la factura, CON impuestos incluidos. En Factura A el costo
  // de cada línea se carga neto de IVA (el IVA se agrega aparte en la
  // cabecera) — calcTotal() solo suma ese subtotal de productos, nunca lo que
  // hay que pagarle al proveedor. Esta es la función a usar en cualquier lugar
  // que muestre o registre "cuánto se debe/pagó" (cuenta corriente de
  // proveedores, caja, compras.total, "A pagar" en pantalla).
  //
  // Para el chequeo de que lo cargado coincide con la factura va calcTotal() a
  // secas: ahí NO entra el saldo del proveedor. Existía una calcNeto() que le
  // restaba el adelanto y se usaba justo para eso; se eliminó porque mezclaba
  // dos cosas independientes y hacía desaparecer el control cuando un adelanto
  // cubría la compra.
  // Diferencia maxima que se acepta entre el carrito y los importes de la
  // cabecera antes de marcar "≠ carrito". Los costos se cargan redondeados a 2
  // decimales, asi que una factura de varios items acumula unos centavos de
  // deriva: con la tolerancia en $0,01 saltaba la alarma en compras que estaban
  // perfectas, y un aviso que salta siempre se deja de mirar.
  const TOLERANCIA_CONTROL = 10;

  /**
   * Lo que suma el carrito, que es lo que crece al cargar productos.
   *
   * Distinto de calcMontoFactura(), que devuelve el total DECLARADO en la
   * cabecera. En Factura A los costos se cargan sin IVA, asi que hay que
   * sumarselo (y tambien los otros impuestos de la cabecera) para poder
   * compararlo contra el total de la factura impresa; en B y C el costo ya
   * viene con todo adentro.
   */
  function calcTotalCarrito() {
    const neto = calcTotal();
    if (!isFacturaA()) return neto;
    return neto + calcIvaCalc('10.5') + calcIvaCalc('21') + calcOtrosImpuestos().total;
  }

  function calcMontoFactura() {
    return state.totalFactura > 0 ? state.totalFactura : calcTotal();
  }

  function calcSaldoAplicado() {
    if (!state.aplicarSaldo || state.proveedorCreditoDisponible <= 0.01) return 0;
    return Math.min(state.proveedorCreditoDisponible, calcMontoFactura());
  }

  function calcMontoAdeudado() {
    return Math.max(0, calcMontoFactura() - calcSaldoAplicado());
  }

  // Suma de IVA calculado a partir de los items del carrito para una alícuota dada ('10.5' | '21')
  function calcIvaCalc(rate) {
    return state.items
      .filter(it => it.iva === rate)
      .reduce((s, it) => s + itemSubtotal(it) * (parseFloat(rate) / 100), 0);
  }

  // ── Cabecera helpers ────────────────────────────────────────────────────────
  function isFacturaA() { return state.condicionCompra === 'Factura A'; }

  function renderFiscalBadges() {
    const el = ge('cv2-fiscal-badges');
    if (!el) return;
    if (!state.proveedorId) { el.style.display = 'none'; el.innerHTML = ''; return; }
    const badges = [];
    if (state.proveedorCondicionIva) {
      badges.push(`<span class="cv2-fiscal-badge cv2-fiscal-badge-iva">${esc(state.proveedorCondicionIva)}</span>`);
    }
    if (state.proveedorAgRetIva)  badges.push(`<span class="cv2-fiscal-badge cv2-fiscal-badge-ret">Ag. Ret. IVA</span>`);
    if (state.proveedorAgRetIibb) badges.push(`<span class="cv2-fiscal-badge cv2-fiscal-badge-ret">Ag. Ret. IIBB</span>`);
    el.innerHTML = badges.join('');
    el.style.display = badges.length ? 'flex' : 'none';
  }

  function toggleModoRemito() {
    state.modoRemito = !state.modoRemito;
    if (state.modoRemito) {
      // reset factura fields
      state.condicionCompra = '';
      state.facturaPv = '';
      state.numeroFactura = '';
      state.totalFactura = 0;
      const sel = ge('cv2-condicion-compra');
      if (sel) sel.value = '';
    }
    const btn = ge('cv2-btn-sin-factura');
    if (btn) {
      btn.classList.toggle('active', state.modoRemito);
      btn.setAttribute('aria-checked', state.modoRemito ? 'true' : 'false');
    }
    actualizarBtnPausar();
    renderCabeceraFields();
  }

  function updateRemitoBadge() {
    const badge = ge('cv2-remitos-badge');
    if (!badge) return;
    const n = getRemitosCount(null);
    badge.textContent = n;
    badge.style.display = n > 0 ? 'block' : 'none';
  }

  function renderCabeceraFields() {
    const remito    = state.modoRemito;
    const isA       = isFacturaA();
    const hasCond   = !!state.condicionCompra;
    const fiscalFld = ge('cv2-cab-fiscal-fields');
    const totalWrap = ge('cv2-fiscal-total-wrap');
    const hint      = ge('cv2-cab-hint-text');
    const totalInp  = ge('cv2-total-factura');

    // Envío/descuento son ajustes de facturación — no aplican a un remito
    // (solo trackea mercadería recibida, sin precios ni total a reconciliar).
    // Muestra tampoco: existe para no pisar el costo del producto, y un
    // remito no muestra ni toca costos.
    const envioBtn   = ge('cv2-btn-add-envio');
    const descBtn    = ge('cv2-btn-add-descuento');
    const muestraBtn = ge('cv2-btn-add-muestra');
    if (envioBtn)   envioBtn.style.display   = remito ? 'none' : '';
    if (descBtn)    descBtn.style.display    = remito ? 'none' : '';
    if (muestraBtn) muestraBtn.style.display = remito ? 'none' : '';

    // toggle between normal and remito field panels
    const camposFactura = ge('cv2-campos-factura');
    const camposRemito  = ge('cv2-campos-remito');
    if (camposFactura) camposFactura.style.display = remito ? 'none' : '';
    if (camposRemito)  camposRemito.style.display  = remito ? ''     : 'none';

    if (!remito) {
      if (hint)      hint.style.display      = hasCond ? 'none'  : 'block';
      if (fiscalFld) fiscalFld.style.display = isA     ? 'flex'  : 'none';
      if (totalWrap) totalWrap.style.display = hasCond ? 'flex'  : 'none';

      if (totalInp) {
        totalInp.readOnly         = isA;
        totalInp.style.background = isA ? '#dce8f9' : '';
        totalInp.style.cursor     = isA ? 'default' : '';
      }
    } else {
      if (hint)      hint.style.display      = 'none';
      if (fiscalFld) fiscalFld.style.display = 'none';
      if (totalWrap) totalWrap.style.display = 'none';
    }
  }

  function updateTotalFactura() {
    if (!isFacturaA()) return;
    const total = state.subtotalNeto + state.iva105 + state.iva21
                + state.impInterno + state.percepcionIva + state.percepcionIibb;
    state.totalFactura = total;
    const inp = ge('cv2-total-factura');
    if (inp) inp.value = total > 0 ? formatARS(total) : '';
  }

  function renderCollapsedBar() {
    const el = ge('cv2-collapsed-bar');
    if (!el) return;
    const prov  = state.proveedorNombre || '—';
    const fecha = (() => {
      const src = state.modoRemito ? (state.fecha || '') : (state.fecha || '');
      const [y, m, d] = src.split('-');
      return d && m && y ? `${d}/${m}/${y}` : (src || '—');
    })();

    if (state.modoRemito) {
      el.innerHTML = `
        <div class="cv2-col-field">
          <span class="cv2-col-label">Proveedor</span>
          <span class="cv2-col-value">${esc(prov)}</span>
        </div>
        <div class="cv2-col-sep"></div>
        <div class="cv2-col-field">
          <span class="cv2-col-label">Modo</span>
          <span class="cv2-col-value" style="color:#ffb74d">📦 Remito sin factura</span>
        </div>
        <div class="cv2-col-sep"></div>
        <div class="cv2-col-field">
          <span class="cv2-col-label">Nro. Remito</span>
          <span class="cv2-col-value">${esc(state.remitoNumero || '—')}</span>
        </div>
        <div class="cv2-col-sep"></div>
        <div class="cv2-col-field">
          <span class="cv2-col-label">Fecha</span>
          <span class="cv2-col-value">${esc(fecha)}</span>
        </div>
        <button class="cv2-col-edit" id="cv2-col-edit-btn">Editar Datos</button>
      `;
      el.style.display = 'flex';
      ge('cv2-col-edit-btn')?.addEventListener('click', showCabecera);
      return;
    }

    const cond  = state.condicionCompra || '—';
    const fact  = state.facturaPv && state.numeroFactura
      ? `${state.facturaPv}-${state.numeroFactura}`
      : (state.numeroFactura || state.facturaPv || '—');
    const total = state.totalFactura > 0 ? formatARS(state.totalFactura) : '—';
    el.innerHTML = `
      <div class="cv2-col-field">
        <span class="cv2-col-label">Proveedor</span>
        <span class="cv2-col-value">${esc(prov)}</span>
      </div>
      <div class="cv2-col-sep"></div>
      <div class="cv2-col-field">
        <span class="cv2-col-label">Condición</span>
        <span class="cv2-col-value">${esc(cond)}</span>
      </div>
      <div class="cv2-col-sep"></div>
      <div class="cv2-col-field">
        <span class="cv2-col-label">Factura</span>
        <span class="cv2-col-value">${esc(fact)}</span>
      </div>
      <div class="cv2-col-sep"></div>
      <div class="cv2-col-field">
        <span class="cv2-col-label">Fecha</span>
        <span class="cv2-col-value">${esc(fecha)}</span>
      </div>
      <div class="cv2-col-sep"></div>
      <div class="cv2-col-field">
        <span class="cv2-col-label">Total Factura</span>
        <span class="cv2-col-value">${esc(total)}</span>
      </div>
      <div class="cv2-col-sep"></div>
      <div class="cv2-col-field" id="cv2-col-control" style="display:none"></div>
      <button class="cv2-col-edit" id="cv2-col-edit-btn">Editar Cabecera</button>
    `;
    el.style.display = 'flex';
    ge('cv2-col-edit-btn')?.addEventListener('click', showCabecera);
    // La tira se rearma entera, asi que hay que volver a pintar el control.
    renderControlCabecera();
  }

  function showCabecera() {
    const metodo = ge('cv2-metodo-carga');
    const foto   = ge('cv2-foto-captura');
    const cab    = ge('cv2-cabecera');
    const cart   = ge('cv2-carrito-wrap');
    if (metodo) metodo.style.display = 'none';
    if (foto)   foto.style.display   = 'none';
    if (cab)  cab.style.display  = 'flex';
    if (cart) cart.style.display = 'none';
    setTimeout(() => ge('cv2-prov-search')?.focus(), 50);
  }

  // ── Paso 0: método de carga (Tradicional / Con foto) ────────────────────────
  function showMetodoCarga() {
    const metodo = ge('cv2-metodo-carga');
    const foto   = ge('cv2-foto-captura');
    const cab    = ge('cv2-cabecera');
    const cart   = ge('cv2-carrito-wrap');
    if (foto) foto.style.display = 'none';
    if (cab)  cab.style.display  = 'none';
    if (cart) cart.style.display = 'none';
    if (metodo) metodo.style.display = 'flex';
  }

  function showFotoCaptura() {
    const metodo = ge('cv2-metodo-carga');
    const foto   = ge('cv2-foto-captura');
    if (metodo) metodo.style.display = 'none';
    if (foto)   foto.style.display   = 'flex';
    // Limpiar restos de una foto anterior
    state._fotoBase64   = null;
    state._fotoMediaType = null;
    const previewWrap = ge('cv2-foto-preview-wrap');
    const previewImg  = ge('cv2-foto-preview');
    const interpretarBtn = ge('cv2-foto-interpretar');
    if (previewWrap) previewWrap.style.display = 'none';
    if (previewImg)  previewImg.src = '';
    if (interpretarBtn) interpretarBtn.style.display = 'none';
    const fotoInput = ge('cv2-foto-input');
    if (fotoInput) fotoInput.value = '';
  }

  function showCarrito() {
    const metodo = ge('cv2-metodo-carga');
    const foto   = ge('cv2-foto-captura');
    const cab    = ge('cv2-cabecera');
    const cart   = ge('cv2-carrito-wrap');
    // Ocultar también los pasos previos (método de carga / foto): al retomar
    // una compra pausada se salta directo acá sin pasar por showCabecera(),
    // así que si no se ocultan quedan pegados arriba del carrito.
    if (metodo) metodo.style.display = 'none';
    if (foto)   foto.style.display   = 'none';
    if (cab)  cab.style.display  = 'none';
    if (cart) cart.style.display = 'flex';

    // Banner vincular
    const vincBanner = ge('cv2-vincular-banner');
    if (vincBanner) {
      vincBanner.style.display = state.vinculandoRemitoId ? 'flex' : 'none';
      const numEl = ge('cv2-vincular-remito-num');
      if (numEl) numEl.textContent = state.remitoNumero || state.vinculandoRemitoId?.slice(-6).toUpperCase();
    }

    // Table: toggle remito mode class
    const tbl = ge('cv2-cart-table');
    if (tbl) tbl.classList.toggle('cv2-cart-remito', state.modoRemito);

    // Summary bar: hide monetary totals in remito mode
    const summaryTotals = document.querySelector('.cv2-summary-totals');
    if (summaryTotals) summaryTotals.style.display = state.modoRemito ? 'none' : '';
    // El control contra el carrito vive ahora en la tira de cabecera; en modo
    // remito no hay importes, asi que tampoco corresponde.
    const controlCab = ge('cv2-col-control');
    if (controlCab && state.modoRemito) controlCab.style.display = 'none';

    // Confirm button label
    const confirmBtn = ge('cv2-btn-confirmar');
    if (confirmBtn) confirmBtn.textContent = state.editandoRemitoId ? '💾 Guardar Cambios'
      : state.modoRemito ? '✓ Confirmar Ingreso' : '→ Siguiente · F10';

    // Al vincular, la barra de búsqueda (+ Envío / + Descuento / + Muestra) se
    // ve igual que en una compra normal: la factura puede traer productos que no
    // venían en el remito, o un envío/descuento. Lo que sigue bloqueado son las
    // cantidades de los ítems que SÍ vinieron del remito (it.deRemito) — su stock
    // ya se sumó al cargar el remito.
    const searchBarRow = document.querySelector('.cv2-search-bar-row');
    if (searchBarRow) searchBarRow.style.display = '';

    renderCollapsedBar();
    renderProveedorPanel();
    renderEfectivoInfo();
    renderCart();
    updateConfirmBtn();
    if (state.items.some(it => it.confirmado === false)) {
      // Carga por foto: arrancar confirmando la primera fila pendiente
      setTimeout(enfocarSiguientePendiente, 50);
    } else if (!state.vinculandoRemitoId || state.items.length === 0) {
      setTimeout(() => ge('cv2-search')?.focus(), 50);
    }
  }

  // ── Cart render ──────────────────────────────────────────────────────────────
  // Sin productos la compra no empezó: no hay nada que pausar. Remitos y ediciones no se pausan.
  function actualizarBtnPausar() {
    const btn = ge('cv2-btn-pausar');
    if (!btn) return;
    const sePausa = state.items.length && !state.modoRemito && !state.editandoCompraId && !state.editandoRemitoId;
    btn.style.display = sePausa ? '' : 'none';
  }

  function renderCart() {
    actualizarBtnPausar();
    const tbody = ge('cv2-cart-body');
    const empty = ge('cv2-cart-empty');
    const table = ge('cv2-cart-table');
    if (!tbody) return;

    if (state.items.length === 0) {
      if (empty) empty.style.display = 'flex';
      if (table) table.style.display = 'none';
      if (table) table.classList.toggle('cv2-cart-facturaA', isFacturaA());
      renderTotals();
      return;
    }

    if (empty) empty.style.display = 'none';
    if (table) table.style.display = 'table';
    if (table) table.classList.toggle('cv2-cart-facturaA', isFacturaA());

    tbody.innerHTML = state.items.map((it, i) => {
      const sub = itemSubtotal(it);

      if (isAjuste(it)) {
        return `
          <tr class="cv2-cart-row cv2-cart-row-ajuste" data-idx="${i}">
            <td class="cv2-td-num">${i + 1}</td>
            <td class="cv2-cart-nombre" colspan="5">
              ${it.tipo === 'envio' ? '🚚' : '🏷️'}
              <input type="text" class="cv2-num-input" value="${esc(it.concepto || '')}"
                     style="width:70%" data-idx="${i}" data-field="concepto"
                     placeholder="${it.tipo === 'envio' ? 'Envío' : 'Descuento'}">
            </td>
            <td class="cv2-td-right cv2-td-nuevo-costo">
              <input type="number" class="cv2-num-input" value="${parseFloat(it.monto || 0).toFixed(2)}"
                     min="0" step="any" style="width:104px" data-money="true"
                     data-idx="${i}" data-field="monto"
                     title="${it.tipo === 'descuento' ? 'Se resta del total' : 'Se suma al total'}">
            </td>
            <td class="cv2-td-right cv2-td-iva">
              <select class="cv2-iva-select" data-idx="${i}" data-field="iva" style="width:70px">
                <option value=""    ${!it.iva            ? 'selected' : ''}>—</option>
                <option value="10.5" ${it.iva === '10.5'  ? 'selected' : ''}>10,5%</option>
                <option value="21"   ${it.iva === '21'    ? 'selected' : ''}>21%</option>
              </select>
            </td>
            <td class="cv2-td-right cv2-td-descuento"></td>
            <td class="cv2-subtotal cv2-td-right cv2-td-subtotal">${it.tipo === 'descuento' && sub !== 0 ? '− ' : ''}${fmt$(Math.abs(sub))}</td>
            <td class="cv2-td-center">
              <button class="cv2-remove-btn" data-idx="${i}" aria-label="Quitar" title="Quitar">×</button>
            </td>
          </tr>
        `;
      }

      const costoChanged = Math.abs((parseFloat(it.costoNuevo) || 0) - (parseFloat(it.costoActual) || 0)) > 0.001;
      const pendiente    = it.confirmado === false;
      // Al vincular una factura a un remito, solo las líneas que vinieron del
      // remito quedan con la cantidad bloqueada (su stock ya se sumó). Las que se
      // agregan acá (productos que la factura trae de más) se editan y se quitan
      // como en cualquier compra, y al confirmar SÍ suman stock.
      const bloqueadoRemito = !!(state.vinculandoRemitoId && it.deRemito);
      const agregadoAlVincular = !!(state.vinculandoRemitoId && !it.deRemito && !it.esMuestra);
      return `
        <tr class="cv2-cart-row${pendiente ? ' cv2-cart-row-pendiente' : ''}${it.esMuestra ? ' cv2-cart-row-muestra' : ''}" data-idx="${i}">
          <td class="cv2-td-num">${i + 1}</td>
          <td class="cv2-td-cod">${pendiente
            ? `<input type="text" class="cv2-codigo-scan" data-idx="${i}" placeholder="Escanear código…" autocomplete="off">`
            : esc(it.barcode || '')}</td>
          <td class="cv2-cart-nombre" title="${esc(it.nombre)}">
            ${esc(it.nombre)}
            ${it.esMuestra
              ? `<span class="cv2-muestra-badge" title="Muestra: no pisa el costo del producto">🎁 Muestra</span>`
              : (costoChanged ? `<span class="cv2-costo-changed" title="Costo modificado">↑</span>` : '')}
            ${agregadoAlVincular
              ? `<span class="cv2-agregado-badge" title="No venía en el remito: al confirmar suma stock" style="display:inline-block;margin-left:6px;padding:1px 7px;border-radius:9px;background:#e3f2fd;color:#1565c0;font-size:10px;font-weight:700;vertical-align:middle">＋ Agregado</span>`
              : ''}
          </td>
          <td class="cv2-td-present">${parseFloat(it.udsPaquete) || 1} × ${esc(it.unidadCompra || 'Unidad')}</td>
          <td class="cv2-td-right">
            <input type="number" class="cv2-num-input" value="${it.cantidad}"
                   min="0.001" step="any" style="width:62px${bloqueadoRemito ? ';background:#f0f4f8;color:#546e7a' : ''}"
                   data-idx="${i}" data-field="cantidad"
                   ${bloqueadoRemito ? 'readonly tabindex="-1" title="Cantidad bloqueada (del remito)"' : ''}>
          </td>
          <td class="cv2-td-costo-actual cv2-td-costo-actual">${fmt$(it.costoActual)}</td>
          <td class="cv2-td-right cv2-td-nuevo-costo">
            <input type="number" class="cv2-num-input nuevo-costo" value="${parseFloat(it.costoNuevo).toFixed(2)}"
                   min="0" step="any" style="width:104px" data-money="true"
                   data-idx="${i}" data-field="costoNuevo">
          </td>
          <td class="cv2-td-right cv2-td-iva">
            <select class="cv2-iva-select" data-idx="${i}" data-field="iva" style="width:70px">
              <option value=""    ${!it.iva            ? 'selected' : ''}>—</option>
              <option value="10.5" ${it.iva === '10.5'  ? 'selected' : ''}>10,5%</option>
              <option value="21"   ${it.iva === '21'    ? 'selected' : ''}>21%</option>
            </select>
          </td>
          <td class="cv2-td-right cv2-td-descuento">
            <div style="display:flex;gap:3px;justify-content:flex-end">
              <input type="number" class="cv2-num-input" value="${parseFloat(it.descuento || 0).toFixed(1)}"
                     min="0" max="100" step="0.1" style="width:60px" placeholder="%"
                     data-idx="${i}" data-field="descuento" title="Descuento (%)">
              <input type="number" class="cv2-num-input" value="${parseFloat(it.descuentoMonto || 0).toFixed(2)}"
                     min="0" step="any" style="width:78px" placeholder="$" data-money="true"
                     data-idx="${i}" data-field="descuentoMonto" title="Descuento ($)">
            </div>
          </td>
          <td class="cv2-subtotal cv2-td-right cv2-td-subtotal">${fmt$(sub)}</td>
          <td class="cv2-td-center">
            <button class="cv2-remove-btn" data-idx="${i}" aria-label="Quitar" title="Quitar"
                    ${bloqueadoRemito ? 'style="visibility:hidden"' : ''}>×</button>
          </td>
        </tr>
      `;
    }).join('');

    renderTotals();
  }

  function renderTotals() {
    const descuento      = calcDescuentoTotal();
    const totalCarrito   = calcTotalCarrito();   // lo que suman los items cargados

    const countEl = ge('cv2-item-count');
    if (countEl) countEl.textContent = `${state.items.length} producto${state.items.length !== 1 ? 's' : ''}`;

    const itemsEl = ge('cv2-summary-items');
    if (itemsEl) itemsEl.textContent = state.items.length;

    const subtotalEl = ge('cv2-summary-subtotal');
    // El subtotal va NETO, o sea la suma de la columna Subtotal, que ya tiene
    // aplicado el descuento de cada linea. Antes mostraba el bruto: no cerraba
    // contra la columna de la tabla ni contra el subtotal de la factura del
    // proveedor, que tambien viene con los descuentos adentro.
    if (subtotalEl) subtotalEl.textContent = fmt$(calcTotal());

    const descEl = ge('cv2-summary-descuento');
    if (descEl) descEl.textContent = descuento > 0.001 ? `− ${fmt$(descuento)}` : fmt$(0);

    // IVA calculado a partir del carrito (solo Factura A) — para corroborar contra la factura impresa
    const iva105Wrap = ge('cv2-summary-iva105-wrap');
    const iva21Wrap  = ge('cv2-summary-iva21-wrap');
    if (iva105Wrap && iva21Wrap) {
      const show = isFacturaA();
      // El 10,5% se muestra solo si lo usa el carrito o la cabecera: la barra no tiene lugar de sobra.
      iva105Wrap.style.display = show && (state.iva105 > 0.01 || calcIvaCalc('10.5') > 0.001) ? '' : 'none';
      iva21Wrap.style.display  = show ? '' : 'none';
      if (show) {
        const calc105 = calcIvaCalc('10.5');
        const calc21  = calcIvaCalc('21');
        const el105 = ge('cv2-summary-iva105');
        const el21  = ge('cv2-summary-iva21');
        if (el105) el105.textContent = fmt$(calc105);
        if (el21)  el21.textContent  = fmt$(calc21);
        iva105Wrap.classList.toggle('cv2-summary-mismatch', state.iva105 > 0.01 && Math.abs(state.iva105 - calc105) > 0.5);
        iva21Wrap.classList.toggle('cv2-summary-mismatch', state.iva21 > 0.01 && Math.abs(state.iva21 - calc21) > 0.5);
      }
    }

    // Percepciones e interno: un solo casillero (el detalle va en el tooltip),
    // y solo si la factura trae alguno.
    const otrosWrap = ge('cv2-summary-otros-wrap');
    if (otrosWrap) {
      const o = calcOtrosImpuestos();
      otrosWrap.style.display = o.total > 0.001 ? '' : 'none';
      const percep = o.percIva + o.percIibb > 0.001;
      ge('cv2-summary-otros-label').textContent =
        o.interno > 0.001 ? (percep ? 'Int. + Percep.' : 'Imp. Interno') : 'Percepciones';
      ge('cv2-summary-otros').textContent = fmt$(o.total);
      otrosWrap.title = 'Tomado de la cabecera:\n' + [
        ['Impuesto Interno', o.interno], ['Percepción IVA', o.percIva], ['Percepción IIBB', o.percIibb],
      ].filter(([, v]) => v > 0.001).map(([n, v]) => `${n}: ${fmt$(v)}`).join('\n');
    }

    // "Total Compra" es lo que suma el carrito: acompaña lo que vas cargando.
    // Antes mostraba el total declarado en la cabecera, que no se mueve al
    // agregar productos — ese dato vive arriba, en la tira de cabecera, junto
    // al control contra el carrito.
    const totalFacturaEl = ge('cv2-sum-total-factura');
    if (totalFacturaEl) totalFacturaEl.textContent = fmt$(totalCarrito);

    renderControlCabecera();

    // La linea chica de "Total s/saldo … Saldo aplicado" queda redundante con
    // las filas de arriba.
    const detalleEl = ge('cv2-total-detalle');
    if (detalleEl) detalleEl.style.display = 'none';

    updateConfirmBtn();
  }

  // ── Proveedor panel ──────────────────────────────────────────────────────────
  // Deuda pendiente (saldo neto histórico) y crédito disponible para aplicar
  // (pagos/adelantos todavía sin imputar a ninguna compra) son dos cosas
  // independientes — ej. puede haber una factura vieja sin pagar Y, aparte,
  // un adelanto reciente sin aplicar a nada. Se muestran por separado.
  function renderProveedorPanel() {
    const section = ge('cv2-saldo-section');
    if (!section) return;

    const hayDeuda   = state.proveedorSaldo > 0.01;
    const hayCredito = state.proveedorCreditoDisponible > 0.01;

    if (!state.proveedorId || (!hayDeuda && !hayCredito)) {
      section.style.display = 'none';
      return;
    }

    section.style.display = 'block';

    const deudaHtml = hayDeuda
      ? `<div class="cv2-saldo-badge cv2-saldo-deuda">
           Deuda pendiente con este proveedor: ${fmt$(state.proveedorSaldo)}
         </div>`
      : '';

    let creditoHtml = '';
    if (hayCredito) {
      const disponible = state.proveedorCreditoDisponible;
      const aplicado    = calcSaldoAplicado();
      creditoHtml = `
        <div class="cv2-saldo-badge cv2-saldo-favor">
          Adelanto sin aplicar: ${fmt$(disponible)}
        </div>
        <label class="cv2-checkbox-row">
          <input type="checkbox" id="cv2-chk-saldo" ${state.aplicarSaldo ? 'checked' : ''}>
          Aplicar a esta compra
        </label>
        ${state.aplicarSaldo ? `
          <div class="cv2-saldo-detail">
            <span>Se aplican: ${fmt$(aplicado)}</span>
            ${disponible - aplicado > 0.01
              ? `<span>Adelanto restante: ${fmt$(disponible - aplicado)}</span>`
              : ''}
          </div>
        ` : ''}
      `;
    }

    section.innerHTML = deudaHtml + creditoHtml;

    if (hayCredito) {
      ge('cv2-chk-saldo')?.addEventListener('change', e => {
        state.aplicarSaldo = e.target.checked;
        renderProveedorPanel();
        renderTotals();
      });
    }
  }

  function renderEfectivoInfo() {
    const el = ge('cv2-efectivo-info');
    if (!el) return;
    if (state.condicionPago !== 'efectivo' || state.sesionActiva) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = `<div class="cv2-warning">⚠️ No hay sesión de caja abierta. El egreso no se registrará.</div>`;
  }

  function updateConfirmBtn() {
    const btn = ge('cv2-btn-confirmar');
    if (!btn) return;
    const hayPendientes = state.items.some(it => it.confirmado === false);
    // Sin Total Factura cargado en la cabecera no hay forma de saber cuánto
    // se le debe realmente al proveedor (con impuestos incluidos) — sin este
    // chequeo, confirmar sin completar la cabecera terminaría registrando el
    // subtotal del carrito como si fuera el total, mismo bug que se corrigió.
    const faltaTotalFactura = !state.modoRemito && !(state.totalFactura > 0);
    btn.disabled = !(state.proveedorId && state.items.length > 0) || hayPendientes || faltaTotalFactura;
    btn.title = hayPendientes
      ? 'Escaneá el código de cada producto para confirmarlo antes de continuar'
      : faltaTotalFactura
      ? 'Completá el Total Factura en la cabecera antes de confirmar'
      : '';

    if (state.modoRemito) {
      btn.classList.remove('cv2-btn-confirmar-alert');
      return;
    }

    // Carrito vs factura, sin el saldo del proveedor en el medio: son dos cosas
    // independientes. Antes esto usaba calcNeto(), que resta el adelanto, y con
    // un adelanto que cubria la compra el control directamente desaparecia.
    const neto    = calcNetoParaControl();
    const control = isFacturaA() ? state.subtotalNeto : state.totalFactura;
    const mismatch = control > 0.001 && Math.abs(control - neto) > TOLERANCIA_CONTROL && neto > 0.001;
    btn.classList.toggle('cv2-btn-confirmar-alert', mismatch && !btn.disabled);

  }

  /**
   * El importe declarado en la cabecera y si coincide con el carrito.
   *
   * Vive en la tira de cabecera y no en la barra de abajo: es un dato de la
   * factura, no del carrito, y abajo competia por lugar con los totales que si
   * van cambiando. Se redibuja tanto al cambiar el carrito como al redibujar la
   * tira, porque la tira se rearma entera cuando se edita la cabecera.
   */
  function renderControlCabecera() {
    const cont = ge('cv2-col-control');
    if (!cont) return;

    const neto    = calcNetoParaControl();
    const control = isFacturaA() ? state.subtotalNeto : state.totalFactura;

    if (!(control > 0.001 && neto > 0.001)) { cont.style.display = 'none'; return; }

    const mismatch = Math.abs(control - neto) > TOLERANCIA_CONTROL;
    cont.style.display = '';
    cont.innerHTML = `
      <span class="cv2-col-label">${isFacturaA() ? 'Subtotal Neto' : 'Total Factura'}</span>
      <span class="cv2-col-value">
        ${formatARS(control)}
        <span class="cv2-control-badge ${mismatch ? 'cv2-control-badge-bad' : 'cv2-control-badge-ok'}"
              >${mismatch ? '≠ carrito' : '= carrito'}</span>
      </span>`;
  }

  // ── Product search ───────────────────────────────────────────────────────────
  // Delega al motor único (buscador_productos.js) -- antes tenía su propia
  // consulta duplicada, sin ORDER BY y con LIMIT 15 a secas: un producto
  // llamado justo "Naranja" podía quedar afuera de los resultados si había
  // 15+ productos que solo CONTENÍAN "naranja" (gaseosas, jugos, dulces) y
  // SQLite los devolvía antes por su orden interno. Mismo bug que ya se
  // había arreglado en el motor compartido (88ed8b0) pero nunca llegó acá
  // porque esta pantalla nunca lo usó para la búsqueda por nombre -- reportado
  // por el usuario 13/10/2026 ("sigue sin aparecer la naranja").
  // Se adapta el campo `codigo` del motor a `barcode`, que es como lo esperan
  // ya los ~15 lugares de este archivo que leen el resultado de esta función.
  function searchProductos(q) {
    if (!q || !q.trim()) return [];
    const user = state.currentUser;
    return Buscador.porTexto(q, { sucursalId: user?.sucursal_id, limite: 15 })
      .map(r => ({ ...r, barcode: r.codigo || '' }));
  }

  function renderSearchDropdown() {
    const dd      = ge('cv2-dropdown');
    const inp     = ge('cv2-search');
    const results = state.searchResults;
    if (!dd) return;

    if (!results.length && !(inp?.value.trim())) {
      dd.style.display = 'none';
      return;
    }

    const rows = results.map((r, i) => `
      <div class="cv2-dd-item ${i === state.searchHighlight ? 'cv2-dd-item-hl' : ''}" data-i="${i}">
        <span class="cv2-dd-nombre">${esc(r.nombre)}</span>
        <span class="cv2-dd-meta">${esc(r.unidad_compra || 'Unidad')} · ${fmt$(r.costo)}</span>
      </div>
    `).join('');

    const val = inp?.value.trim() || '';
    const nuevoBtn = val.length > 0 ? `
      <div class="cv2-dd-item cv2-dd-nuevo cv2-dd-acciones-row">
        <span class="cv2-dd-accion" data-action="nuevo">+ Crear producto nuevo</span>
        <span class="cv2-dd-accion-sep">|</span>
        <span class="cv2-dd-accion cv2-dd-vincular" data-action="vincular">🔗 Vincular a producto existente</span>
        ${val.length >= 3 ? `<span class="cv2-dd-meta">Código: ${esc(val)}</span>` : ''}
      </div>
    ` : '';

    dd.innerHTML = rows + nuevoBtn;
    dd.style.display = (rows || nuevoBtn) ? 'block' : 'none';
  }

  // Toggle highlight class on existing DOM nodes + scroll into view.
  // Does NOT re-render the dropdown, matching the POS pattern.
  function scrollHighlight(ddId, idx) {
    const dd = ge(ddId);
    if (!dd) return;
    const items = dd.querySelectorAll('.cv2-dd-item:not(.cv2-dd-nuevo)');
    items.forEach((el, i) => el.classList.toggle('cv2-dd-item-hl', i === idx));
    if (idx >= 0 && items[idx]) items[idx].scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function clearSearch() {
    state.searchResults   = [];
    state.searchHighlight = -1;
    state.searchQuerySaved = '';
    const inp = ge('cv2-search');
    if (inp) inp.value = '';
    const dd = ge('cv2-dropdown');
    if (dd) dd.style.display = 'none';
  }

  function selectSearchResult(idx) {
    const r = state.searchResults[idx];
    if (!r) return;
    const prod = {
      productoId:   r.id,
      nombre:       r.nombre,
      barcode:      r.barcode || '',
      unidadCompra: r.unidad_compra || 'Unidad',
      udsPaquete:   parseFloat(r.unidades_por_paquete_compra) || 1,
      costoActual:  parseFloat(r.costo) || 0,
      costoNuevo:   parseFloat(r.costo) || 0,
      iva:          r.iva || '',
    };
    if (state.modoMuestra) {
      addMuestraToCart(prod);
      state.modoMuestra = false;
      updateMuestraModeUI();
    } else {
      addToCart(prod);
    }
    clearSearch();
  }

  // ── Cart mutations ───────────────────────────────────────────────────────────
  function addToCart(prod) {
    let targetIdx;
    // Nunca fusionar con una línea que vino del remito (su cantidad está
    // bloqueada y su stock ya se sumó): si la factura trae más unidades de ese
    // mismo producto, van en una línea aparte que SÍ suma stock al confirmar.
    const existing = state.items.findIndex(it => it.productoId === prod.productoId && !it.esMuestra && !it.deRemito);
    if (state.vinculandoRemitoId && existing < 0
        && state.items.some(it => it.deRemito && it.productoId === prod.productoId)) {
      window.SGA_Utils.showNotification(
        'Ese producto ya viene en el remito: se agrega como una línea aparte (unidades extra de la factura).', 'info');
    }
    if (existing >= 0) {
      state.items[existing].cantidad = parseFloat(state.items[existing].cantidad) + 1;
      targetIdx = existing;
    } else {
      state.items.push({
        productoId:      prod.productoId,
        nombre:          prod.nombre,
        barcode:         prod.barcode || '',
        unidadCompra:    prod.unidadCompra,
        udsPaquete:      prod.udsPaquete,
        costoActual:     prod.costoActual,
        costoNuevo:      prod.costoNuevo,
        cantidad:        1,
        descuento:       0,
        descuentoMonto:  0,
        iva:             prod.iva || '',
      });
      targetIdx = state.items.length - 1;
    }
    renderCart();
    if (state.proveedorCreditoDisponible > 0.01) renderProveedorPanel();

    // Focus and select the cantidad input of the added/updated row
    const cantInp = document.querySelector(`.cv2-cart-row[data-idx="${targetIdx}"] input[data-field="cantidad"]`);
    if (cantInp) { cantInp.select(); cantInp.focus(); }
    else ge('cv2-search')?.focus();
    // Carritos largos (mas de ~7 items) dejaban la fila recien agregada
    // tapada debajo del scroll de .cv2-cart-section sin avisar — forzamos
    // que quede visible.
    document.querySelector(`.cv2-cart-row[data-idx="${targetIdx}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Muestra gratis: línea aparte para un producto que YA está (o puede estar)
  // en el carrito a su costo real, pero con costo propio (normalmente $0 o
  // casi $0) — no se fusiona con la línea existente de ese mismo producto, y
  // al confirmar la compra NO pisa el costo/precio guardado del producto
  // (ver commitCompra: se salta el UPDATE de costo para líneas con esMuestra).
  function addMuestraToCart(prod) {
    state.items.push({
      productoId:      prod.productoId,
      nombre:          prod.nombre,
      barcode:         prod.barcode || '',
      unidadCompra:    prod.unidadCompra,
      udsPaquete:      prod.udsPaquete,
      costoActual:     prod.costoActual,
      costoNuevo:      0,
      cantidad:        1,
      descuento:       0,
      descuentoMonto:  0,
      iva:             prod.iva || '',
      esMuestra:       true,
    });
    const targetIdx = state.items.length - 1;
    renderCart();

    // Foco en el costo (lo que normalmente hay que corregir en una muestra:
    // cantidad ya viene en 1, pero el costo por defecto es $0).
    const costoInp = document.querySelector(`.cv2-cart-row[data-idx="${targetIdx}"] input[data-field="costoNuevo"]`);
    if (costoInp) { costoInp.select(); costoInp.focus(); }
    else ge('cv2-search')?.focus();
    document.querySelector(`.cv2-cart-row[data-idx="${targetIdx}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Envío / descuento (ej. pronto pago): línea de ajuste sin producto real,
  // para que el total del carrito pueda coincidir con el total de la factura
  // del proveedor sin inventar un producto ficticio (ver itemGross/itemSubtotal).
  function addAjusteToCart(tipo) {
    state.items.push({
      tipo,                                    // 'envio' | 'descuento'
      productoId: null,
      concepto:   tipo === 'envio' ? 'Envío' : 'Descuento (pronto pago, etc.)',
      monto:      0,
      iva:        '',
    });
    const targetIdx = state.items.length - 1;
    renderCart();

    const montoInp = document.querySelector(`.cv2-cart-row[data-idx="${targetIdx}"] input[data-field="monto"]`);
    if (montoInp) { montoInp.select(); montoInp.focus(); }
    document.querySelector(`.cv2-cart-row[data-idx="${targetIdx}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // Refleja state.modoMuestra en el botón "+ Muestra" y en el buscador, para
  // que quede claro que el próximo producto elegido se va a agregar como
  // línea de muestra en vez de fusionarse con una línea existente.
  function updateMuestraModeUI() {
    const btn = ge('cv2-btn-add-muestra');
    const inp = ge('cv2-search');
    if (btn) {
      btn.classList.toggle('active', state.modoMuestra);
      btn.textContent = state.modoMuestra ? '🎁 Elegí el producto…' : '🎁 + Muestra';
    }
    if (inp) {
      inp.placeholder = state.modoMuestra
        ? 'Muestra: buscá el producto por nombre, SKU o Cód. Barras…'
        : 'Buscar producto por nombre, SKU, Cód. Barras o escanee...';
    }
  }

  function updateItem(idx, field, rawValue) {
    const it = state.items[idx];
    if (!it) return;

    if (field === 'concepto') {
      it.concepto = String(rawValue).trim();
      renderTotals();
      return;
    }

    const v = parseFloat(rawValue);
    if (isNaN(v)) return;

    if (field === 'monto') {
      it.monto = Math.max(0, v);
    } else if (field === 'cantidad') {
      if (v <= 0) { state.items.splice(idx, 1); renderCart(); return; }
      it.cantidad = v;
    } else if (field === 'costoNuevo') {
      it.costoNuevo = Math.max(0, v);
    } else if (field === 'udsPaquete') {
      it.udsPaquete = Math.max(1, v);
    } else if (field === 'descuento') {
      it.descuento = Math.min(100, Math.max(0, v));
      it.descuentoMonto = itemGross(it) * it.descuento / 100;
      // Sync the $ input
      const montoInp = document.querySelector(`.cv2-cart-row[data-idx="${idx}"] input[data-field="descuentoMonto"]`);
      if (montoInp) montoInp.value = it.descuentoMonto.toFixed(2);
    } else if (field === 'descuentoMonto') {
      it.descuentoMonto = Math.max(0, v);
      const gross = itemGross(it);
      it.descuento = gross > 0 ? Math.min(100, (it.descuentoMonto / gross) * 100) : 0;
      // Sync the % input
      const pctInp = document.querySelector(`.cv2-cart-row[data-idx="${idx}"] input[data-field="descuento"]`);
      if (pctInp) pctInp.value = it.descuento.toFixed(1);
    }

    // Update just the affected subtotal cell instead of full re-render
    const subEl = document.querySelector(`.cv2-cart-row[data-idx="${idx}"] .cv2-subtotal`);
    if (subEl) subEl.textContent = fmt$(itemSubtotal(it));

    // Refresh cost-changed indicator if costoNuevo changed (las muestras ya
    // muestran su propia insignia 🎁 en vez de esta, ver renderCart)
    if (field === 'costoNuevo' && !it.esMuestra) {
      const nombreTd = document.querySelector(`.cv2-cart-row[data-idx="${idx}"] .cv2-cart-nombre`);
      if (nombreTd) {
        const changed = Math.abs((parseFloat(it.costoNuevo) || 0) - (parseFloat(it.costoActual) || 0)) > 0.001;
        let badge = nombreTd.querySelector('.cv2-costo-changed');
        if (changed && !badge) {
          badge = document.createElement('span');
          badge.className = 'cv2-costo-changed';
          badge.title = 'Costo modificado';
          badge.textContent = '↑';
          nombreTd.appendChild(badge);
        } else if (!changed && badge) {
          badge.remove();
        }
      }
    }

    renderTotals();
    if (state.proveedorCreditoDisponible > 0.01) renderProveedorPanel();
  }

  function removeItem(idx) {
    state.items.splice(idx, 1);
    renderCart();
    if (state.proveedorCreditoDisponible > 0.01) renderProveedorPanel();
  }

  // ── Carga por foto (OCR con Claude Vision) ───────────────────────────────────
  // Cambiar a false una vez deployada la Cloud Function (functions/index.js) y
  // habilitado el plan Blaze en el proyecto de Firebase.
  const USE_MOCK_OCR = true;

  function resizeImageToBase64(file, maxDim = 1600, quality = 0.8) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('No se pudo leer el archivo'));
      reader.onload = (e) => {
        const img = new Image();
        img.onerror = () => reject(new Error('No se pudo cargar la imagen'));
        img.onload = () => {
          let width = img.width, height = img.height;
          if (width > maxDim || height > maxDim) {
            const scale = maxDim / Math.max(width, height);
            width  = Math.round(width * scale);
            height = Math.round(height * scale);
          }
          const canvas = document.createElement('canvas');
          canvas.width  = width;
          canvas.height = height;
          canvas.getContext('2d').drawImage(img, 0, 0, width, height);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve({ base64: dataUrl.split(',')[1], mediaType: 'image/jpeg', dataUrl });
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  async function interpretarFacturaReal(base64, mediaType) {
    const fn = firebase.functions().httpsCallable('interpretarFacturaCompra');
    const res = await fn({ imageBase64: base64, mediaType });
    return res.data;
  }

  // Resultado ya validado a mano (factura real de Golosan) durante el diseño de esta feature.
  function mockInterpretarFactura() {
    return new Promise(resolve => setTimeout(() => resolve({
      proveedor_nombre: 'GOLOSAN S.A.',
      proveedor_cuit: '30-71058372-9',
      condicion_compra: 'Factura A',
      factura_pv: '0005',
      numero_factura: '00198525',
      fecha: '2026-07-25',
      condicion_pago: 'efectivo',
      subtotal_neto: 305051.04,
      iva_105: 0,
      iva_21: 64060.72,
      imp_interno: 0,
      percepcion_iva: 8703.60,
      percepcion_iibb: 0,
      total_factura: 377815.36,
      items: [
        { codigo_proveedor: '12216', descripcion: 'BON O BON DOYPACK X 130 G BITES',       cantidad: 4,  costo_unitario: 3341.27,  iva: '21', subtotal: 13365.09 },
        { codigo_proveedor: '04010', descripcion: 'BUBBALOO X 60 U UVA',                    cantidad: 1,  costo_unitario: 4185.61,  iva: '21', subtotal: 4185.61  },
        { codigo_proveedor: '17189', descripcion: 'GALL CACHAFAZ CACAO Y MIEL X 170 GRS',    cantidad: 4,  costo_unitario: 1334.67,  iva: '21', subtotal: 5338.68  },
        { codigo_proveedor: '12220', descripcion: 'COFLER RELL DULCE DE LECHE X 46 G',       cantidad: 4,  costo_unitario: 1418.55,  iva: '21', subtotal: 5674.19  },
        { codigo_proveedor: '39010', descripcion: 'PILA DURACELL AA4 X 2 U',                 cantidad: 6,  costo_unitario: 1645.91,  iva: '21', subtotal: 9875.45  },
        { codigo_proveedor: '37082', descripcion: 'PAPEL HIG FELPITA 80 MTS X 4 SIMPLE',     cantidad: 6,  costo_unitario: 2652.40,  iva: '21', subtotal: 15914.41 },
        { codigo_proveedor: '37030', descripcion: 'ROLLO COCINA FELPITA X 3 U',              cantidad: 6,  costo_unitario: 1320.93,  iva: '21', subtotal: 7925.56  },
        { codigo_proveedor: '37113', descripcion: 'SERVILLETA FELPITA X 40 U',               cantidad: 4,  costo_unitario: 468.49,   iva: '21', subtotal: 1873.94  },
        { codigo_proveedor: '23011', descripcion: 'CUNITA JORGITO X 6 U NEGRO',              cantidad: 6,  costo_unitario: 1951.07,  iva: '21', subtotal: 11706.42 },
        { codigo_proveedor: '23023', descripcion: 'CONITO JORGITO X 12 U',                   cantidad: 1,  costo_unitario: 8587.15,  iva: '21', subtotal: 8587.15  },
        { codigo_proveedor: '06001', descripcion: 'BOCAD. MARROC X 60',                      cantidad: 1,  costo_unitario: 28094.63, iva: '21', subtotal: 28094.63 },
        { codigo_proveedor: '15007', descripcion: 'GALL MELBA X 120 GRS',                    cantidad: 4,  costo_unitario: 933.55,   iva: '21', subtotal: 3734.18  },
        { codigo_proveedor: '05024', descripcion: 'CHOC. MILKA X 300 G OREO',                cantidad: 4,  costo_unitario: 15736.45, iva: '21', subtotal: 62945.78 },
        { codigo_proveedor: '42015', descripcion: 'MERM. FRUTILLA NOEL X 454 G',             cantidad: 3,  costo_unitario: 1891.64,  iva: '21', subtotal: 5674.92  },
        { codigo_proveedor: '21034', descripcion: 'NUTELLA X 350 G. FERRERO',                cantidad: 2,  costo_unitario: 6847.90,  iva: '21', subtotal: 13695.80 },
        { codigo_proveedor: '15026', descripcion: 'GALL OREO X 118 GRS',                     cantidad: 6,  costo_unitario: 1417.56,  iva: '21', subtotal: 8505.36  },
        { codigo_proveedor: '07209', descripcion: 'PRINGLES GRANDE CEBOLLA X 109 G',         cantidad: 4,  costo_unitario: 2822.91,  iva: '21', subtotal: 11291.64 },
        { codigo_proveedor: '07212', descripcion: 'PRINGLES GRANDE ORIGINAL X 104 G',        cantidad: 4,  costo_unitario: 2822.91,  iva: '21', subtotal: 11291.64 },
        { codigo_proveedor: '07227', descripcion: 'PRINGLES X 37 G. ORIGINAL',               cantidad: 6,  costo_unitario: 1370.25,  iva: '21', subtotal: 8221.49  },
        { codigo_proveedor: '10063', descripcion: 'SUGUS MAX X 70 U. FRUTILLA 525 G.',       cantidad: 1,  costo_unitario: 4127.44,  iva: '21', subtotal: 4127.44  },
        { codigo_proveedor: '21006', descripcion: 'TIC-TAC NARANJA',                         cantidad: 12, costo_unitario: 646.43,   iva: '21', subtotal: 7757.14  },
        { codigo_proveedor: '12008', descripcion: 'AGUA SIERRA DE LOS PADRES 6 X 2 LTS.',    cantidad: 6,  costo_unitario: 4462.25,  iva: '21', subtotal: 26773.50 },
        { codigo_proveedor: '85179', descripcion: 'SLICES PAPA PAY X 140 GRS',               cantidad: 4,  costo_unitario: 1263.93,  iva: '21', subtotal: 5055.72  },
        { codigo_proveedor: '05008', descripcion: 'ALF. MILKA MOUSSE X 42 GRS',              cantidad: 4,  costo_unitario: 646.25,   iva: '21', subtotal: 2585.00  },
        { codigo_proveedor: '05015', descripcion: 'CHOC. SHOT X 90 GRS',                     cantidad: 3,  costo_unitario: 2711.37,  iva: '21', subtotal: 8134.10  },
        { codigo_proveedor: '07271', descripcion: 'SNICKERS X 48 GRS',                       cantidad: 6,  costo_unitario: 2119.37,  iva: '21', subtotal: 12716.20 },
      ],
    }), 900));
  }

  // Vuelca el resultado del OCR (real o mock) en la cabecera y en state.items.
  function aplicarResultadoOCR(resultado) {
    let proveedor = null;
    if (resultado.proveedor_cuit) {
      proveedor = db().query(`SELECT * FROM proveedores WHERE cuit = ?`, [resultado.proveedor_cuit])[0] || null;
    }

    if (proveedor) {
      selectProveedor(proveedor);
    } else {
      clearProveedor();
      const provInp = ge('cv2-prov-search');
      if (provInp) provInp.value = resultado.proveedor_nombre || '';
    }

    // Lo que dice ESTA factura pisa cualquier default guardado en el proveedor
    state.condicionCompra = resultado.condicion_compra || '';
    const condSel = ge('cv2-condicion-compra');
    if (condSel) condSel.value = state.condicionCompra;

    state.facturaPv     = resultado.factura_pv || '';
    state.numeroFactura = resultado.numero_factura || '';
    const pvInp = ge('cv2-factura-pv');
    if (pvInp) pvInp.value = state.facturaPv;
    const facturaInp = ge('cv2-factura');
    if (facturaInp) facturaInp.value = state.numeroFactura;

    if (resultado.fecha) {
      state.fecha = resultado.fecha;
      const fechaInp = ge('cv2-fecha');
      if (fechaInp) fechaInp.value = state.fecha;
    }

    state.subtotalNeto   = parseFloat(resultado.subtotal_neto)   || 0;
    state.iva105         = parseFloat(resultado.iva_105)         || 0;
    state.iva21          = parseFloat(resultado.iva_21)          || 0;
    state.impInterno     = parseFloat(resultado.imp_interno)     || 0;
    state.percepcionIva  = parseFloat(resultado.percepcion_iva)  || 0;
    state.percepcionIibb = parseFloat(resultado.percepcion_iibb) || 0;

    renderCabeceraFields();
    const fiscalInputs = {
      'cv2-subtotal-neto': state.subtotalNeto, 'cv2-iva-105': state.iva105, 'cv2-iva-21': state.iva21,
      'cv2-imp-interno': state.impInterno, 'cv2-percepcion-iva': state.percepcionIva, 'cv2-percepcion-iibb': state.percepcionIibb,
    };
    Object.entries(fiscalInputs).forEach(([id, val]) => {
      const inp = ge(id);
      if (inp && val > 0) inp.value = formatARS(val);
    });
    if (isFacturaA()) updateTotalFactura();

    state.items = (resultado.items || []).map(item => matchearItemOCR(item, proveedor?.id || null));

    renderCollapsedBar();
    showCabecera();
  }

  // Matchea un ítem leído de la factura contra productos existentes (por código
  // de proveedor ya aprendido, o por nombre) y arma el objeto de carrito
  // correspondiente. NO confirma nada — eso lo hace el escaneo en el Carrito.
  function matchearItemOCR(item, proveedorId) {
    const cantidadFacturada = parseFloat(item.cantidad) || 0;
    const costoPorBulto     = parseFloat(item.costo_unitario) || 0;
    const codigoProveedor   = (item.codigo_proveedor || '').trim();

    let producto = null;
    if (proveedorId && codigoProveedor) {
      const mapeo = db().query(
        `SELECT producto_id FROM producto_codigo_proveedor WHERE proveedor_id = ? AND codigo = ?`,
        [proveedorId, codigoProveedor]
      )[0];
      if (mapeo) producto = db().query(`SELECT * FROM productos WHERE id = ?`, [mapeo.producto_id])[0] || null;
    }
    if (!producto && proveedorId && item.descripcion) {
      const pista = item.descripcion.trim().split(' ').slice(0, 2).join(' ');
      const candidatos = pista
        ? db().query(
            `SELECT * FROM productos
             WHERE activo = 1 AND (proveedor_principal_id = ? OR proveedor_alternativo_id = ?)
               AND sin_tildes(nombre) LIKE ?
             LIMIT 1`,
            [proveedorId, proveedorId, `%${window.SGA_Utils.sinTildes(pista)}%`]
          )
        : [];
      if (candidatos[0]) producto = candidatos[0];
    }

    const udsPaq = producto ? (parseFloat(producto.unidades_por_paquete_compra) || 1) : 1;

    return {
      origenFoto:       true,
      confirmado:       false,
      codigoProveedor:  codigoProveedor,
      matchTentativoProductoId: producto ? producto.id : null,
      cantidadFacturada,
      costoPorBulto,
      productoId:       null, // se define recién cuando se confirma por escaneo
      barcode:          '',
      nombre:           producto ? producto.nombre : (item.descripcion || '(sin identificar)'),
      unidadCompra:     producto ? (producto.unidad_compra || 'Unidad') : 'Unidad',
      udsPaquete:       udsPaq,
      costoActual:      producto ? (parseFloat(producto.costo) || 0) : 0,
      costoNuevo:       window.SGA_Utils.roundMoney(udsPaq > 0 ? costoPorBulto / udsPaq : costoPorBulto),
      cantidad:         cantidadFacturada,
      descuento:        0,
      descuentoMonto:   0,
      iva:              (producto && producto.iva) || item.iva || '',
    };
  }

  // ── Confirmación por escaneo (carga por foto) ────────────────────────────────

  // Se dispara al escanear (Enter) el código de una fila pendiente.
  function procesarEscaneoConfirmacion(idx, codigo) {
    const it = state.items[idx];
    if (!it) return;

    // Motor unico: tolera las diferencias de ceros entre la base y el lector.
    const row = Buscador.porCodigo(codigo);

    if (!row) {
      mostrarOpcionesCodigoNoReconocido(idx, codigo);
      return;
    }

    if (it.matchTentativoProductoId && row.id !== it.matchTentativoProductoId) {
      mostrarCartelEsperabamosEscaneaste(idx, row, codigo);
      return;
    }

    confirmarItemCarrito(idx, { productoId: row.id, barcode: codigo });
    window.SGA_Utils.showNotification(`✓ ${row.nombre}`, 'success');
  }

  // Cartel "esperábamos X / escaneaste Y" — el escaneo manda, pero se lo mostramos
  // a la cajera para que confirme que no se equivocó de producto en la góndola.
  function mostrarCartelEsperabamosEscaneaste(idx, rowEscaneado, codigo) {
    const it = state.items[idx];
    const container = ge('cv2-new-prod-form');
    if (!container || !it) return;
    const esperado = db().query(`SELECT nombre FROM productos WHERE id=?`, [it.matchTentativoProductoId])[0];

    state._confirmandoIdx = idx;
    container.style.display = 'block';
    container.innerHTML = `
      <div class="cv2-new-prod-header">
        <span>⚠️ El código no coincide con lo esperado</span>
        <button class="cv2-new-prod-close" id="cv2-esc-close" aria-label="Cerrar" title="Cerrar">×</button>
      </div>
      <div class="cv2-new-prod-body">
        <p style="margin:0 0 6px;font-size:13px;color:#607080">Esperábamos (según la factura): <strong style="color:#1a2744">${esc(esperado?.nombre || it.nombre)}</strong></p>
        <p style="margin:0 0 14px;font-size:13px;color:#607080">Escaneaste: <strong style="color:#e65100">${esc(rowEscaneado.nombre)}</strong></p>
        <div class="cv2-new-prod-footer">
          <button class="btn btn-ghost" id="cv2-esc-cancel">Volver a escanear</button>
          <button class="btn btn-primary" id="cv2-esc-confirmar">Confirmar este producto</button>
        </div>
      </div>
    `;
    ge('cv2-esc-close')     ?.addEventListener('click', hideNewProductForm);
    ge('cv2-esc-cancel')    ?.addEventListener('click', hideNewProductForm);
    ge('cv2-esc-confirmar') ?.addEventListener('click', () => {
      hideNewProductForm();
      confirmarItemCarrito(idx, { productoId: rowEscaneado.id, barcode: codigo });
    });
  }

  // Código escaneado que no existe en el sistema — mismas dos opciones que ya
  // existen en el carrito tradicional, reusadas tal cual.
  function mostrarOpcionesCodigoNoReconocido(idx, codigo) {
    state._confirmandoIdx = idx;
    const container = ge('cv2-new-prod-form');
    if (!container) return;
    container.style.display = 'block';
    container.innerHTML = `
      <div class="cv2-new-prod-header">
        <span>Código no encontrado: ${esc(codigo)}</span>
        <button class="cv2-new-prod-close" id="cv2-nc-close" aria-label="Cerrar" title="Cerrar">×</button>
      </div>
      <div class="cv2-new-prod-body">
        <p style="margin:0 0 12px;font-size:13px;color:#607080">No hay ningún producto con ese código de barras. ¿Qué querés hacer?</p>
        <div class="cv2-new-prod-footer">
          <button class="btn btn-ghost" id="cv2-nc-cancel">Cancelar</button>
          <button class="btn btn-secondary" id="cv2-nc-vincular">🔗 Vincular a producto existente</button>
          <button class="btn btn-primary" id="cv2-nc-nuevo">+ Crear producto nuevo</button>
        </div>
      </div>
    `;
    ge('cv2-nc-close')    ?.addEventListener('click', hideNewProductForm);
    ge('cv2-nc-cancel')   ?.addEventListener('click', hideNewProductForm);
    ge('cv2-nc-nuevo')    ?.addEventListener('click', () => showNewProductForm(codigo));
    ge('cv2-nc-vincular') ?.addEventListener('click', () => showLinkProductForm(codigo));
  }

  // Cierra/finaliza una fila pendiente: fija el producto real, recalcula
  // cantidad/costo contra SUS datos (no los que había supuesto el OCR), y
  // aprende el código de proveedor para la próxima compra de este proveedor.
  function confirmarItemCarrito(idx, datos) {
    const it = state.items[idx];
    if (!it) return;

    const producto = datos.productoId
      ? db().query(`SELECT * FROM productos WHERE id=?`, [datos.productoId])[0]
      : null;

    const udsPaq = producto ? (parseFloat(producto.unidades_por_paquete_compra) || 1) : 1;
    const costoPorBulto = parseFloat(it.costoPorBulto) || 0;

    it.productoId   = datos.productoId || null;
    it.barcode      = datos.barcode || '';
    it.nombre       = producto ? producto.nombre : it.nombre;
    it.unidadCompra = producto ? (producto.unidad_compra || 'Unidad') : it.unidadCompra;
    it.udsPaquete   = udsPaq;
    it.costoActual  = producto ? (parseFloat(producto.costo) || 0) : 0;
    it.costoNuevo   = window.SGA_Utils.roundMoney(udsPaq > 0 ? costoPorBulto / udsPaq : costoPorBulto);
    if (producto && producto.iva) it.iva = producto.iva;
    it.confirmado   = true;
    it.matchTentativoProductoId = null;

    // Aprender el matcheo (código de este proveedor → este producto) para la próxima compra
    if (state.proveedorId && it.codigoProveedor && datos.productoId) {
      CodigosProveedor.aprender(state.proveedorId, it.codigoProveedor, datos.productoId);
    }

    renderCart();
    updateConfirmBtn();
    enfocarSiguientePendiente();
  }

  function enfocarSiguientePendiente() {
    const idx = state.items.findIndex(i => i.confirmado === false);
    if (idx === -1) { ge('cv2-btn-confirmar')?.focus(); return; }
    const inp = document.querySelector(`.cv2-cart-row[data-idx="${idx}"] .cv2-codigo-scan`);
    if (inp) inp.focus();
  }

  // ── New product form ─────────────────────────────────────────────────────────
  function showNewProductForm(barcode) {
    const container = ge('cv2-new-prod-form');
    if (!container) return;

    // El proveedor se asigna solo desde la compra en curso (sin pedirlo acá,
    // ver investigación de mercado 6/10/2026: Square for Retail hace lo
    // mismo -- auto-asignar sin mostrar campo es el patrón ganador cuando el
    // contexto ya lo resuelve). Categoría SÍ se pide: a diferencia del
    // proveedor, no hay de dónde inferirla, y dejarla afuera era la otra
    // causa real de productos mal categorizados (pedido del dueño, mismo día).
    const categorias = db().query('SELECT id, nombre FROM categorias ORDER BY nombre');
    const catOptions = categorias.map(c =>
      `<option value="${esc(c.id)}">${esc(c.nombre)}</option>`
    ).join('');

    container.style.display = 'block';
    container.innerHTML = `
      <div class="cv2-new-prod-header">
        <span>Nuevo producto</span>
        <button class="cv2-new-prod-close" id="cv2-np-close" aria-label="Cerrar" title="Cerrar">×</button>
      </div>
      <div class="cv2-new-prod-body">
        <div class="cv2-field-row">
          <div class="cv2-field cv2-field-wide">
            <label>Nombre *</label>
            <input type="text" id="cv2-np-nombre" placeholder="Nombre del producto" autocomplete="off">
          </div>
        </div>
        <div class="cv2-field-row">
          <div class="cv2-field cv2-field-wide">
            <label>Categoría *</label>
            <select id="cv2-np-categoria">
              <option value="">— Elegir categoría —</option>
              ${catOptions}
            </select>
          </div>
        </div>
        <div class="cv2-field-row">
          <div class="cv2-field">
            <label>Unidad compra</label>
            <select id="cv2-np-unidad">
              ${UNIDADES_COMPRA.map(u => `<option value="${u}">${u}</option>`).join('')}
            </select>
          </div>
          <div class="cv2-field">
            <label>Uds/paquete</label>
            <input type="number" id="cv2-np-udspaq" value="1" min="1" step="1" style="width:70px">
          </div>
          <div class="cv2-field">
            <label>Costo/u *</label>
            <input type="number" id="cv2-np-costo" placeholder="0.00" min="0" step="any" style="width:90px">
          </div>
        </div>
        ${barcode ? `<div class="cv2-field-row"><span class="cv2-barcode-hint">Código: ${esc(barcode)}</span></div>` : ''}
        <div class="cv2-new-prod-footer">
          <button class="btn btn-ghost" id="cv2-np-cancel">Cancelar</button>
          <button class="btn btn-primary" id="cv2-np-crear">Crear y agregar</button>
        </div>
      </div>
    `;

    ge('cv2-np-close')  ?.addEventListener('click', hideNewProductForm);
    ge('cv2-np-cancel') ?.addEventListener('click', hideNewProductForm);
    ge('cv2-np-crear')  ?.addEventListener('click', () => submitNewProduct(barcode));
    ge('cv2-np-nombre') ?.focus();
  }

  function hideNewProductForm() {
    const c = ge('cv2-new-prod-form');
    if (c) { c.style.display = 'none'; c.innerHTML = ''; }
    const confirmandoIdx = state._confirmandoIdx;
    state._confirmandoIdx = null;
    if (confirmandoIdx != null) {
      const inp = document.querySelector(`.cv2-cart-row[data-idx="${confirmandoIdx}"] .cv2-codigo-scan`);
      if (inp) inp.focus();
    } else {
      ge('cv2-search')?.focus();
    }
  }

  function submitNewProduct(barcode) {
    const nombre     = ge('cv2-np-nombre')?.value.trim();
    const categoriaId = ge('cv2-np-categoria')?.value || null;
    const unidad = ge('cv2-np-unidad')?.value || 'Unidad';
    const udsPaq = parseFloat(ge('cv2-np-udspaq')?.value) || 1;
    const costo  = parseFloat(ge('cv2-np-costo')?.value);

    if (!nombre)              { alert('El nombre es obligatorio');  ge('cv2-np-nombre')?.focus(); return; }
    if (!categoriaId)         { alert('La categoría es obligatoria'); ge('cv2-np-categoria')?.focus(); return; }
    if (isNaN(costo) || costo < 0) { alert('Ingresá un costo válido'); ge('cv2-np-costo')?.focus();  return; }

    const confirmandoIdx = state._confirmandoIdx;
    const prodId = uuid();
    const ts     = nowISO();
    const user   = state.currentUser;

    try {
      // proveedor_principal_id = el de la compra en curso, sin preguntar
      // (pedido del dueño, 6/10/2026: productos creados al vuelo desde acá
      // quedaban sin proveedor asignado -- ver investigación de mercado,
      // Square/Odoo auto-asignan igual en este mismo flujo).
      const ins = db().run(`
        INSERT INTO productos
          (id, nombre, costo, costo_paquete, unidad_compra, unidades_por_paquete_compra,
           categoria_id, proveedor_principal_id, activo, sync_status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?)
      `, [prodId, nombre, costo, costo * udsPaq, unidad, udsPaq, categoriaId, state.proveedorId || null, ts]);

      if (!ins || ins.changes === 0) {
        alert('Error al crear el producto. Revisá la consola.');
        return;
      }
      db().registrarAltaPrecio(prodId, 'alta_compra');

      if (barcode && barcode.trim()) {
        db().run(`
          INSERT OR IGNORE INTO codigos_barras (id, producto_id, codigo, es_principal)
          VALUES (?, ?, ?, 1)
        `, [uuid(), prodId, barcode.trim()]);
      }
    } catch (e) {
      alert('Error al crear el producto: ' + e.message);
      return;
    }

    hideNewProductForm();
    if (confirmandoIdx != null) {
      confirmarItemCarrito(confirmandoIdx, { productoId: prodId, barcode: barcode || '' });
    } else {
      addToCart({ productoId: prodId, nombre, barcode: barcode || '', unidadCompra: unidad, udsPaquete: udsPaq, costoActual: costo, costoNuevo: costo, isNuevo: true });
    }
  }

  // ── Nuevo proveedor modal ────────────────────────────────────────────────────
  function showNuevoProveedorModal() {
    const COND_OPTS = ['Contado', '15 días', '30 días', '60 días', 'Consignación'];
    const condOpts  = COND_OPTS.map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join('');

    // Crear overlay si no existe
    let overlay = ge('cv2-prov-modal-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'cv2-prov-modal-overlay';
      overlay.className = 'cv2-prov-modal-overlay';
      document.body.appendChild(overlay);
    }

    overlay.innerHTML = `
      <div class="cv2-prov-modal">
        <div class="cv2-prov-modal-hdr">
          <span>Nuevo Proveedor</span>
          <button id="cv2-pm-close" class="cv2-prov-modal-close" aria-label="Cerrar" title="Cerrar">✕</button>
        </div>
        <div class="cv2-prov-modal-body">
          <div class="cv2-pm-field">
            <label>Razón social <span style="color:#f44336">*</span></label>
            <input type="text" id="cv2-pm-razon" class="cv2-pm-input" placeholder="Nombre del proveedor" autocomplete="off">
          </div>
          <div class="cv2-pm-field-row">
            <div class="cv2-pm-field">
              <label>CUIT</label>
              <input type="text" id="cv2-pm-cuit" class="cv2-pm-input" placeholder="20-12345678-9">
            </div>
            <div class="cv2-pm-field">
              <label>Condición de pago</label>
              <select id="cv2-pm-condicion" class="cv2-pm-input">
                <option value="">— Sin definir —</option>
                ${condOpts}
              </select>
            </div>
          </div>
          <div class="cv2-pm-field-row">
            <div class="cv2-pm-field">
              <label>Teléfono</label>
              <input type="text" id="cv2-pm-telefono" class="cv2-pm-input" placeholder="011 4444-5555">
            </div>
            <div class="cv2-pm-field">
              <label>Email</label>
              <input type="email" id="cv2-pm-email" class="cv2-pm-input" placeholder="ventas@proveedor.com">
            </div>
          </div>
          <div class="cv2-pm-field">
            <label>Nombre de contacto</label>
            <input type="text" id="cv2-pm-contacto" class="cv2-pm-input" placeholder="Nombre del vendedor">
          </div>
          <p id="cv2-pm-error" style="color:#f44336;font-size:13px;margin:6px 0 0;display:none"></p>
        </div>
        <div class="cv2-prov-modal-ftr">
          <button class="btn btn-ghost" id="cv2-pm-cancel">Cancelar</button>
          <button class="btn btn-primary" id="cv2-pm-save">+ Crear proveedor</button>
        </div>
      </div>
    `;
    overlay.style.display = 'flex';
    setTimeout(() => ge('cv2-pm-razon')?.focus(), 60);

    const close = () => { overlay.style.display = 'none'; overlay.innerHTML = ''; };
    ge('cv2-pm-close')?.addEventListener('click', close);
    ge('cv2-pm-cancel')?.addEventListener('click', close);
    overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

    const save = () => {
      const razon = (ge('cv2-pm-razon')?.value || '').trim();
      const errEl = ge('cv2-pm-error');
      if (!razon) {
        errEl.textContent = 'La razón social es obligatoria.';
        errEl.style.display = 'block';
        ge('cv2-pm-razon')?.focus();
        return;
      }
      errEl.style.display = 'none';

      const ts = nowISO();
      const id = uuid();
      db().run(`
        INSERT INTO proveedores
          (id, razon_social, cuit, telefono, email, contacto_nombre, condicion_pago, activo, sync_status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'pending', ?)
      `, [
        id, razon,
        (ge('cv2-pm-cuit')?.value     || '').trim() || null,
        (ge('cv2-pm-telefono')?.value || '').trim() || null,
        (ge('cv2-pm-email')?.value    || '').trim() || null,
        (ge('cv2-pm-contacto')?.value || '').trim() || null,
        ge('cv2-pm-condicion')?.value || null,
        ts,
      ]);

      close();
      // Auto-seleccionar el proveedor recién creado
      selectProveedor({ id, razon_social: razon });
      window.SGA_Utils.showNotification(`Proveedor "${razon}" creado y seleccionado`, 'success');
    };

    ge('cv2-pm-save')?.addEventListener('click', save);
    overlay.querySelectorAll('input').forEach(inp => {
      inp.addEventListener('keydown', e => { if (e.key === 'Enter') save(); });
    });
  }

  // ── Link product form ────────────────────────────────────────────────────────
  function showLinkProductForm(barcode) {
    const container = ge('cv2-new-prod-form');
    if (!container) return;

    container.style.display = 'block';
    container.innerHTML = `
      <div class="cv2-new-prod-header">
        <span>🔗 Vincular código a producto existente</span>
        <button class="cv2-new-prod-close" id="cv2-lp-close" aria-label="Cerrar" title="Cerrar">×</button>
      </div>
      <div class="cv2-new-prod-body">
        <div class="cv2-field-row">
          <div class="cv2-field cv2-field-wide">
            <label>Buscar producto existente (nombre o escanee otro código)</label>
            <div style="position:relative">
              <input type="text" id="cv2-lp-search" placeholder="Nombre o código de barras..." autocomplete="off"
                     style="width:100%;box-sizing:border-box">
              <div id="cv2-lp-dropdown" class="cv2-dropdown" style="display:none"></div>
            </div>
          </div>
        </div>
        ${barcode ? `<div class="cv2-field-row"><span class="cv2-barcode-hint">Código a vincular: ${esc(barcode)}</span></div>` : ''}
        <div id="cv2-lp-selected" style="display:none;padding:6px 0;font-size:13px;color:#1565c0;font-weight:500"></div>
        <div class="cv2-new-prod-footer">
          <button class="btn btn-ghost" id="cv2-lp-cancel">Cancelar</button>
          <button class="btn btn-primary" id="cv2-lp-vincular" disabled>Vincular y agregar</button>
        </div>
      </div>
    `;

    ge('cv2-lp-close')?.addEventListener('click', hideNewProductForm);
    ge('cv2-lp-cancel')?.addEventListener('click', hideNewProductForm);
    ge('cv2-lp-vincular')?.addEventListener('click', () => submitLinkProduct(barcode));

    // Autocomplete for existing products
    const lpSearch = ge('cv2-lp-search');
    const lpDd = ge('cv2-lp-dropdown');
    let lpResults = [];
    let lpSelected = null;
    let lpHighlight = -1;
    let lpQuerySaved = '';

    function lpSelectIdx(idx) {
      lpSelected = lpResults[idx];
      lpSearch.value = lpSelected.nombre;
      lpHighlight = -1;
      lpDd.style.display = 'none';
      const selEl = ge('cv2-lp-selected');
      if (selEl) { selEl.textContent = `Producto seleccionado: ${lpSelected.nombre}`; selEl.style.display = 'block'; }
      const btn = ge('cv2-lp-vincular');
      if (btn) btn.disabled = false;
    }

    lpSearch?.addEventListener('input', () => {
      const q = lpSearch.value.trim();
      lpQuerySaved = q;
      lpHighlight = -1;
      if (q.length < 2) { lpDd.style.display = 'none'; lpResults = []; return; }
      lpResults = Buscador.porTexto(q, { sucursalId: state.currentUser?.sucursal_id, limite: 15 })
        .map(r => ({ ...r, barcode: r.codigo }));
      if (!lpResults.length) { lpDd.style.display = 'none'; return; }
      lpDd.innerHTML = lpResults.map((r, i) => `
        <div class="cv2-dd-item" data-i="${i}">
          <span class="cv2-dd-nombre">${esc(r.nombre)}</span>
          <span class="cv2-dd-meta">${esc(r.unidad_compra || 'Unidad')} · ${fmt$(r.costo)}</span>
        </div>
      `).join('');
      lpDd.style.display = 'block';
    });

    lpSearch?.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!lpResults.length) return;
        lpHighlight = Math.min(lpHighlight + 1, lpResults.length - 1);
        scrollHighlight('cv2-lp-dropdown', lpHighlight);
        lpSearch.value = lpResults[lpHighlight]?.nombre ?? lpQuerySaved;
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!lpResults.length) return;
        lpHighlight = Math.max(lpHighlight - 1, -1);
        scrollHighlight('cv2-lp-dropdown', lpHighlight);
        lpSearch.value = lpHighlight >= 0 ? (lpResults[lpHighlight]?.nombre ?? lpQuerySaved) : lpQuerySaved;
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (lpHighlight >= 0 && lpResults[lpHighlight]) {
          lpSelectIdx(lpHighlight);
        } else if (lpResults.length === 1) {
          lpSelectIdx(0);
        }
      } else if (e.key === 'Escape') {
        lpDd.style.display = 'none';
        lpHighlight = -1;
      }
    });

    lpDd?.addEventListener('click', e => {
      const item = e.target.closest('.cv2-dd-item');
      if (!item) return;
      const idx = parseInt(item.dataset.i);
      if (isNaN(idx)) return;
      lpSelectIdx(idx);
    });

    lpSearch?.focus();

    // Store selected product reference for submitLinkProduct
    container._lpGetSelected = () => lpSelected;
  }

  function submitLinkProduct(barcode) {
    const container = ge('cv2-new-prod-form');
    const prod = container?._lpGetSelected?.();
    if (!prod) { alert('Seleccioná un producto de la lista'); ge('cv2-lp-search')?.focus(); return; }
    if (!barcode || !barcode.trim()) { alert('No hay código para vincular'); return; }

    const confirmandoIdx = state._confirmandoIdx;
    const ts = nowISO();
    try {
      // Check if barcode already exists to avoid duplicate
      const existing = db().query(
        `SELECT id FROM codigos_barras WHERE codigo = ? LIMIT 1`,
        [barcode.trim()]
      );
      if (existing.length === 0) {
        db().run(`
          INSERT OR IGNORE INTO codigos_barras (id, producto_id, codigo, es_principal)
          VALUES (?, ?, ?, 0)
        `, [uuid(), prod.id, barcode.trim()]);
        db().run(`UPDATE productos SET sync_status='pending', updated_at=? WHERE id=?`, [ts, prod.id]);
      }
    } catch (e) {
      alert('Error al vincular el código: ' + e.message);
      return;
    }

    hideNewProductForm();
    if (confirmandoIdx != null) {
      confirmarItemCarrito(confirmandoIdx, { productoId: prod.id, barcode });
    } else {
      addToCart({
        productoId:   prod.id,
        nombre:       prod.nombre,
        barcode:      barcode,
        unidadCompra: prod.unidad_compra || 'Unidad',
        udsPaquete:   parseFloat(prod.unidades_por_paquete_compra) || 1,
        costoActual:  parseFloat(prod.costo) || 0,
        costoNuevo:   parseFloat(prod.costo) || 0,
        iva:          prod.iva || '',
      });
    }
    window.SGA_Utils.showNotification(`Código vinculado a "${prod.nombre}"`, 'success');
  }

  // ── Proveedor search ─────────────────────────────────────────────────────────
  function searchProveedores(q) {
    if (!q || !q.trim()) return [];
    const like = `%${q.trim()}%`;
    return db().query(
      `SELECT id, razon_social, alias, condicion_iva, agente_retencion_iva, agente_retencion_iibb, condicion_compra
       FROM proveedores WHERE activo=1 AND COALESCE(tipo_proveedor,'mercaderia')='mercaderia' AND (razon_social LIKE ? OR alias LIKE ?) LIMIT 10`,
      [like, like]
    );
  }

  function renderProvDropdown() {
    const dd      = ge('cv2-prov-dropdown');
    const results = state.provResults;
    if (!dd) return;
    if (!results.length) { dd.style.display = 'none'; return; }
    dd.style.display = 'block';
    dd.innerHTML = results.map((r, i) => `
      <div class="cv2-dd-item ${i === state.provHighlight ? 'cv2-dd-item-hl' : ''}" data-i="${i}">
        ${esc(r.razon_social)}
      </div>
    `).join('');
  }

  function selectProveedor(prov) {
    state.proveedorId     = prov.id;
    state.proveedorNombre = prov.razon_social;
    state.proveedorSaldo  = getProveedorSaldo(prov.id);
    state.proveedorCreditoDisponible = getCreditoDisponibleProveedor(prov.id);
    state.aplicarSaldo    = state.proveedorCreditoDisponible > 0.01;

    // Store fiscal info for badges
    state.proveedorCondicionIva  = prov.condicion_iva  || null;
    state.proveedorAgRetIva      = prov.agente_retencion_iva  ? 1 : 0;
    state.proveedorAgRetIibb     = prov.agente_retencion_iibb ? 1 : 0;

    // Pre-fill condicion_compra from provider default (user can change it)
    if (prov.condicion_compra && !state.condicionCompra) {
      state.condicionCompra = prov.condicion_compra;
      const sel = ge('cv2-condicion-compra');
      if (sel) sel.value = prov.condicion_compra;
      renderCabeceraFields();
    }

    state.provResults   = [];
    state.provHighlight = -1;

    const inp = ge('cv2-prov-search');
    if (inp) { inp.value = ''; inp.style.display = 'none'; }

    const dd = ge('cv2-prov-dropdown');
    if (dd) dd.style.display = 'none';

    const card   = ge('cv2-prov-card');
    const nameEl = ge('cv2-prov-nombre');
    if (card)   card.style.display = 'flex';
    if (nameEl) nameEl.textContent = prov.razon_social;

    renderFiscalBadges();

    // Move focus to condicion_compra if not set, else to factura-pv
    if (!state.condicionCompra) {
      ge('cv2-condicion-compra')?.focus();
    } else {
      ge('cv2-factura-pv')?.focus();
    }
  }

  function clearProveedor() {
    state.proveedorId            = null;
    state.proveedorNombre        = null;
    state.proveedorSaldo         = 0;
    state.proveedorCreditoDisponible = 0;
    state.aplicarSaldo           = false;
    state.proveedorCondicionIva  = null;
    state.proveedorAgRetIva      = 0;
    state.proveedorAgRetIibb     = 0;

    const card = ge('cv2-prov-card');
    if (card) card.style.display = 'none';

    const inp = ge('cv2-prov-search');
    if (inp) { inp.value = ''; inp.style.display = 'block'; inp.focus(); }

    renderFiscalBadges();
  }

  // ── Pause / Resume ───────────────────────────────────────────────────────────
  function pausar() {
    if (!state.items.length) {
      window.SGA_Utils.showNotification('No hay productos para pausar', 'warning');
      return false;
    }

    const snapshot = JSON.stringify({
      proveedorId:         state.proveedorId,
      proveedorNombre:     state.proveedorNombre,
      condicionPago:       state.condicionPago,
      condicionCompra:     state.condicionCompra,
      facturaPv:           state.facturaPv,
      numeroFactura:       state.numeroFactura,
      fecha:               state.fecha,
      fechaVencimiento:    state.fechaVencimiento,
      totalFactura:        state.totalFactura,
      subtotalNeto:        state.subtotalNeto,
      iva105:              state.iva105,
      iva21:               state.iva21,
      impInterno:          state.impInterno,
      percepcionIva:       state.percepcionIva,
      percepcionIibb:      state.percepcionIibb,
      proveedorCondicionIva:  state.proveedorCondicionIva,
      proveedorAgRetIva:      state.proveedorAgRetIva,
      proveedorAgRetIibb:     state.proveedorAgRetIibb,
      items:               state.items,
      pendingAjustes:      state.pendingAjustes,
      // Sin esto, retomar una compra pausada a mitad de una vinculación de
      // remito la confirmaba como si fuera independiente: el remito nunca se
      // marcaba 'facturado' (quedaba "pendiente" para siempre) y el stock de
      // los ítems deRemito se volvía a sumar al confirmar (doble conteo, ya
      // lo había sumado el remito al cargarse). Caveat detectado el 24/9/2026
      // al agregar "sumar productos al vincular", confirmado como bug real en
      // producción el 8/10/2026 (caso La Serenisima).
      vinculandoRemitoId:  state.vinculandoRemitoId,
      remitoNumero:        state.remitoNumero,
    });

    const ts   = nowISO();
    const user = state.currentUser;

    try {
      if (state.pausadaId) {
        db().run(
          `UPDATE compras_pausadas
           SET snapshot=?, proveedor_nombre=?, num_items=?, total_estimado=?, updated_at=?,
               sync_status='pending'
           WHERE id=?`,
          [snapshot, state.proveedorNombre || '', state.items.length, calcMontoFactura(), ts, state.pausadaId]
        );
      } else {
        const id = uuid();
        db().run(
          `INSERT INTO compras_pausadas
             (id, sucursal_id, usuario_id, snapshot, proveedor_nombre, num_items, total_estimado, created_at, updated_at, sync_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
          [id, user.sucursal_id, user.id, snapshot,
           state.proveedorNombre || '', state.items.length, calcMontoFactura(), ts, ts]
        );
        state.pausadaId = id;
      }
    } catch (e) {
      alert('Error al pausar: ' + e.message);
      return false;
    }

    window.SGA_Sync?.pushPending?.();
    window.SGA_Utils.showNotification('Compra pausada', 'success');
    resetToNew();
    return true;
  }

  // Casi siempre se pausa porque entró un cliente: el POS abre la venta nueva directamente.
  // En Admin-POS no se vende, así que ahí solo se pausa.
  const textoPausar = () => window.ADMIN_MODE ? '⏸ Pausar · Retomar después' : '⏸ Pausar + nueva venta';
  function irAVentaNueva() {
    window.location.hash = window.ADMIN_MODE ? '#pos' : '#pos/nueva-venta';
  }

  function resetToNew() {
    state.editandoCompraId      = null;
    state.editandoRemitoId      = null;
    state.editandoSucursalId    = null;
    state.proveedorId           = null;
    state.proveedorNombre       = null;
    state.proveedorSaldo        = 0;
    state.proveedorCreditoDisponible = 0;
    state.aplicarSaldo          = false;
    state.condicionPago         = 'pendiente';
    state.condicionCompra       = '';
    state.facturaPv             = '';
    state.numeroFactura         = '';
    state.fecha                 = todayDate();
    state.fechaVencimiento      = '';
    state.totalFactura          = 0;
    state.subtotalNeto          = 0;
    state.iva105                = 0;
    state.iva21                 = 0;
    state.impInterno            = 0;
    state.percepcionIva         = 0;
    state.percepcionIibb        = 0;
    state.proveedorCondicionIva = null;
    state.proveedorAgRetIva     = 0;
    state.proveedorAgRetIibb    = 0;
    state.items                 = [];
    state.pendingAjustes        = [];
    state.pausadaId             = null;
    state.ajustePendienteId     = null;

    // Reset cabecera UI
    const card = ge('cv2-prov-card');
    if (card) card.style.display = 'none';
    const provInp = ge('cv2-prov-search');
    if (provInp) { provInp.value = ''; provInp.style.display = 'block'; }

    const condSel = ge('cv2-condicion-compra');
    if (condSel) condSel.value = '';
    const pvInp = ge('cv2-factura-pv');
    if (pvInp) pvInp.value = '';
    const facturaInp = ge('cv2-factura');
    if (facturaInp) facturaInp.value = '';
    const fechaInp = ge('cv2-fecha');
    if (fechaInp) fechaInp.value = todayDate();
    const vencInp = ge('cv2-fecha-vencimiento');
    if (vencInp) vencInp.value = '';
    const tfInp = ge('cv2-total-factura');
    if (tfInp) tfInp.value = '';
    ['cv2-subtotal-neto','cv2-iva-105','cv2-iva-21','cv2-imp-interno',
     'cv2-percepcion-iva','cv2-percepcion-iibb'].forEach(id => {
      const inp = ge(id); if (inp) inp.value = '';
    });
    renderFiscalBadges();
    renderCabeceraFields();

    renderCart();
    updateConfirmBtn();
    updatePausadasBtn();
    state.metodoCarga = null;
    showMetodoCarga();
  }

  function loadPausadas() {
    return db().query(
      `SELECT * FROM compras_pausadas WHERE sucursal_id=? ORDER BY updated_at DESC`,
      [state.currentUser.sucursal_id]
    );
  }

  function showPausadasOverlay() {
    const pausadas = loadPausadas();
    if (!pausadas.length) {
      window.SGA_Utils.showNotification('No hay compras pausadas', 'info');
      return;
    }
    const overlay  = ge('cv2-pausadas-overlay');
    const listEl   = ge('cv2-pausadas-list');
    if (!overlay || !listEl) return;

    listEl.innerHTML = pausadas.map(p => {
      const fecha = p.updated_at ? p.updated_at.slice(0, 10) : '';
      return `
        <div class="cv2-pausada-item">
          <div class="cv2-pausada-info">
            <strong>${esc(p.proveedor_nombre || 'Sin proveedor')}</strong>
            <span>${p.num_items} producto${p.num_items !== 1 ? 's' : ''} · ${fmt$(p.total_estimado)}</span>
            <span class="cv2-pausada-date">${fecha}</span>
          </div>
          <div class="cv2-pausada-actions">
            <button class="btn btn-primary btn-sm" data-action="resume" data-id="${p.id}">Retomar</button>
            <button class="btn btn-ghost  btn-sm" data-action="delete" data-id="${p.id}">Eliminar</button>
          </div>
        </div>
      `;
    }).join('');

    overlay.style.display = 'flex';
  }

  function resumir(pausadaId) {
    const row = db().query(`SELECT * FROM compras_pausadas WHERE id=?`, [pausadaId])[0];
    if (!row) return;

    let snap;
    try { snap = JSON.parse(row.snapshot); }
    catch (e) { alert('Error al leer la compra pausada'); return; }

    state.proveedorId      = snap.proveedorId      || null;
    state.proveedorNombre  = snap.proveedorNombre  || null;
    state.condicionPago    = snap.condicionPago    || 'pendiente';
    state.condicionCompra  = snap.condicionCompra  || '';
    state.facturaPv        = snap.facturaPv        || '';
    state.numeroFactura    = snap.numeroFactura    || '';
    state.fecha            = snap.fecha            || todayDate();
    state.fechaVencimiento = snap.fechaVencimiento || '';
    state.totalFactura     = snap.totalFactura     || 0;
    state.subtotalNeto     = snap.subtotalNeto     || 0;
    state.iva105           = snap.iva105           || 0;
    state.iva21            = snap.iva21            || 0;
    state.impInterno       = snap.impInterno       || 0;
    state.percepcionIva    = snap.percepcionIva    || 0;
    state.percepcionIibb   = snap.percepcionIibb   || 0;
    state.proveedorCondicionIva  = snap.proveedorCondicionIva  || null;
    state.proveedorAgRetIva      = snap.proveedorAgRetIva      || 0;
    state.proveedorAgRetIibb     = snap.proveedorAgRetIibb     || 0;
    state.items            = snap.items            || [];
    state.pendingAjustes   = snap.pendingAjustes    || [];
    state.vinculandoRemitoId = snap.vinculandoRemitoId || null;
    state.remitoNumero      = snap.remitoNumero       || '';
    state.pausadaId        = pausadaId;

    if (state.proveedorId) {
      state.proveedorSaldo = getProveedorSaldo(state.proveedorId);
      state.proveedorCreditoDisponible = getCreditoDisponibleProveedor(state.proveedorId);
      state.aplicarSaldo   = state.proveedorCreditoDisponible > 0.01;
    }

    // Restore proveedor card
    const card   = ge('cv2-prov-card');
    const nameEl = ge('cv2-prov-nombre');
    const provInp = ge('cv2-prov-search');
    if (state.proveedorNombre) {
      if (card)    card.style.display = 'flex';
      if (nameEl)  nameEl.textContent = state.proveedorNombre;
      if (provInp) provInp.style.display = 'none';
    }

    // Restore cabecera form fields
    const pvInp = ge('cv2-factura-pv');
    if (pvInp) pvInp.value = state.facturaPv;
    const facturaInp = ge('cv2-factura');
    if (facturaInp) facturaInp.value = state.numeroFactura;
    const fechaInp = ge('cv2-fecha');
    if (fechaInp) fechaInp.value = state.fecha;
    const vencInp = ge('cv2-fecha-vencimiento');
    if (vencInp) vencInp.value = state.fechaVencimiento;
    const condSel = ge('cv2-condicion-compra');
    if (condSel) condSel.value = state.condicionCompra;
    const tfInp = ge('cv2-total-factura');
    if (tfInp) tfInp.value = state.totalFactura > 0 ? formatARS(state.totalFactura) : '';
    const fiscalMap = {
      'cv2-subtotal-neto': state.subtotalNeto,
      'cv2-iva-105':       state.iva105,
      'cv2-iva-21':        state.iva21,
      'cv2-imp-interno':   state.impInterno,
      'cv2-percepcion-iva':  state.percepcionIva,
      'cv2-percepcion-iibb': state.percepcionIibb,
    };
    for (const [id, val] of Object.entries(fiscalMap)) {
      const inp = ge(id);
      if (inp) inp.value = val > 0 ? formatARS(val) : '';
    }
    renderFiscalBadges();
    renderCabeceraFields();

    ge('cv2-pausadas-overlay').style.display = 'none';

    renderCart();
    updatePausadasBtn();

    window.SGA_Utils.showNotification(`Compra de ${state.proveedorNombre || 'proveedor'} retomada`, 'success');
    showCarrito();
  }

  // ── Editar una compra ya confirmada (desde Operaciones de Stock) ────────────
  // Mismo patrón que resumir() (compras pausadas), pero cargando desde
  // `compras`/`compra_items` en vez de un snapshot en compras_pausadas, y
  // aterrizando en la cabecera (no directo al carrito) — el usuario pidió
  // poder revisar/corregir primero los datos de cabecera.
  function cargarCompraParaEditar(compraId) {
    const compra = db().query(`SELECT * FROM compras WHERE id=?`, [compraId])[0];
    if (!compra) { alert('Compra no encontrada'); window.location.hash = 'operaciones_stock'; return; }

    // Defensa en profundidad: en el POS (no admin) solo se puede editar una
    // compra de la sesión de caja que está abierta ahora — repetir acá la
    // misma regla que ya decide si el botón "Editar" aparece en el
    // historial, por si se llega a este punto por otro camino (ej. una
    // pestaña vieja con la caja ya cerrada).
    if (!window.ADMIN_MODE) {
      if (!window.SGA_Permisos?.can('can_editar_compras_caja')) {
        alert('No tenés permiso para editar compras.');
        window.location.hash = 'operaciones_stock';
        return;
      }
      // Misma regla que decide si aparece el botón en el historial: sesión de
      // caja abierta, abierta HOY, y la compra cargada en esa sesión.
      const sesionActiva = getSesionActiva(state.currentUser.sucursal_id);
      const sesionEsDeHoy = !!sesionActiva &&
        (sesionActiva.fecha_apertura || '').slice(0, 10) === todayDate();
      if (!sesionEsDeHoy || compra.sesion_caja_id !== sesionActiva.id) {
        alert('Solo se pueden editar las compras cargadas en la caja de hoy.');
        window.location.hash = 'operaciones_stock';
        return;
      }
    }

    const prov = compra.proveedor_id
      ? db().query(`SELECT id, razon_social, condicion_iva, agente_retencion_iva, agente_retencion_iibb FROM proveedores WHERE id=?`, [compra.proveedor_id])[0]
      : null;

    const rows = db().query(`
      SELECT ci.id AS ci_id, ci.producto_id, ci.cantidad, ci.costo_unitario, ci.costo_anterior,
             ci.unidad_compra, ci.unidades_por_paquete, ci.descuento_pct, ci.descuento_monto,
             ci.iva, ci.tipo, ci.subtotal, ci.concepto,
             p.nombre AS producto_nombre, cb.codigo AS barcode
      FROM compra_items ci
      LEFT JOIN productos p ON p.id = ci.producto_id
      LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
      WHERE ci.compra_id = ?
      GROUP BY ci.id
      ORDER BY p.nombre
    `, [compraId]);

    state.items = rows.map(r => {
      if (r.tipo === 'envio' || r.tipo === 'descuento') {
        return {
          _ciId: r.ci_id, tipo: r.tipo, productoId: null,
          concepto: r.concepto || (r.tipo === 'envio' ? 'Envío' : 'Descuento (pronto pago, etc.)'),
          monto: Math.abs(parseFloat(r.subtotal) || 0), iva: r.iva || '',
        };
      }
      return {
        _ciId: r.ci_id, productoId: r.producto_id, nombre: r.producto_nombre || '(producto eliminado)',
        barcode: r.barcode || '', unidadCompra: r.unidad_compra || 'Unidad',
        udsPaquete: parseFloat(r.unidades_por_paquete) || 1,
        costoActual: parseFloat(r.costo_anterior) || 0, costoNuevo: parseFloat(r.costo_unitario) || 0,
        cantidad: parseFloat(r.cantidad) || 0,
        descuento: parseFloat(r.descuento_pct) || 0, descuentoMonto: parseFloat(r.descuento_monto) || 0,
        iva: r.iva || '', esMuestra: r.tipo === 'muestra',
      };
    });

    state.editandoCompraId = compraId;
    // El stock hay que ajustarlo en la MISMA sucursal de la compra original,
    // no en la del usuario que está editando ahora (puede ser otra: admin
    // editando desde su casa una compra que se hizo en el local).
    state.editandoSucursalId = compra.sucursal_id;
    state.proveedorId        = compra.proveedor_id;
    state.proveedorNombre    = prov?.razon_social || '(proveedor eliminado)';
    state.proveedorCondicionIva  = prov?.condicion_iva || null;
    state.proveedorAgRetIva      = prov?.agente_retencion_iva  ? 1 : 0;
    state.proveedorAgRetIibb     = prov?.agente_retencion_iibb ? 1 : 0;
    state.condicionPago    = compra.condicion_pago || 'pendiente';
    state.condicionCompra  = compra.condicion_compra || '';
    state.facturaPv        = compra.factura_pv || '';
    state.numeroFactura    = compra.numero_factura || '';
    state.fecha             = compra.fecha ? compra.fecha.slice(0, 10) : todayDate();
    state.fechaVencimiento = '';
    state.totalFactura     = parseFloat(compra.total_factura) || 0;
    state.subtotalNeto     = parseFloat(compra.subtotal_neto) || 0;
    state.iva105           = parseFloat(compra.iva_105) || 0;
    state.iva21            = parseFloat(compra.iva_21) || 0;
    state.impInterno       = parseFloat(compra.imp_interno) || 0;
    state.percepcionIva    = parseFloat(compra.percepcion_iva) || 0;
    state.percepcionIibb   = parseFloat(compra.percepcion_iibb) || 0;
    state.modoRemito         = false;
    state.vinculandoRemitoId = null;
    state.pausadaId           = null;
    state.ajustePendienteId   = null;
    state.aplicarSaldo        = false; // el crédito ya aplicado (si lo hay) no se vuelve a tocar acá
    state.proveedorSaldo             = state.proveedorId ? getProveedorSaldo(state.proveedorId) : 0;
    state.proveedorCreditoDisponible = state.proveedorId ? getCreditoDisponibleProveedor(state.proveedorId) : 0;

    // Proveedor card
    const card   = ge('cv2-prov-card');
    const nameEl = ge('cv2-prov-nombre');
    const provInp = ge('cv2-prov-search');
    if (state.proveedorNombre) {
      if (card)    card.style.display = 'flex';
      if (nameEl)  nameEl.textContent = state.proveedorNombre;
      if (provInp) provInp.style.display = 'none';
    }

    // Cabecera
    const pvInp = ge('cv2-factura-pv');
    if (pvInp) pvInp.value = state.facturaPv;
    const facturaInp = ge('cv2-factura');
    if (facturaInp) facturaInp.value = state.numeroFactura;
    const fechaInp = ge('cv2-fecha');
    if (fechaInp) fechaInp.value = state.fecha;
    const condSel = ge('cv2-condicion-compra');
    if (condSel) condSel.value = state.condicionCompra;
    const tfInp = ge('cv2-total-factura');
    if (tfInp) tfInp.value = state.totalFactura > 0 ? formatARS(state.totalFactura) : '';
    const fiscalMap = {
      'cv2-subtotal-neto': state.subtotalNeto, 'cv2-iva-105': state.iva105, 'cv2-iva-21': state.iva21,
      'cv2-imp-interno': state.impInterno, 'cv2-percepcion-iva': state.percepcionIva, 'cv2-percepcion-iibb': state.percepcionIibb,
    };
    for (const [id, val] of Object.entries(fiscalMap)) {
      const inp = ge(id);
      if (inp) inp.value = val > 0 ? formatARS(val) : '';
    }
    renderFiscalBadges();
    renderCabeceraFields();
    renderCart();

    // Banner + botones: dejar en claro que se está editando, no cargando una compra nueva
    const editBanner = ge('cv2-editando-banner');
    if (editBanner) {
      editBanner.style.display = 'flex';
      editBanner.textContent = `✏️ Editando compra de ${state.proveedorNombre} del ${state.fecha.split('-').reverse().join('/')} — los cambios van a ajustar el stock y, si corresponde, el costo del producto.`;
    }
    const headerTitle = document.querySelector('.cv2-header-title');
    if (headerTitle) headerTitle.textContent = 'Compras — Editando Compra';
    ge('cv2-btn-pausadas')?.style.setProperty('display', 'none');
    actualizarBtnPausar();
    ge('cv2-btn-remitos-pendientes')?.style.setProperty('display', 'none');

    window.SGA_Utils.showNotification('Compra cargada para editar', 'info');
    showCabecera();
  }

  function deletePausada(id) {
    if (!confirm('¿Eliminar esta compra pausada?')) return;
    db().run(`DELETE FROM compras_pausadas WHERE id=?`, [id]);
    window.SGA_DB.registrarEliminacion('compras_pausadas', id); // con marca: que no reaparezca desde otra compu
    window.SGA_Sync?.pushPending?.();
    if (state.pausadaId === id) state.pausadaId = null;

    const item = document.querySelector(`.cv2-pausada-item:has([data-id="${id}"])`);
    if (item) item.remove();

    updatePausadasBtn();

    const remaining = ge('cv2-pausadas-list')?.querySelectorAll('.cv2-pausada-item').length || 0;
    if (!remaining) ge('cv2-pausadas-overlay').style.display = 'none';
  }

  function updatePausadasBtn() {
    const btn = ge('cv2-btn-pausadas');
    if (!btn) return;
    const count = loadPausadas().length;
    btn.textContent = count > 0 ? `Pausadas (${count})` : 'Pausadas';
  }

  // ── Volver modal ─────────────────────────────────────────────────────────────
  // Destino al salir de compras_v2: al POS normalmente, pero si se estaba
  // editando una compra ya confirmada hay que volver al historial de donde
  // vino (Operaciones de Stock) — #pos no tiene sentido en ese contexto.
  // Editar un remito pendiente también termina (guardando o descartando) en
  // Operaciones de Stock: es una operación de stock, no una compra nueva. Al
  // ser una navegación real, el router reinicia el módulo entero, así que no
  // hace falta restaurar a mano banner/título/botones que el editor tocó.
  function salirCompras() {
    window.location.hash = (state.editandoCompraId || state.editandoRemitoId) ? 'operaciones_stock' : '#pos';
  }

  function showVolverModal() {
    if (!state.items.length) {
      salirCompras();
      return;
    }
    const overlay    = ge('cv2-volver-overlay');
    const summaryEl  = ge('cv2-volver-summary');
    if (summaryEl) {
      const n = state.items.length;
      summaryEl.textContent = `${n} ${n === 1 ? 'artículo' : 'artículos'} — ${fmt$(calcMontoAdeudado())}`;
    }
    const pausarOpt = ge('cv2-volver-pausar');
    if (pausarOpt) pausarOpt.style.display = (state.editandoCompraId || state.editandoRemitoId) ? 'none' : '';
    if (overlay) overlay.style.display = 'flex';
  }

  function hideVolverModal() {
    const overlay = ge('cv2-volver-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  // ── Review screen (paso previo al commit) ────────────────────────────────────
  function siguiente() {
    if (!state.proveedorId)  { alert('Seleccioná un proveedor'); ge('cv2-prov-search')?.focus(); return; }
    if (!state.items.length) { alert('Agregá al menos un producto'); ge('cv2-search')?.focus();   return; }

    if (state.modoRemito) {
      commitRemito();
      return;
    }

    const revConfirmBtn = ge('cv2-rev-btn-confirmar');
    if (revConfirmBtn) revConfirmBtn.textContent = state.editandoCompraId ? '💾 Guardar Cambios · F10' : '✓ Confirmar Ingreso · F10';

    const neto        = calcNetoParaControl(); // carrito pre-impuestos (neto del interno en Factura A), para el chequeo contra la cabecera
    // Lo que VALE la compra, no lo que queda a pagar. Antes esto mostraba
    // calcMontoAdeudado(), que descuenta el credito del proveedor aplicado: con
    // un credito que cubria la compra, la pantalla de confirmacion decia
    // "Total Compra $0,00" y parecia que se estaba ingresando mercaderia gratis.
    const totalCompra = calcMontoFactura();
    const factStr = state.facturaPv && state.numeroFactura
      ? `${state.facturaPv}-${state.numeroFactura}`
      : (state.numeroFactura || state.facturaPv || '—');
    const condStr = state.condicionPago === 'efectivo' ? 'Contado' : 'Cta. Cte.';
    const fechaFmt = (() => {
      const [y, m, d] = (state.fecha || '').split('-');
      return d && m && y ? `${d}/${m}/${y}` : (state.fecha || '—');
    })();
    const control  = isFacturaA() ? state.subtotalNeto : state.totalFactura;
    const mismatch = neto > 0.001 && control > 0.001 && Math.abs(control - neto) > TOLERANCIA_CONTROL;

    // Form bar
    const formBar = ge('cv2-rev-form-bar');
    if (formBar) {
      formBar.innerHTML = `
        <div class="cv2-rev-fb-field">
          <div class="cv2-rev-fb-label">Proveedor</div>
          <div class="cv2-rev-fb-value">${esc(state.proveedorNombre || '—')}</div>
        </div>
        <div class="cv2-rev-fb-field">
          <div class="cv2-rev-fb-label">Nro. Factura</div>
          <div class="cv2-rev-fb-value">${esc(factStr)}</div>
        </div>
        <div class="cv2-rev-fb-field">
          <div class="cv2-rev-fb-label">Fecha</div>
          <div class="cv2-rev-fb-value">${esc(fechaFmt)}</div>
        </div>
        <div class="cv2-rev-fb-field">
          <div class="cv2-rev-fb-label">Cond. Compra</div>
          <div class="cv2-rev-fb-value">${esc(state.condicionCompra || '—')}</div>
        </div>
        <div class="cv2-rev-fb-field">
          <div class="cv2-rev-fb-label">Condición de Pago</div>
          <div class="cv2-rev-fb-value">${esc(condStr)}</div>
        </div>
        <div class="cv2-rev-total-block">
          <div class="cv2-rev-total-label">Total Compra</div>
          <div class="cv2-rev-total-value">${fmt$(totalCompra)}</div>
          ${mismatch ? `<div class="cv2-rev-mismatch">⚠ No coincide con ${isFacturaA() ? 'Subtotal Neto' : 'Total Factura'} (${fmt$(control)})</div>` : ''}
        </div>
      `;
    }

    // Items table
    const tbody = ge('cv2-rev-tbody');
    if (tbody) {
      tbody.innerHTML = state.items.map((it, i) => {
        const subtotal = itemSubtotal(it);

        if (isAjuste(it)) {
          return `<tr>
            <td class="c">${i + 1}</td>
            <td>—</td>
            <td>${it.tipo === 'envio' ? '🚚' : '🏷️'} ${esc(it.concepto || '')}</td>
            <td class="c">—</td>
            <td class="c">—</td>
            <td class="c">—</td>
            <td class="r">—</td>
            <td class="r">—</td>
            <td class="r"><strong>${it.tipo === 'descuento' && subtotal !== 0 ? '− ' : ''}${fmt$(Math.abs(subtotal))}</strong></td>
            <td class="c">—</td>
          </tr>`;
        }

        const cant    = parseFloat(it.cantidad)   || 0;
        const udsPaq  = parseFloat(it.udsPaquete) || 1;
        const cantUds = cant * udsPaq;
        const costo   = costoUsado(it);
        const descPct = Math.min(100, Math.max(0, parseFloat(it.descuento) || 0));
        return `<tr>
          <td class="c">${i + 1}</td>
          <td>${esc(it.barcode || '—')}</td>
          <td>${esc(it.nombre)}${it.esMuestra ? ' <span style="font-size:10px;font-weight:700;color:#6a1fc9">🎁 Muestra</span>' : ''}
            <span id="cv2-rev-badge-${i}"></span>
          </td>
          <td class="c">${cant}</td>
          <td class="c">${udsPaq}</td>
          <td class="c"><strong>${cantUds}</strong></td>
          <td class="r">${fmt$(costo)}</td>
          <td class="r">${descPct > 0.001 ? descPct.toFixed(1) + '%' : '—'}</td>
          <td class="r"><strong>${fmt$(subtotal)}</strong></td>
          <td class="c cv2-rev-acciones-cell">
            <div class="cv2-rev-acc-btns">
              <button type="button" class="cv2-rev-btn-acc" data-rev-menu="familia" data-rev-idx="${i}"
                      aria-haspopup="menu" aria-expanded="false"
                      title="Asociar sustituto o asignar madre">👪 Familia</button>
              <button type="button" class="cv2-rev-btn-acc" data-rev-menu="desinc" data-rev-idx="${i}"
                      aria-haspopup="menu" aria-expanded="false"
                      title="Rotura, consumo o producto no entregado">📦 Desincorporar</button>
            </div>
          </td>
        </tr>`;
      }).join('');

      // Repinta los chips de ajuste pendiente por si se volvió del Carrito y
      // se regresó a Revisión (o se retomó una compra pausada) con ajustes
      // ya encolados.
      state.items.forEach((_, i) => pintarBadgeAjuste(i));
    }

    // Show overlay
    const overlay = ge('cv2-review-overlay');
    if (overlay) overlay.style.display = 'flex';
  }

  function hideReviewOverlay() {
    const overlay = ge('cv2-review-overlay');
    if (overlay) overlay.style.display = 'none';
  }

  // ── Acciones rápidas por fila (Revisión: sustituto / madre / ajuste) ────────────
  //
  // Pedido del usuario: para los productos recién ingresados, resolver desde
  // la misma fila lo que hoy obliga a ir a otra pantalla. Sustituto y madre
  // aplican al instante -- no hay precedente de aprobación para ninguna de
  // las dos en ningún lado del código. El ajuste de stock es distinto: queda
  // encolado en state.pendingAjustes hasta Confirmar Ingreso (ver más abajo),
  // y aunque se confirme la compra el stock no se toca hasta que el admin lo
  // aprueba desde Aprobaciones Pendientes.

  // Dos botones por fila en vez de un "⋯" que no dejaba claro qué había
  // adentro: "Familia" (sustituto / madre) y "Desincorporar" (rotura /
  // consumo / producto no entregado). Cada uno abre su propio menú.
  const MOTIVO_NO_ENTREGADO = 'Producto no entregado';
  const REV_MENUS = {
    familia: [
      { accion: 'sust',  icono: '🔗', texto: 'Asociar sustituto' },
      { accion: 'madre', icono: '👪', texto: 'Asignar madre' },
    ],
    desinc: [
      { accion: 'ajuste', motivo: 'Rotura',              icono: '💥', texto: 'Rotura' },
      { accion: 'ajuste', motivo: 'Consumo',             icono: '🍴', texto: 'Consumo' },
      { accion: 'ajuste', motivo: MOTIVO_NO_ENTREGADO,   icono: '📦', texto: 'Producto no entregado' },
    ],
  };

  // Handler activo mientras hay un menú abierto (scroll / resize lo cierran:
  // el menú es position:fixed y quedaría flotando lejos de su botón).
  let _revPanelCierre = null;

  function cerrarPanelRevAcciones() {
    document.querySelectorAll('.cv2-rev-panel').forEach(p => p.remove());
    document.querySelectorAll('[data-rev-menu][aria-expanded="true"]')
      .forEach(b => b.setAttribute('aria-expanded', 'false'));
    if (_revPanelCierre) {
      document.removeEventListener('scroll', _revPanelCierre, true);
      window.removeEventListener('resize', _revPanelCierre);
      _revPanelCierre = null;
    }
  }

  // El menú va con position:fixed, calculado desde el botón, y no absoluto
  // dentro de la celda: la tabla tiene overflow:hidden (esquinas redondeadas)
  // y el scroll de .cv2-rev-body también recorta, así que en la última fila
  // (o con pocos productos) el menú quedaba cortado y sus opciones ilegibles.
  // Se abre hacia abajo y, si no entra, hacia arriba.
  function posicionarPanelRev(panel, btn) {
    const r = btn.getBoundingClientRect();
    const w = panel.offsetWidth;
    const h = panel.offsetHeight;
    const margen = 8, sep = 4;
    const left = Math.min(Math.max(margen, r.right - w), window.innerWidth - w - margen);
    let top = r.bottom + sep;
    if (top + h > window.innerHeight - margen) top = r.top - h - sep;
    top = Math.max(margen, top);
    panel.style.left = left + 'px';
    panel.style.top  = top + 'px';
  }

  function abrirPanelRevAcciones(idx, tipoMenu, btn) {
    const yaAbierto = document.querySelector('.cv2-rev-panel')?.dataset.revPara === `${idx}:${tipoMenu}`;
    cerrarPanelRevAcciones();
    if (yaAbierto) return;   // segundo click en el mismo botón: lo cierra

    const it = state.items[idx];
    const opciones = REV_MENUS[tipoMenu];
    const overlay = ge('cv2-review-overlay');
    if (!it || !it.productoId || !opciones || !btn || !overlay) return;

    const panel = document.createElement('div');
    panel.className = 'cv2-rev-panel';
    panel.setAttribute('role', 'menu');
    panel.dataset.revPara = `${idx}:${tipoMenu}`;
    panel.innerHTML = opciones.map((o, k) => `
      <button type="button" role="menuitem" class="cv2-rev-panel-acc" data-rev-accion="${o.accion}"
              data-rev-opcion="${k}">${o.icono} ${esc(o.texto)}</button>
    `).join('');

    panel.querySelectorAll('[data-rev-opcion]').forEach(b => {
      b.addEventListener('click', () => {
        const o = opciones[parseInt(b.dataset.revOpcion, 10)];
        cerrarPanelRevAcciones();
        if (o.accion === 'sust')  openSustQuickModal(it.productoId, it.nombre);
        if (o.accion === 'madre') openMadreQuickModal(it.productoId, it.nombre);
        if (o.accion === 'ajuste') {
          const cant   = parseFloat(it.cantidad)   || 0;
          const udsPaq = parseFloat(it.udsPaquete) || 1;
          openAjusteQuickModal(idx, it.productoId, it.nombre, cant * udsPaq, o.motivo);
        }
      });
    });

    overlay.appendChild(panel);
    posicionarPanelRev(panel, btn);
    btn.setAttribute('aria-expanded', 'true');

    _revPanelCierre = () => cerrarPanelRevAcciones();
    document.addEventListener('scroll', _revPanelCierre, true);
    window.addEventListener('resize', _revPanelCierre);
  }

  // Pedido del usuario (30/9/2026): antes de buscar un sustituto nuevo, ver
  // primero si este producto YA pertenece a un grupo — quién es la
  // referencia y quiénes más le apuntan. Sin esto se podía reasignar a
  // ciegas sin saber que ya estaba agrupado.
  function renderInfoSustQuick(productoId) {
    const info = ge('cv2-sust-info');
    if (!info) return;
    const refActual = GruposSustitutos.referenciaRealDe(productoId);
    const esReferencia = refActual === productoId;
    const seguidores = refActual ? GruposSustitutos.seguidoresDe(refActual) : [];
    if (!refActual || (esReferencia && !seguidores.length)) {
      info.innerHTML = `<p style="margin:0 0 14px;font-size:12px;color:#8090a0">No pertenece a ningún grupo de sustitutos todavía.</p>`;
      return;
    }
    const refNombre = db().query('SELECT nombre FROM productos WHERE id=?', [refActual])[0]?.nombre || '—';
    info.innerHTML = `
      <div style="margin:0 0 14px;font-size:12px;color:#e65100;background:#fff3e0;border:1px solid #ffcc80;border-radius:6px;padding:8px 12px">
        <strong>Ya pertenece a un grupo de sustitutos.</strong> Producto de referencia: <strong>${esc(refNombre)}</strong>${esReferencia ? ' (este mismo producto)' : ''}.
        ${seguidores.length ? `<div style="margin-top:6px">Le apuntan:</div>
          <ul style="margin:4px 0 0;padding-left:18px">${seguidores.map(s => `<li>${esc(s.nombre)}</li>`).join('')}</ul>` : ''}
      </div>`;
  }

  function openSustQuickModal(productoId, nombre) {
    const overlay = ge('cv2-sust-overlay');
    overlay.dataset.prodId = productoId;
    overlay.dataset.prodNombre = nombre || '';
    ge('cv2-sust-prod-nombre').textContent = nombre || '';
    renderInfoSustQuick(productoId);
    ge('cv2-sust-search').value = '';
    ge('cv2-sust-results').innerHTML = '';
    ge('cv2-sust-search-wrap').style.display = '';
    ge('cv2-sust-confirm').style.display = 'none';
    sustMarcados.clear();
    pintarBarraMarcadosSust();
    overlay.style.display = 'flex';
    sustKbNav?.reset();
    setTimeout(() => ge('cv2-sust-search')?.focus(), 60);
  }

  function pintarBarraMarcadosSust() {
    const bar = ge('cv2-sust-batch-bar');
    if (!bar) return;
    bar.style.display = sustMarcados.size ? 'flex' : 'none';
    if (sustMarcados.size) {
      ge('cv2-sust-batch-count').textContent =
        `${sustMarcados.size} marcado${sustMarcados.size === 1 ? '' : 's'}`;
    }
  }

  // Toggle puro: marca/desmarca sin avanzar -- lo usan el checkbox de cada
  // fila y la barra espaciadora (Buscador.attachDropdownKeyboard onSpace).
  function toggleMarcadoSust(id, nombre) {
    if (sustMarcados.has(id)) sustMarcados.delete(id);
    else sustMarcados.set(id, nombre);
    const row = ge('cv2-sust-results')?.querySelector(`[data-sust-elegir="${CSS.escape(id)}"]`);
    if (row) {
      row.classList.toggle('cv2-dd-item-marcado', sustMarcados.has(id));
      const chk = row.querySelector('[data-sust-marcar]');
      if (chk) chk.textContent = sustMarcados.has(id) ? '☑' : '☐';
    }
    pintarBarraMarcadosSust();
  }

  // Clickear la fila (no el checkbox) siempre AVANZA: asegura que ese
  // producto esté marcado (nunca lo desmarca) y pasa al paso de elegir
  // referencia con todo lo marcado hasta ahora + este.
  function elegirYAvanzarSust(id, nombre, productoId, productoNombre) {
    if (!sustMarcados.has(id)) sustMarcados.set(id, nombre);
    avanzarAConfirmSust(productoId, productoNombre);
  }

  function avanzarAConfirmSust(productoId, productoNombre) {
    if (!sustMarcados.size) return;
    mostrarConfirmSustQuick(productoId, productoNombre,
      Array.from(sustMarcados, ([id, nombre]) => ({ id, nombre })));
  }

  function buscarSustQuick(q, productoId, productoNombre) {
    const results = ge('cv2-sust-results');
    const texto = q.trim();
    sustKbNav?.reset();
    if (!texto) { results.innerHTML = ''; return; }
    const res = searchProductos(texto).filter(p => p.id !== productoId);
    results.innerHTML = res.length
      ? res.map(p => {
          const marcado = sustMarcados.has(p.id);
          // Ya pertenece a ALGÚN grupo (como referencia o como seguidor) --
          // pedido del usuario (2/10/2026) para ver de un vistazo, antes de
          // elegir, si un candidato ya está agrupado en otro lado.
          const yaAgrupado = GruposSustitutos.referenciaRealDe(p.id) != null;
          return `
            <div class="cv2-dd-item${marcado ? ' cv2-dd-item-marcado' : ''}" data-sust-elegir="${esc(p.id)}" data-sust-nombre="${esc(p.nombre)}">
              <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
                <button type="button" class="cv2-dd-marcar-btn" data-sust-marcar="${esc(p.id)}" title="Marcar para agregar junto con otros (barra espaciadora)">${marcado ? '☑' : '☐'}</button>
                <span class="cv2-dd-nombre">${esc(p.nombre)}</span>
                ${yaAgrupado ? `<span class="cv2-dd-badge-grupo" title="Ya pertenece a un grupo de sustitutos">en grupo</span>` : ''}
              </div>
              <span class="cv2-dd-meta">${esc(p.barcode || '')}</span>
            </div>`;
        }).join('')
      : '<p style="color:#8090a0;padding:8px 0">Sin resultados.</p>';

    results.querySelectorAll('[data-sust-marcar]').forEach(btn =>
      btn.addEventListener('click', e => {
        e.stopPropagation();
        toggleMarcadoSust(btn.dataset.sustMarcar, btn.closest('[data-sust-elegir]').dataset.sustNombre);
      })
    );
    results.querySelectorAll('[data-sust-elegir]').forEach(el =>
      el.addEventListener('click', () => {
        elegirYAvanzarSust(el.dataset.sustElegir, el.dataset.sustNombre, productoId, productoNombre);
      })
    );
  }

  // Un paso más antes de aplicar: dejar elegir cuál de TODOS los productos
  // involucrados (la fila original + cada marcado) queda como "producto de
  // referencia" (el que se le pide al proveedor) -- sin esto no quedaba
  // claro si seguía siendo el que ya estaba en la orden o pasaba a ser el
  // recién buscado. Mismo concepto que el overlay de sustituto de
  // ordenes.js (openSustitutoOverlay), extendido a N candidatos (2/10/2026,
  // antes eran siempre exactamente 2).
  function mostrarConfirmSustQuick(productoId, productoNombre, elegidos) {
    ge('cv2-sust-search-wrap').style.display = 'none';
    const confirmDiv = ge('cv2-sust-confirm');
    confirmDiv.style.display = '';

    const refActual = GruposSustitutos.referenciaRealDe(productoId);
    const yaAgrupado = refActual && refActual !== productoId
      ? db().query('SELECT nombre FROM productos WHERE id=?', [refActual])[0]?.nombre
      : null;

    const todos = [{ id: productoId, nombre: productoNombre }, ...elegidos];
    // Si esta fila ya es la referencia de su propio grupo, se mantiene por
    // defecto; si no, el primer marcado pasa a ser lo que se pide (caso
    // normal: se buscó porque ES el producto real a pedir).
    const porDefecto = refActual === productoId ? productoId : elegidos[0].id;

    confirmDiv.innerHTML = `
      ${yaAgrupado ? `<p style="margin:0 0 10px;font-size:12px;color:#e65100;background:#fff3e0;border:1px solid #ffcc80;border-radius:6px;padding:8px 12px">
          ⚠ ${esc(productoNombre)} ya pertenece a un grupo cuya referencia es <strong>${esc(yaAgrupado)}</strong>.
        </p>` : ''}
      <p style="margin:0 0 10px;font-size:14px">Producto de referencia <span style="font-weight:400;color:#8090a0">(el que se le va a pedir al proveedor${todos.length > 2 ? `, de los ${todos.length} de este grupo` : ''})</span>:</p>
      <select id="cv2-sust-ref" class="cv2-pm-input" style="margin-bottom:10px">
        ${todos.map(p => `<option value="${esc(p.id)}"${porDefecto === p.id ? ' selected' : ''}>${esc(p.nombre)}</option>`).join('')}
      </select>
      <p id="cv2-sust-aviso" style="margin:0 0 18px;font-size:12px;color:#607080"></p>
      <div style="display:flex;gap:8px">
        <button id="cv2-sust-btn-confirm" class="cv2-rev-btn-confirm" style="padding:8px 18px;font-size:13px">Confirmar</button>
        <button id="cv2-sust-btn-volver" style="font-size:13px;background:#fff;border:1px solid #dde3ea;border-radius:6px;padding:8px 14px;cursor:pointer;color:#607080">Volver a buscar</button>
      </div>
    `;

    const selRef = ge('cv2-sust-ref');
    const aviso  = ge('cv2-sust-aviso');
    const pintarAviso = () => {
      const refId = selRef.value;
      const refNombre = todos.find(p => p.id === refId)?.nombre || '';
      const otros = todos.filter(p => p.id !== refId).map(p => p.nombre).join(', ');
      aviso.textContent = `Se le pide a ${refNombre}. ${otros} queda${todos.length - 1 === 1 ? '' : 'n'} como sustituto${todos.length - 1 === 1 ? '' : 's'} y su stock se suma al del grupo.`;
    };
    pintarAviso();
    selRef.addEventListener('change', pintarAviso);
    selRef.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); ge('cv2-sust-btn-confirm').click(); } });

    ge('cv2-sust-btn-volver').addEventListener('click', () => {
      confirmDiv.style.display = 'none';
      ge('cv2-sust-search-wrap').style.display = '';
      ge('cv2-sust-search')?.focus();
    });
    ge('cv2-sust-btn-confirm').addEventListener('click', () => {
      const refId = selRef.value;
      const refNombre = todos.find(p => p.id === refId)?.nombre || '';
      // aplicarCambioReferencia(prodId, nuevaRef) repunta TODO el grupo previo
      // de prodId hacia nuevaRef -- por eso se llama una vez por cada
      // involucrado que NO quedó de referencia. Pero si ESE involucrado ya
      // era seguidor SUELTO de OTRA referencia vieja (no la elegida, no él
      // mismo), migrarlo a él solo no arrastra a esa referencia vieja (ver
      // test_compras_revision_sustituto_corrige_cadenas.py) -- el dueño no
      // tiene por qué saber de memoria a quién apunta cada producto, así que
      // se le pregunta acá, mostrándole el nombre (pedido del usuario, 2/10/2026).
      todos.filter(p => p.id !== refId).forEach(p => {
        const oldRef = GruposSustitutos.referenciaRealDe(p.id);
        let yaCubierto = false;
        if (oldRef && oldRef !== p.id && oldRef !== refId) {
          const oldRefNombre = db().query('SELECT nombre FROM productos WHERE id=?', [oldRef])[0]?.nombre || oldRef;
          const arrastrar = confirm(
            `${p.nombre} hoy apunta a ${oldRefNombre}.\n\n` +
            `¿Querés que ${oldRefNombre} (y todo su grupo) también se una a ${refNombre}?`
          );
          if (arrastrar) {
            GruposSustitutos.aplicarCambioReferencia(oldRef, refId);
            yaCubierto = true; // ese sweep ya movió a p junto con todo el grupo viejo
          }
        }
        if (!yaCubierto) {
          GruposSustitutos.aplicarCambioReferencia(p.id, refId);
        }
      });
      ge('cv2-sust-overlay').style.display = 'none';
      window.SGA_Utils.showNotification(
        todos.length > 2 ? 'Grupo de sustitutos actualizado' : 'Sustituto asignado', 'success'
      );
    });
  }

  // Mismo pedido que renderInfoSustQuick: ver primero si el producto ya es
  // hija (de quién, y quiénes son sus hermanos) o ya es madre (de quiénes) —
  // asignarle una madre a algo que ya es madre lo deja con es_madre=0 pero
  // sin tocar a sus propios hijos, que quedarían huérfanos de padre activo
  // (encadenados a una madre que ahora también tiene madre); vale la pena
  // que el usuario lo vea antes de confirmar.
  function renderInfoMadreQuick(productoId) {
    const info = ge('cv2-madre-info');
    if (!info) return;
    const prod = db().query('SELECT producto_madre_id, es_madre FROM productos WHERE id=?', [productoId])[0];
    if (!prod) { info.innerHTML = ''; return; }
    if (prod.producto_madre_id) {
      const madre = db().query('SELECT nombre FROM productos WHERE id=?', [prod.producto_madre_id])[0];
      const hermanos = db().query(
        'SELECT nombre FROM productos WHERE producto_madre_id=? AND id!=? ORDER BY nombre',
        [prod.producto_madre_id, productoId]
      );
      info.innerHTML = `
        <div style="margin:0 0 14px;font-size:12px;color:#e65100;background:#fff3e0;border:1px solid #ffcc80;border-radius:6px;padding:8px 12px">
          <strong>Ya pertenece a una familia.</strong> Madre: <strong>${esc(madre?.nombre || '—')}</strong>.
          ${hermanos.length ? `<div style="margin-top:6px">Hermanos:</div>
            <ul style="margin:4px 0 0;padding-left:18px">${hermanos.map(h => `<li>${esc(h.nombre)}</li>`).join('')}</ul>` : ''}
        </div>`;
      return;
    }
    if (prod.es_madre) {
      const hijos = db().query('SELECT nombre FROM productos WHERE producto_madre_id=? ORDER BY nombre', [productoId]);
      info.innerHTML = `
        <div style="margin:0 0 14px;font-size:12px;color:#e65100;background:#fff3e0;border:1px solid #ffcc80;border-radius:6px;padding:8px 12px">
          <strong>Este producto YA ES madre</strong> de ${hijos.length} producto${hijos.length === 1 ? '' : 's'}.
          ${hijos.length ? `<div style="margin-top:6px">Hijos:</div>
            <ul style="margin:4px 0 0;padding-left:18px">${hijos.map(h => `<li>${esc(h.nombre)}</li>`).join('')}</ul>` : ''}
          <div style="margin-top:6px">Asignarle una madre a este producto no reasigna a sus propios hijos — quedan apuntando a él, que pasaría a tener madre también.</div>
        </div>`;
      return;
    }
    info.innerHTML = `<p style="margin:0 0 14px;font-size:12px;color:#8090a0">No pertenece a ninguna familia todavía.</p>`;
  }

  function openMadreQuickModal(productoId, nombre) {
    const overlay = ge('cv2-madre-overlay');
    overlay.dataset.prodId = productoId;
    overlay.dataset.prodNombre = nombre || '';
    ge('cv2-madre-prod-nombre').textContent = nombre || '';
    renderInfoMadreQuick(productoId);
    ge('cv2-madre-search').value = '';
    ge('cv2-madre-results').innerHTML = '';
    ge('cv2-madre-search-wrap').style.display = '';
    ge('cv2-madre-confirm').style.display = 'none';
    madreMarcados.clear();
    pintarBarraMarcadosMadre();
    overlay.style.display = 'flex';
    madreKbNav?.reset();
    setTimeout(() => ge('cv2-madre-search')?.focus(), 60);
  }

  function pintarBarraMarcadosMadre() {
    const bar = ge('cv2-madre-batch-bar');
    if (!bar) return;
    bar.style.display = madreMarcados.size ? 'block' : 'none';
    if (madreMarcados.size) {
      ge('cv2-madre-batch-count').textContent =
        `${madreMarcados.size} marcado${madreMarcados.size === 1 ? '' : 's'} — hacé click en cuál de los resultados va a ser la madre de todos`;
    }
  }

  // Toggle puro (checkbox de cada fila / barra espaciadora): a diferencia de
  // sustituto, acá marcar NUNCA designa madre -- solo arma la lista de
  // "además, estos otros también van a ser hijos de la madre que elijas".
  function toggleMarcadoMadre(id, nombre) {
    if (madreMarcados.has(id)) madreMarcados.delete(id);
    else madreMarcados.set(id, nombre);
    const row = ge('cv2-madre-results')?.querySelector(`[data-madre-elegir="${CSS.escape(id)}"]`);
    if (row) {
      row.classList.toggle('cv2-dd-item-marcado', madreMarcados.has(id));
      const chk = row.querySelector('[data-madre-marcar]');
      if (chk) chk.textContent = madreMarcados.has(id) ? '☑' : '☐';
    }
    pintarBarraMarcadosMadre();
  }

  function buscarMadreQuick(q, productoId, productoNombre) {
    const results = ge('cv2-madre-results');
    const texto = q.trim();
    madreKbNav?.reset();
    if (!texto) { results.innerHTML = ''; return; }
    const res = searchProductos(texto).filter(p => p.id !== productoId);
    results.innerHTML = res.length
      ? res.map(p => {
          const marcado = madreMarcados.has(p.id);
          // Ya pertenece a ALGUNA familia (es hija o ya es madre de otros) --
          // pedido del usuario (2/10/2026), mismo concepto que en sustituto.
          const fam = db().query('SELECT producto_madre_id, es_madre FROM productos WHERE id=?', [p.id])[0];
          const yaEnFamilia = !!(fam?.producto_madre_id || fam?.es_madre);
          return `
            <div class="cv2-dd-item${marcado ? ' cv2-dd-item-marcado' : ''}" data-madre-elegir="${esc(p.id)}" data-madre-nombre="${esc(p.nombre)}">
              <div style="display:flex;align-items:center;gap:8px;min-width:0;flex:1">
                <button type="button" class="cv2-dd-marcar-btn" data-madre-marcar="${esc(p.id)}" title="Marcar como otro hijo de la madre que elijas (barra espaciadora)">${marcado ? '☑' : '☐'}</button>
                <span class="cv2-dd-nombre">${esc(p.nombre)}</span>
                ${yaEnFamilia ? `<span class="cv2-dd-badge-grupo" title="Ya pertenece a una familia">en familia</span>` : ''}
              </div>
              <span class="cv2-dd-meta">${esc(p.barcode || '')}</span>
            </div>`;
        }).join('')
      : '<p style="color:#8090a0;padding:8px 0">Sin resultados.</p>';

    results.querySelectorAll('[data-madre-marcar]').forEach(btn =>
      btn.addEventListener('click', e => {
        e.stopPropagation();
        toggleMarcadoMadre(btn.dataset.madreMarcar, btn.closest('[data-madre-elegir]').dataset.madreNombre);
      })
    );
    results.querySelectorAll('[data-madre-elegir]').forEach(el =>
      el.addEventListener('click', () => {
        // El que se clickea es SIEMPRE la madre -- si estaba marcado como
        // candidato a hijo, se saca de ahí (no puede ser madre e hijo a la vez).
        madreMarcados.delete(el.dataset.madreElegir);
        mostrarConfirmMadreQuick(
          productoId, productoNombre, el.dataset.madreElegir, el.dataset.madreNombre,
          Array.from(madreMarcados, ([id, nombre]) => ({ id, nombre }))
        );
      })
    );
  }

  // Mismo patrón que confirmAsignarMadre() en editor-producto.js: si la
  // elegida no es madre todavía, se convierte, y después se asigna
  // producto_madre_id con las 2 banderas de herencia (default: ambas) a la
  // fila original Y a cada hijo extra marcado (2/10/2026, antes era
  // siempre un solo hijo).
  function mostrarConfirmMadreQuick(productoId, productoNombre, madreId, madreNombre, hijosExtra) {
    ge('cv2-madre-search-wrap').style.display = 'none';
    const confirmDiv = ge('cv2-madre-confirm');
    confirmDiv.style.display = '';
    const todosHijos = [{ id: productoId, nombre: productoNombre }, ...hijosExtra];
    confirmDiv.innerHTML = `
      <p style="margin:0 0 10px;font-size:14px">Asignar <strong>${esc(madreNombre)}</strong> como madre de ${todosHijos.length === 1 ? 'este producto' : `estos ${todosHijos.length} productos`}${todosHijos.length > 1 ? ':' : '.'}</p>
      ${todosHijos.length > 1 ? `<ul style="margin:0 0 14px;padding-left:18px;font-size:13px">${todosHijos.map(h => `<li>${esc(h.nombre)}</li>`).join('')}</ul>` : ''}
      <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:13px">
        <input type="checkbox" id="cv2-madre-hereda-costo" checked> Heredar costo de la madre
      </label>
      <label style="display:flex;align-items:center;gap:8px;margin-bottom:18px;font-size:13px">
        <input type="checkbox" id="cv2-madre-hereda-precio" checked> Heredar precio de la madre
      </label>
      <div style="display:flex;gap:8px">
        <button id="cv2-madre-btn-confirm" class="cv2-rev-btn-confirm" style="padding:8px 18px;font-size:13px">Confirmar</button>
        <button id="cv2-madre-btn-volver" style="font-size:13px;background:#fff;border:1px solid #dde3ea;border-radius:6px;padding:8px 14px;cursor:pointer;color:#607080">Volver a buscar</button>
      </div>
    `;
    ge('cv2-madre-btn-volver').addEventListener('click', () => {
      confirmDiv.style.display = 'none';
      ge('cv2-madre-search-wrap').style.display = '';
      ge('cv2-madre-search')?.focus();
    });
    ge('cv2-madre-btn-confirm').addEventListener('click', () => {
      const hc = ge('cv2-madre-hereda-costo').checked ? 1 : 0;
      const hp = ge('cv2-madre-hereda-precio').checked ? 1 : 0;
      const ts = nowISO();
      const yaEsMadre = db().query('SELECT es_madre FROM productos WHERE id=?', [madreId])[0]?.es_madre;
      if (!yaEsMadre) {
        db().run("UPDATE productos SET es_madre=1, sync_status='pending', updated_at=? WHERE id=?", [ts, madreId]);
      }
      todosHijos.forEach(h => {
        db().run(
          `UPDATE productos SET producto_madre_id=?, hereda_costo=?, hereda_precio=?, es_madre=0,
             fecha_modificacion=?, sync_status='pending', updated_at=? WHERE id=?`,
          [madreId, hc, hp, ts, ts, h.id]
        );
      });
      ge('cv2-madre-overlay').style.display = 'none';
      window.SGA_Utils.showNotification(
        todosHijos.length > 1 ? `${todosHijos.length} productos asignados a la madre` : 'Madre asignada', 'success'
      );
    });
  }

  // ── Ajuste de stock (3ra acción rápida) ─────────────────────────────────────────
  //
  // A diferencia de sustituto/madre, esto NO escribe nada todavía: se encola
  // en state.pendingAjustes y recién se inserta en stock_ajustes (estado
  // 'pendiente_aprobacion') dentro de commitCompra(), una vez que existe
  // compraId. El stock en sí no se toca ni ahí ni acá — solo cuando el admin
  // lo aprueba desde Aprobaciones Pendientes.
  const AJUSTE_MOTIVOS = [
    { value: 'Rotura',               tipo: 'rotura' },
    { value: 'Consumo',              tipo: 'consumo_interno' },
    { value: MOTIVO_NO_ENTREGADO,    tipo: 'ajuste_negativo' },
  ];

  // motivoInicial: el menú "Desincorporar" ya sabe qué opción se eligió, así
  // que el modal abre con ese motivo puesto (igual se puede cambiar).
  function openAjusteQuickModal(idx, productoId, nombre, cantidadDefault, motivoInicial) {
    const overlay = ge('cv2-ajuste-overlay');
    overlay.dataset.idx    = idx;
    overlay.dataset.prodId = productoId;
    ge('cv2-ajuste-prod-nombre').textContent = nombre || '';
    ge('cv2-ajuste-cantidad').value = cantidadDefault > 0 ? cantidadDefault : 1;
    const sel = ge('cv2-ajuste-motivo');
    sel.innerHTML = AJUSTE_MOTIVOS.map(m => `<option value="${esc(m.value)}">${esc(m.value)}</option>`).join('');
    if (motivoInicial && AJUSTE_MOTIVOS.some(m => m.value === motivoInicial)) sel.value = motivoInicial;
    overlay.style.display = 'flex';
    setTimeout(() => ge('cv2-ajuste-cantidad')?.focus(), 60);
  }

  function confirmarAjusteQuick() {
    const overlay    = ge('cv2-ajuste-overlay');
    const idx        = parseInt(overlay.dataset.idx, 10);
    const productoId = overlay.dataset.prodId;
    const cantidad   = parseFloat(ge('cv2-ajuste-cantidad').value);
    const motivoDef  = AJUSTE_MOTIVOS.find(m => m.value === ge('cv2-ajuste-motivo').value);

    if (isNaN(cantidad) || cantidad <= 0) {
      window.SGA_Utils.showNotification('Ingresá una cantidad válida', 'error');
      return;
    }
    if (!motivoDef) return;

    state.pendingAjustes.push({
      uid: uuid(), idx, productoId,
      cantidad, motivo: motivoDef.value, tipo: motivoDef.tipo,
    });
    overlay.style.display = 'none';
    pintarBadgeAjuste(idx);
    window.SGA_Utils.showNotification('Ajuste agregado — queda pendiente de aprobación al confirmar el ingreso', 'success');
  }

  // Chip "⚠ N pendiente(s) de aprobación" bajo el nombre del producto en
  // Revisión — se repinta desde afuera (no re-renderiza toda la tabla) cada
  // vez que cambia state.pendingAjustes para esa fila.
  function pintarBadgeAjuste(idx) {
    const el = ge('cv2-rev-badge-' + idx);
    if (!el) return;
    const propios = state.pendingAjustes.filter(a => a.idx === idx);
    if (!propios.length) { el.innerHTML = ''; return; }
    const totalCant = propios.reduce((s, a) => s + a.cantidad, 0);
    el.innerHTML = `<span class="cv2-rev-ajuste-chip" data-rev-badge-idx="${idx}"
      title="Click para ver y, si hace falta, quitarlos">⚠ ${totalCant} pendiente${totalCant === 1 ? '' : 's'} de aprobación</span>`;
  }

  function clickBadgeAjuste(idx) {
    const propios = state.pendingAjustes.filter(a => a.idx === idx);
    if (!propios.length) return;
    const detalle = propios.map(a => `• ${a.motivo}: ${a.cantidad}`).join('\n');
    if (confirm(`Ajustes pendientes de aprobación en esta fila:\n\n${detalle}\n\n¿Quitarlos de la compra?`)) {
      state.pendingAjustes = state.pendingAjustes.filter(a => a.idx !== idx);
      pintarBadgeAjuste(idx);
    }
  }

  // ── Commit (ex-confirmar) ─────────────────────────────────────────────────────
  function commitCompra() {
    hideReviewOverlay();

    if (state.editandoCompraId) { commitCompraEdicion(); return; }

    const total         = calcTotal();
    const saldoAplicado = calcSaldoAplicado();
    // "neto" acá es el monto que efectivamente hay que pagar/queda a deber
    // AHORA (con IVA incluido en Factura A, y ya descontado el adelanto
    // aplicado) — se usa para la caja (efectivo) y la pantalla de éxito.
    const neto          = calcMontoAdeudado();
    const netoSubtotal  = calcNetoParaControl(); // carrito pre-impuestos (neto del interno en Factura A), para el chequeo "coincide con la factura"
    // compras.total tiene que ser el importe COMPLETO de la factura (sin
    // descontar el adelanto): el adelanto aplicado se registra aparte como
    // una imputación de pago (más abajo), y Cuentas Corrientes calcula solo
    // "total - pagado" — si acá ya viniera descontado, el crédito se
    // restaría dos veces y la compra quedaría "pagada de más".
    const montoFacturaCompleto = calcMontoFactura();
    const user          = state.currentUser;
    const ts            = nowISO();
    const compraId      = uuid();
    const sesion        = getSesionActiva(user.sucursal_id);

    try {
      db().beginBatch();

      // 1. Compra record
      db().run(`
        INSERT INTO compras
          (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_factura,
           total, condicion_pago, estado, sync_status, updated_at,
           factura_pv, subtotal_neto, iva_105, iva_21, imp_interno,
           percepcion_iva, percepcion_iibb, total_factura, condicion_compra, sesion_caja_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmada', 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [compraId, user.sucursal_id, state.proveedorId, user.id,
          state.fecha, state.numeroFactura || null,
          montoFacturaCompleto, state.condicionPago, ts,
          state.facturaPv || null,
          state.subtotalNeto, state.iva105, state.iva21, state.impInterno,
          state.percepcionIva, state.percepcionIibb, state.totalFactura,
          state.condicionCompra || null, sesion?.id || null]);

      // 2. Items: compra_items + (stock if not vinculando) + cost update
      for (const item of state.items) {
        const subtotal = itemSubtotal(item); // neto, ya con el descuento de línea aplicado

        // Envío / descuento: línea de ajuste sin producto real — se registra en
        // compra_items (para que quede en el historial y participe del cálculo
        // de IVA de la factura) pero NO toca stock, costo de producto, ni el
        // IVA guardado en la ficha de ningún producto.
        if (isAjuste(item)) {
          db().run(`
            INSERT INTO compra_items
              (id, compra_id, producto_id, cantidad, costo_unitario, costo_anterior,
               subtotal, costo_modificado, unidad_compra, unidades_por_paquete,
               descuento_pct, descuento_monto, iva, tipo, concepto)
            VALUES (?, ?, NULL, 0, 0, 0, ?, 0, NULL, 1, 0, 0, ?, ?, ?)
          `, [uuid(), compraId, subtotal, item.iva || null, item.tipo, item.concepto || null]);
          continue;
        }

        const cant    = parseFloat(item.cantidad)   || 0;
        const udsPaq  = parseFloat(item.udsPaquete) || 1;
        const cantUds = cant * udsPaq;
        const costoNvo  = costoUsado(item);      // de lista, va a compra_items
        const costoNeto = costoNetoUsado(item);  // real, va al producto
        const costoAnt = parseFloat(item.costoActual) || 0;

        db().run(`
          INSERT INTO compra_items
            (id, compra_id, producto_id, cantidad, costo_unitario, costo_anterior,
             subtotal, costo_modificado, unidad_compra, unidades_por_paquete,
             descuento_pct, descuento_monto, iva, tipo, concepto)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `, [uuid(), compraId, item.productoId,
            cant, costoNvo, costoAnt, subtotal,
            Math.abs(costoNeto - costoAnt) > 0.001 ? 1 : 0,
            item.unidadCompra || 'Unidad', udsPaq,
            parseFloat(item.descuento) || 0, parseFloat(item.descuentoMonto) || 0,
            item.iva || null, item.esMuestra ? 'muestra' : 'producto']);

        // Stock: al vincular una factura a un remito, solo se saltea lo que VINO
        // del remito (ya sumó stock al cargarlo). Un producto agregado al vincular
        // (la factura trae de más, o el remito no tenía ítems) no pasó por el
        // remito, así que SÍ tiene que sumar — antes se salteaba todo por igual.
        if (!(state.vinculandoRemitoId && item.deRemito)) {
          db().moverStock({
            productoId: item.productoId, sucursalId: user.sucursal_id, delta: cantUds,
            tipo: 'compra', refTipo: 'compras', refId: compraId, fecha: ts,
          });
        }

        // Proveedor: si el producto todavía no tenía proveedor principal (ficha
        // creada suelta, sin pasar por el buscador de esta pantalla -- ver
        // submitNewProduct, que ya lo asigna al crearlo desde acá), pasa a ser
        // el de ESTA compra. Pedido del dueño, 20/10/2026: encontró un producto
        // comprado a "Fumo Bravo" sin ningún proveedor asignado porque se había
        // dado de alta antes, suelto, desde Productos. Para cuando se llega
        // acá el item ya no puede ser un renglón de ajuste (envío/descuento,
        // sin producto real) -- isAjuste() ya hizo `continue` más arriba.
        db().run(
          `UPDATE productos SET proveedor_principal_id = ?, sync_status = 'pending', updated_at = ?
           WHERE id = ? AND (proveedor_principal_id IS NULL OR proveedor_principal_id = '')`,
          [state.proveedorId, ts, item.productoId]
        );

        // Cost update (if changed) — las líneas de muestra NUNCA actualizan el
        // costo del producto: su costo (normalmente $0) no es el costo real
        // de reposición, y pisarlo arruinaría precios/márgenes.
        if (!item.esMuestra && costoNeto > 0 && Math.abs(costoNeto - costoAnt) > 0.001) {
          db().conOrigenCambio({ origen: 'compra', refTipo: 'compras', refId: compraId }, () => db().run(
            `UPDATE productos SET costo=?, costo_paquete=?, sync_status='pending', updated_at=? WHERE id=?`,
            [costoNeto, window.SGA_Utils.roundMoney(costoNeto * udsPaq), ts, item.productoId]
          ));
          aplicarMarkupFijo(item, costoNeto, ts, compraId);
        }

        // IVA: queda registrado en el producto para futuras compras (Factura A)
        if (item.iva) {
          db().run(
            `UPDATE productos SET iva=?, sync_status='pending', updated_at=? WHERE id=?`,
            [item.iva, ts, item.productoId]
          );
        }
      }

      // 2b. If vinculando: mark remito as facturado
      if (state.vinculandoRemitoId) {
        db().run(
          // sync_status para que el cambio viaje: el push selecciona por ahi. Sin
          // esto, la otra maquina lo seguia ofreciendo como pendiente de factura.
          `UPDATE remitos SET estado='facturado', compra_id=?,
             sync_status='pending', updated_at=? WHERE id=?`,
          [compraId, ts, state.vinculandoRemitoId]
        );
      }

      // 3. Payment
      if (state.condicionPago === 'efectivo' && sesion) {
        const factRef = state.facturaPv && state.numeroFactura
          ? `${state.facturaPv}-${state.numeroFactura}`
          : (state.numeroFactura || state.facturaPv || '');
        const desc = `Compra${factRef ? ' Fact. ' + factRef : ''} — ${state.proveedorNombre}`;
        db().run(`
          INSERT INTO egresos_caja
            (id, sesion_caja_id, monto, descripcion, tipo, fecha, usuario_id, sync_status, updated_at)
          VALUES (?, ?, ?, ?, 'pago_proveedor', ?, ?, 'pending', ?)
        `, [uuid(), sesion.id, neto, desc, ts, user.id, ts]);
        // Sin UPDATE de sesiones_caja.total_egresos: la caja esperada se suma
        // desde egresos_caja (ver cuenta_corriente_proveedores.js, mismo motivo).
      }
      // Una compra en cuenta corriente no necesita anotarse en ningun lado: la
      // deuda del proveedor se calcula sumando sus compras y gastos y restando
      // lo pagado. Antes esto escribia una fila en cuenta_proveedor, tabla que
      // nadie leia nunca.

      // 4. Saldo a favor aplicado → imputar contra los pagos/adelantos del
      // proveedor con crédito disponible (más viejos primero), igual que el
      // imputado automático de "Registrar Pago" en Cuentas Corrientes. Antes
      // esto quedaba anotado en cuenta_proveedor, una tabla que esa pantalla
      // nunca lee — la compra quedaba "pendiente" ahí aunque el adelanto ya
      // estuviera aplicado acá.
      if (saldoAplicado > 0.01) {
        let restante = saldoAplicado;
        for (const pago of getPagosConCreditoDisponible(state.proveedorId)) {
          if (restante <= 0.01) break;
          const monto = Math.min(pago.credito, restante);
          db().run(
            `INSERT INTO imputaciones_pagos (id, pago_id, compra_id, monto_imputado, fecha) VALUES (?, ?, ?, ?, ?)`,
            [uuid(), pago.id, compraId, monto, ts.slice(0, 10)]
          );
          // El pago original tiene que volver a sincronizarse con esta nueva
          // imputación adentro (se manda embebida en su propio documento,
          // ver denormalizePagoProveedor en sync.js) — si no se marca
          // 'pending' acá, la otra compu nunca se entera de que se aplicó.
          db().run(
            `UPDATE pagos_proveedores SET sync_status='pending', updated_at=? WHERE id=?`,
            [ts, pago.id]
          );
          restante -= monto;
        }
      }

      // 5. Clean up pausada if resuming
      if (state.pausadaId) {
        db().run(`DELETE FROM compras_pausadas WHERE id=?`, [state.pausadaId]);
        window.SGA_DB.registrarEliminacion('compras_pausadas', state.pausadaId);
      }

      // 6. Ajustes de stock pedidos desde "⋯" en Revisión (rotura / consumo /
      // producto no entregado) — encolados en memoria porque hasta este punto
      // no existía compraId para vincularlos (ver abrirPanelRevAcciones). El
      // stock NO se toca acá: quedan 'pendiente_aprobacion' hasta que el admin
      // los apruebe desde Aprobaciones Pendientes.
      for (const adj of state.pendingAjustes) {
        const itemOrigen = state.items[adj.idx];
        const costoAdj = itemOrigen ? costoNetoUsado(itemOrigen) : 0;
        db().run(`
          INSERT INTO stock_ajustes
            (id, producto_id, sucursal_id, tipo, cantidad, motivo, usuario_id, fecha,
             estado, compra_id, costo_unitario, sync_status, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendiente_aprobacion', ?, ?, 'pending', ?)
        `, [uuid(), adj.productoId, user.sucursal_id, adj.tipo, adj.cantidad, adj.motivo,
            user.id, ts, compraId, costoAdj, ts]);
      }

      // Verificación pre-commit: db().run() nunca tira excepción aunque el SQL
      // falle (queda solo un console.error) — un INSERT roto en el medio del
      // loop de ítems NO frena la transacción ni hace fallar este try/catch,
      // y sin este chequeo la compra se guardaría "confirmada" con el detalle
      // de productos vacío (pasó de verdad: se perdió el detalle de una
      // compra entera sin ningún aviso). Se compara la cantidad de filas que
      // realmente quedaron en compra_items contra la cantidad de ítems del
      // carrito, ANTES de hacer commitBatch — todavía se puede abortar.
      const compraGuardada = db().query(`SELECT COUNT(*) AS n FROM compras WHERE id=?`, [compraId])[0]?.n || 0;
      const itemsGuardados = db().query(`SELECT COUNT(*) AS n FROM compra_items WHERE compra_id=?`, [compraId])[0]?.n || 0;
      if (!compraGuardada || itemsGuardados < state.items.length) {
        db().rollbackBatch();
        // El error SQL real: db().run() no propaga excepciones, asi que sin
        // esto el aviso decia solo "algo fallo" y no habia manera de saber
        // que columna o tabla fue la que falto.
        const sqlErr = db().getLastError?.();
        console.error('[commitCompra] Verificación falló:', { compraGuardada, itemsGuardados, esperados: state.items.length, sqlErr });
        alert(
          '⚠️ No se pudo confirmar la compra: algo falló al guardar los productos ' +
          '(no es un error de datos, no se perdió nada — no se guardó nada todavía).\n\n' +
          (sqlErr ? 'Detalle: ' + sqlErr.message + '\n' + sqlErr.sql + '\n\n' : '') +
          'Recargá la página (Ctrl+F5) y volvé a intentar. Si el problema sigue, avisá a Seamus.'
        );
        return;
      }

      db().commitBatch();

      state.herenciaSincronizados = [];
      // totalCompra es lo que vale la factura; neto es lo que se pago ahora.
      // Son dos numeros distintos cuando hay un adelanto aplicado.
      showSuccessScreen({ compraId, total, neto, netoSubtotal, saldoAplicado, sesion,
                          totalCompra: montoFacturaCompleto });
      window.SGA_Sync?.pushPending?.();

    } catch (e) {
      db().rollbackBatch();
      console.error('Error confirming compra:', e);
      alert('Error al confirmar la compra: ' + e.message);
    }
  }

  // ── Editar una compra ya confirmada: guardar cambios ────────────────────────
  // A diferencia de commitCompra() (que siempre INSERTa todo desde cero), acá
  // hay que: (a) comparar contra lo que la compra tenía ANTES de abrir el
  // editor para mover el stock solo por la diferencia (no por el total de
  // nuevo), (b) UPDATE de compra_items existentes en vez de reinsertarlos —
  // así conservan su id y la sincronización a la otra compu los actualiza en
  // vez de duplicarlos —, (c) borrar del stock lo que corresponda a líneas
  // que el usuario sacó del carrito, y (d) solo tocar productos.costo si esta
  // sigue siendo la compra más reciente de ese producto (si no, una edición
  // vieja podría pisar un costo ya actualizado por una compra posterior).
  function commitCompraEdicion() {
    const compraId    = state.editandoCompraId;
    const sucursalId  = state.editandoSucursalId;
    const user        = state.currentUser;
    const ts          = nowISO();
    const montoFacturaCompleto = calcMontoFactura();

    const itemsAntes  = db().query(
      `SELECT id, producto_id, cantidad, unidades_por_paquete, tipo FROM compra_items WHERE compra_id=?`,
      [compraId]
    );
    const antesPorId = new Map(itemsAntes.map(r => [r.id, r]));

    try {
      db().beginBatch();

      db().run(`
        UPDATE compras SET
          proveedor_id=?, fecha=?, numero_factura=?, factura_pv=?, condicion_compra=?,
          total=?, subtotal_neto=?, iva_105=?, iva_21=?, imp_interno=?,
          percepcion_iva=?, percepcion_iibb=?, total_factura=?,
          sync_status='pending', updated_at=?
        WHERE id=?
      `, [state.proveedorId, state.fecha, state.numeroFactura || null, state.facturaPv || null,
          state.condicionCompra || null, montoFacturaCompleto, state.subtotalNeto, state.iva105, state.iva21,
          state.impInterno, state.percepcionIva, state.percepcionIibb, state.totalFactura,
          ts, compraId]);

      const idsVistos = new Set();

      for (const item of state.items) {
        const subtotal = itemSubtotal(item);

        if (isAjuste(item)) {
          if (item._ciId) {
            idsVistos.add(item._ciId);
            db().run(
              `UPDATE compra_items SET subtotal=?, iva=?, tipo=?, concepto=? WHERE id=?`,
              [subtotal, item.iva || null, item.tipo, item.concepto || null, item._ciId]
            );
          } else {
            db().run(`
              INSERT INTO compra_items
                (id, compra_id, producto_id, cantidad, costo_unitario, costo_anterior,
                 subtotal, costo_modificado, unidad_compra, unidades_por_paquete,
                 descuento_pct, descuento_monto, iva, tipo, concepto)
              VALUES (?, ?, NULL, 0, 0, 0, ?, 0, NULL, 1, 0, 0, ?, ?, ?)
            `, [uuid(), compraId, subtotal, item.iva || null, item.tipo, item.concepto || null]);
          }
          continue;
        }

        const cant     = parseFloat(item.cantidad)   || 0;
        const udsPaq   = parseFloat(item.udsPaquete) || 1;
        const cantUds  = cant * udsPaq;
        const costoNvo  = costoUsado(item);      // de lista, va a compra_items
        const costoNeto = costoNetoUsado(item);  // real, va al producto
        const costoAnt = parseFloat(item.costoActual) || 0;
        const costoModificado = Math.abs(costoNeto - costoAnt) > 0.001 ? 1 : 0;

        let cantUdsAntes = 0;
        if (item._ciId) {
          idsVistos.add(item._ciId);
          const prev = antesPorId.get(item._ciId);
          cantUdsAntes = prev ? (parseFloat(prev.cantidad) || 0) * (parseFloat(prev.unidades_por_paquete) || 1) : 0;
          db().run(`
            UPDATE compra_items SET
              producto_id=?, cantidad=?, costo_unitario=?, costo_anterior=?, subtotal=?,
              costo_modificado=?, unidad_compra=?, unidades_por_paquete=?,
              descuento_pct=?, descuento_monto=?, iva=?, tipo=?, concepto=NULL
            WHERE id=?
          `, [item.productoId, cant, costoNvo, costoAnt, subtotal, costoModificado,
              item.unidadCompra || 'Unidad', udsPaq,
              parseFloat(item.descuento) || 0, parseFloat(item.descuentoMonto) || 0,
              item.iva || null, item.esMuestra ? 'muestra' : 'producto', item._ciId]);
        } else {
          db().run(`
            INSERT INTO compra_items
              (id, compra_id, producto_id, cantidad, costo_unitario, costo_anterior,
               subtotal, costo_modificado, unidad_compra, unidades_por_paquete,
               descuento_pct, descuento_monto, iva, tipo, concepto)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
          `, [uuid(), compraId, item.productoId, cant, costoNvo, costoAnt, subtotal, costoModificado,
              item.unidadCompra || 'Unidad', udsPaq,
              parseFloat(item.descuento) || 0, parseFloat(item.descuentoMonto) || 0,
              item.iva || null, item.esMuestra ? 'muestra' : 'producto']);
        }

        // Stock: ajustar solo por la diferencia contra lo que había antes
        const deltaUds = cantUds - cantUdsAntes;
        if (Math.abs(deltaUds) > 0.0001) {
          db().moverStock({
            productoId: item.productoId, sucursalId, delta: deltaUds,
            tipo: 'compra_edicion', refTipo: 'compras', refId: compraId, fecha: ts,
          });
        }

        // Proveedor: mismo criterio que en commitCompra (ver ese comentario) --
        // un producto agregado a la compra al editarla también puede ser uno
        // sin proveedor asignado.
        db().run(
          `UPDATE productos SET proveedor_principal_id = ?, sync_status = 'pending', updated_at = ?
           WHERE id = ? AND (proveedor_principal_id IS NULL OR proveedor_principal_id = '')`,
          [state.proveedorId, ts, item.productoId]
        );

        // Costo del producto: solo si cambió Y esta sigue siendo la compra
        // más reciente en la que se compró este producto.
        if (!item.esMuestra && costoModificado && costoNeto > 0) {
          const masReciente = db().query(
            `SELECT 1 FROM compra_items ci JOIN compras c ON c.id = ci.compra_id
             WHERE ci.producto_id = ? AND c.id != ? AND c.fecha > ?
               AND COALESCE(c.estado,'confirmada') != 'anulada' LIMIT 1`,
            [item.productoId, compraId, state.fecha]
          );
          if (!masReciente.length) {
            db().conOrigenCambio({ origen: 'compra_edicion', refTipo: 'compras', refId: compraId }, () => db().run(
              `UPDATE productos SET costo=?, costo_paquete=?, sync_status='pending', updated_at=? WHERE id=?`,
              [costoNeto, window.SGA_Utils.roundMoney(costoNeto * udsPaq), ts, item.productoId]
            ));
            aplicarMarkupFijo(item, costoNeto, ts, compraId);
          }
        }
        if (item.iva) {
          db().run(`UPDATE productos SET iva=?, sync_status='pending', updated_at=? WHERE id=?`, [item.iva, ts, item.productoId]);
        }
      }

      // Líneas que estaban antes y ya no están: devolver el stock que habían sumado y borrarlas
      for (const prev of itemsAntes) {
        if (idsVistos.has(prev.id)) continue;
        if (prev.tipo !== 'envio' && prev.tipo !== 'descuento') {
          const cantUdsPrev = (parseFloat(prev.cantidad) || 0) * (parseFloat(prev.unidades_por_paquete) || 1);
          if (Math.abs(cantUdsPrev) > 0.0001) {
            db().moverStock({
              productoId: prev.producto_id, sucursalId, delta: -cantUdsPrev,
              tipo: 'compra_edicion', refTipo: 'compras', refId: compraId, fecha: ts,
              crearSiNoExiste: false,
            });
          }
        }
        db().run(`DELETE FROM compra_items WHERE id=?`, [prev.id]);
      }

      // Verificación pre-commit (mismo criterio que commitCompra): confirmar
      // que la cantidad de ítems que quedaron grabados coincide con lo que
      // se ve en pantalla, antes de dar la edición por buena.
      const itemsFinales = db().query(`SELECT COUNT(*) AS n FROM compra_items WHERE compra_id=?`, [compraId])[0]?.n || 0;
      if (itemsFinales !== state.items.length) {
        db().rollbackBatch();
        const sqlErrEd = db().getLastError?.();
        console.error('[commitCompraEdicion] Verificacion fallo:',
          { itemsFinales, esperados: state.items.length, sqlErr: sqlErrEd });
        alert('⚠️ No se pudo guardar la edición: algo falló al guardar los productos. No se guardó nada todavía — probá de nuevo.' +
          (sqlErrEd ? '\n\n' + 'Detalle: ' + sqlErrEd.message + '\n' + sqlErrEd.sql : ''));
        return;
      }

      db().commitBatch();
      window.SGA_Sync?.pushPending?.();
      window.SGA_Utils.showNotification('Compra actualizada', 'success');
      salirCompras(); // tiene que ir ANTES de limpiar editandoCompraId, que es lo que usa para decidir el destino
      state.editandoCompraId   = null;
      state.editandoSucursalId = null;
    } catch (e) {
      db().rollbackBatch();
      console.error('Error editando compra:', e);
      alert('Error al guardar los cambios: ' + e.message);
    }
  }

  // ── Editar un remito pendiente de factura (admin, o POS con permiso) ─────────
  // El remito suma stock al guardarse (commitRemito) y vincular la factura
  // después NO lo vuelve a tocar — así que corregir un remito mal cargado
  // tiene que corregir también el stock. Mismo enfoque que la edición de
  // compras: no se "revierte todo y se recarga", se calcula la DIFERENCIA de
  // stock por producto contra lo que el remito tenía antes de abrir el
  // editor. El resultado neto es el mismo, pero solo se toca el stock de los
  // productos que realmente cambiaron, no hay un instante con stock de más o
  // de menos, y los remito_items que siguen existiendo conservan su id (el
  // sync los actualiza en vez de duplicarlos).
  // Pedido explícito del usuario (21/10/2026): habilitar esto desde el POS
  // mediante un permiso granular (can_editar_remitos) — eliminar un remito
  // sigue siendo solo-admin (ver eliminarRemito), acá solo se habilita CORREGIR.
  function cargarRemitoParaEditar(remitoId) {
    if (!window.ADMIN_MODE && !window.SGA_Permisos?.can('can_editar_remitos')) {
      alert('No tenés permiso para editar remitos.');
      return;
    }

    const remito = db().query(
      `SELECT r.*, p.razon_social, p.condicion_iva, p.agente_retencion_iva, p.agente_retencion_iibb
       FROM remitos r LEFT JOIN proveedores p ON p.id = r.proveedor_id
       WHERE r.id = ?`,
      [remitoId]
    )[0];
    if (!remito) { alert('Remito no encontrado'); return; }
    if (remito.estado !== 'pendiente') {
      alert('Este remito ya tiene una factura vinculada: no se puede editar.');
      return;
    }

    const rows = db().query(`
      SELECT ri.id AS ri_id, ri.producto_id, ri.cantidad, ri.unidad_compra, ri.unidades_por_paquete,
             p.nombre AS producto_nombre, p.costo,
             (SELECT codigo FROM codigos_barras WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) AS barcode
      FROM remito_items ri
      LEFT JOIN productos p ON p.id = ri.producto_id
      WHERE ri.remito_id = ?
      ORDER BY ri.rowid
    `, [remitoId]);

    state.items = rows.map(r => ({
      _riId:        r.ri_id,
      productoId:   r.producto_id,
      nombre:       r.producto_nombre || '(producto eliminado)',
      barcode:      r.barcode || '',
      cantidad:     parseFloat(r.cantidad) || 0,
      udsPaquete:   parseFloat(r.unidades_por_paquete) || 1,
      unidadCompra: r.unidad_compra || 'Unidad',
      costoActual:  parseFloat(r.costo) || 0,
      costoNuevo:   parseFloat(r.costo) || 0,
      descuento:    0,
      descuentoMonto: 0,
    }));

    state.modoRemito         = true;
    state.editandoRemitoId   = remitoId;
    state.editandoCompraId   = null;
    // El stock se ajusta en la MISMA sucursal del remito original, no en la de
    // quien lo edita ahora (admin desde su casa, remito cargado en el local).
    state.editandoSucursalId = remito.sucursal_id || state.currentUser.sucursal_id;
    state.vinculandoRemitoId = null;
    state.pausadaId          = null;
    state.ajustePendienteId  = null;
    state.pendingAjustes     = [];
    state.proveedorId        = remito.proveedor_id;
    state.proveedorNombre    = remito.razon_social || '(proveedor eliminado)';
    state.proveedorCondicionIva  = remito.condicion_iva || null;
    state.proveedorAgRetIva      = remito.agente_retencion_iva  ? 1 : 0;
    state.proveedorAgRetIibb     = remito.agente_retencion_iibb ? 1 : 0;
    state.proveedorSaldo             = state.proveedorId ? getProveedorSaldo(state.proveedorId) : 0;
    state.proveedorCreditoDisponible = state.proveedorId ? getCreditoDisponibleProveedor(state.proveedorId) : 0;
    state.aplicarSaldo       = false;
    state.remitoNumero       = remito.numero_remito || '';
    state.fecha              = remito.fecha ? remito.fecha.slice(0, 10) : todayDate();
    state.condicionCompra    = '';
    state.facturaPv          = '';
    state.numeroFactura      = '';
    state.totalFactura       = 0;

    // Proveedor card
    const card    = ge('cv2-prov-card');
    const nameEl  = ge('cv2-prov-nombre');
    const provInp = ge('cv2-prov-search');
    if (card)    card.style.display = 'flex';
    if (nameEl)  nameEl.textContent = state.proveedorNombre;
    if (provInp) { provInp.value = ''; provInp.style.display = 'none'; }

    // Campos propios del remito
    const numInp   = ge('cv2-remito-numero');
    if (numInp) numInp.value = state.remitoNumero;
    const fechaInp = ge('cv2-remito-fecha');
    if (fechaInp) fechaInp.value = state.fecha;

    // Modo "sin factura" fijo mientras se edita (no tiene sentido convertir un
    // remito en compra por acá: para eso está "Vincular Factura").
    const sinFact = ge('cv2-btn-sin-factura');
    if (sinFact) {
      sinFact.classList.add('active');
      sinFact.setAttribute('aria-checked', 'true');
      sinFact.closest('.cv2-sinf-toggle-wrap')?.style.setProperty('display', 'none');
    }
    ge('cv2-btn-pausadas')?.style.setProperty('display', 'none');
    actualizarBtnPausar();
    ge('cv2-btn-remitos-pendientes')?.style.setProperty('display', 'none');

    const editBanner = ge('cv2-editando-banner');
    if (editBanner) {
      editBanner.style.display = 'flex';
      editBanner.textContent = `✏️ Editando remito ${state.remitoNumero || '(sin número)'} de ${state.proveedorNombre} — los cambios van a ajustar el stock por la diferencia.`;
    }
    const headerTitle = document.querySelector('.cv2-header-title');
    if (headerTitle) headerTitle.textContent = 'Compras — Editando Remito';

    renderFiscalBadges();
    renderCabeceraFields();
    renderCart();
    window.SGA_Utils.showNotification('Remito cargado para editar', 'info');
    showCabecera();
  }

  function commitRemitoEdicion() {
    const remitoId   = state.editandoRemitoId;
    const sucursalId = state.editandoSucursalId;
    const ts         = nowISO();

    // Otra compu pudo haberlo vinculado a una factura mientras estaba abierto.
    const estadoActual = db().query(`SELECT estado FROM remitos WHERE id=?`, [remitoId])[0]?.estado;
    if (estadoActual !== 'pendiente') {
      alert('Este remito ya no está pendiente (se le vinculó una factura). No se guardó ningún cambio.');
      salirCompras();
      return;
    }

    const itemsAntes = db().query(
      `SELECT id, producto_id, cantidad, unidades_por_paquete FROM remito_items WHERE remito_id=?`,
      [remitoId]
    );

    // Diferencia de stock NETA por producto (unidades sueltas): lo que el
    // remito va a tener menos lo que tenía. Agrupar por producto (y no línea
    // por línea) cubre en un solo caso corregir un producto equivocado, dos
    // líneas del mismo producto y cambios de cantidad.
    const deltas = new Map();
    const acumular = (pid, uds) => { if (pid) deltas.set(pid, (deltas.get(pid) || 0) + uds); };
    for (const prev of itemsAntes) {
      acumular(prev.producto_id, -((parseFloat(prev.cantidad) || 0) * (parseFloat(prev.unidades_por_paquete) || 1)));
    }
    for (const item of state.items) {
      acumular(item.productoId, (parseFloat(item.cantidad) || 0) * (parseFloat(item.udsPaquete) || 1));
    }

    // Avisar antes de dejar stock negativo: pasa cuando ya se vendió parte de
    // lo que este remito había ingresado y se lo saca de la lista.
    const negativos = [];
    for (const [pid, delta] of deltas) {
      if (delta >= -0.0001) continue;
      const actual = parseFloat(db().query(
        `SELECT cantidad FROM stock WHERE producto_id=? AND sucursal_id=?`, [pid, sucursalId]
      )[0]?.cantidad) || 0;
      if (actual + delta < -0.0001) {
        const nom = db().query(`SELECT nombre FROM productos WHERE id=?`, [pid])[0]?.nombre || pid;
        negativos.push(`• ${nom}: quedaría en ${Math.round((actual + delta) * 100) / 100}`);
      }
    }
    if (negativos.length &&
        !confirm(`Este cambio deja stock negativo (ya se vendió parte de lo que ingresó este remito):\n\n${negativos.join('\n')}\n\n¿Guardar igual?`)) {
      return;
    }

    try {
      db().beginBatch();

      db().run(
        `UPDATE remitos SET proveedor_id=?, fecha=?, numero_remito=?, sync_status='pending', updated_at=? WHERE id=?`,
        [state.proveedorId, state.fecha, state.remitoNumero || null, ts, remitoId]
      );

      const idsVistos = new Set();
      for (const item of state.items) {
        const cant   = parseFloat(item.cantidad)   || 0;
        const udsPaq = parseFloat(item.udsPaquete) || 1;
        if (item._riId) {
          idsVistos.add(item._riId);
          db().run(
            `UPDATE remito_items SET producto_id=?, cantidad=?, unidad_compra=?, unidades_por_paquete=? WHERE id=?`,
            [item.productoId, cant, item.unidadCompra || 'Unidad', udsPaq, item._riId]
          );
        } else {
          db().run(
            `INSERT INTO remito_items (id, remito_id, producto_id, cantidad, unidad_compra, unidades_por_paquete)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [uuid(), remitoId, item.productoId, cant, item.unidadCompra || 'Unidad', udsPaq]
          );
        }
      }
      for (const prev of itemsAntes) {
        if (!idsVistos.has(prev.id)) db().run(`DELETE FROM remito_items WHERE id=?`, [prev.id]);
      }

      for (const [pid, delta] of deltas) {
        if (Math.abs(delta) <= 0.0001) continue;
        db().moverStock({
          productoId: pid, sucursalId, delta,
          tipo: 'remito_edicion', refTipo: 'remitos', refId: remitoId, fecha: ts,
        });
      }

      // Verificación pre-commit (mismo criterio que commitCompraEdicion)
      const itemsFinales = db().query(`SELECT COUNT(*) AS n FROM remito_items WHERE remito_id=?`, [remitoId])[0]?.n || 0;
      if (itemsFinales !== state.items.length) {
        db().rollbackBatch();
        const sqlErr = db().getLastError?.();
        console.error('[commitRemitoEdicion] Verificacion fallo:', { itemsFinales, esperados: state.items.length, sqlErr });
        alert('⚠️ No se pudo guardar la edición del remito: algo falló al guardar los productos. No se guardó nada — probá de nuevo.' +
          (sqlErr ? '\n\nDetalle: ' + sqlErr.message + '\n' + sqlErr.sql : ''));
        return;
      }

      db().commitBatch();
      // pushPending() (no pushToPos() a secas): desde que editar un remito se
      // habilita tambien en el POS por permiso (can_editar_remitos, 21/10/2026),
      // esta funcion corre en las dos superficies — pushPending() ya sabe elegir
      // el canal correcto segun ADMIN_MODE (ver su comentario en sync.js). Llamar
      // pushToPos() a secas aca forzaba el canal de admin (_pulled:false) incluso
      // desde el POS, y de paso ignoraba el filtro posPush:false de las tablas
      // admin-authoritative (medios_cobro/sucursales).
      window.SGA_Sync?.pushPending?.();
      window.SGA_Utils.showNotification('Remito actualizado', 'success');
      salirCompras(); // antes de limpiar editandoRemitoId, que es lo que decide el destino
      state.editandoRemitoId   = null;
      state.editandoSucursalId = null;
    } catch (e) {
      db().rollbackBatch();
      console.error('Error editando remito:', e);
      alert('Error al guardar los cambios del remito: ' + e.message);
    }
  }

  // ── Remito: commit ───────────────────────────────────────────────────────────
  function commitRemito() {
    if (state.editandoRemitoId) { commitRemitoEdicion(); return; }

    const user     = state.currentUser;
    const ts       = nowISO();
    const remitoId = uuid();

    // Ensure remito_items table exists (defensive, in case DB was created before this migration)
    try {
      db().run(`CREATE TABLE IF NOT EXISTS remito_items (
        id TEXT PRIMARY KEY,
        remito_id TEXT NOT NULL,
        producto_id TEXT,
        cantidad REAL NOT NULL,
        unidad_compra TEXT DEFAULT 'Unidad',
        unidades_por_paquete REAL DEFAULT 1
      )`);
    } catch(e) { /* already exists */ }

    console.log('[commitRemito] items a guardar:', state.items.length, state.items.map(i => i.productoId));

    try {
      db().beginBatch();

      db().run(`
        INSERT INTO remitos
          (id, sucursal_id, proveedor_id, usuario_id, fecha, numero_remito, estado, sync_status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pendiente', 'pending', ?)
      `, [remitoId, user.sucursal_id, state.proveedorId, user.id,
          state.fecha, state.remitoNumero || null, ts]);

      for (const item of state.items) {
        const cant   = parseFloat(item.cantidad)   || 0;
        const udsPaq = parseFloat(item.udsPaquete) || 1;
        const cantUds = cant * udsPaq;

        db().run(`
          INSERT INTO remito_items (id, remito_id, producto_id, cantidad, unidad_compra, unidades_por_paquete)
          VALUES (?, ?, ?, ?, ?, ?)
        `, [uuid(), remitoId, item.productoId, cant, item.unidadCompra || 'Unidad', udsPaq]);

        db().moverStock({
          productoId: item.productoId, sucursalId: user.sucursal_id, delta: cantUds,
          tipo: 'remito', refTipo: 'remitos', refId: remitoId, fecha: ts,
        });
      }

      db().commitBatch();

      // Verify items were saved
      const savedItems = db().query(`SELECT COUNT(*) as n FROM remito_items WHERE remito_id = ?`, [remitoId]);
      console.log('[commitRemito] ítems guardados en DB:', savedItems[0]?.n, '| remitoId:', remitoId);

      showRemitoSuccess(remitoId);
    } catch(e) {
      db().rollbackBatch();
      console.error('Error al guardar remito:', e);
      alert('Error al guardar el remito: ' + e.message);
    }
  }

  function showRemitoSuccess(remitoId) {
    const root = ge('cv2-root');
    if (!root) return;
    const totalUds = state.items.reduce((s, it) => s + (parseFloat(it.cantidad) || 0) * (parseFloat(it.udsPaquete) || 1), 0);
    root.innerHTML = `
      <div style="display:flex;flex-direction:column;flex:1;overflow:hidden;background:#f0f2f5">
        <div style="background:linear-gradient(135deg,#1a2e4a,#1e3a5f);color:white;padding:14px 24px;display:flex;align-items:center;justify-content:space-between;flex-shrink:0">
          <div>
            <div style="font-size:16px;font-weight:800;text-transform:uppercase">Remito Ingresado</div>
            <div style="font-size:12px;opacity:.7">Stock actualizado · Pendiente de factura</div>
          </div>
        </div>
        <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;flex:1;gap:20px;padding:40px 24px;text-align:center">
          <div style="font-size:3rem">📦</div>
          <h2 style="margin:0;font-size:1.4rem;color:#2e7d32">¡Remito ingresado correctamente!</h2>
          <div style="background:#e8f5e9;border:1px solid #a5d6a7;border-radius:10px;padding:16px 24px;font-size:14px;min-width:320px">
            <div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid #c8e6c9">
              <span style="color:#546e7a">Proveedor</span>
              <strong>${esc(state.proveedorNombre || '—')}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid #c8e6c9">
              <span style="color:#546e7a">Nro. Remito</span>
              <strong>${esc(state.remitoNumero || '—')}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;padding:7px 0;border-bottom:1px solid #c8e6c9">
              <span style="color:#546e7a">Productos</span>
              <strong>${state.items.length}</strong>
            </div>
            <div style="display:flex;justify-content:space-between;padding:7px 0">
              <span style="color:#546e7a">Unidades ingresadas</span>
              <strong>${totalUds}</strong>
            </div>
          </div>
          <div style="background:#fff3e0;border:1.5px solid #ffb300;border-radius:8px;padding:12px 20px;font-size:13px;color:#e65100;max-width:380px">
            ⏳ <strong>Pendiente de factura.</strong> Cuando recibas la factura, buscá este remito desde Cuentas Corrientes o el botón "📋 Remitos" y vinculalo.
          </div>
          <button onclick="window.location.hash='#pos'" style="background:#1565c0;color:white;border:none;border-radius:8px;padding:12px 32px;font-size:14px;font-weight:700;cursor:pointer">
            Volver al inicio
          </button>
        </div>
      </div>
    `;
  }

  // ── Remitos: panel de pendientes ──────────────────────────────────────────────
  function openRemitosPanel() {
    const overlay = ge('cv2-remitos-overlay');
    if (!overlay) return;
    renderRemitosList();
    overlay.style.display = 'flex';
  }

  function renderRemitosList(filtroProveedorId = null) {
    const listEl = ge('cv2-remitos-list');
    if (!listEl) return;

    const sql = filtroProveedorId
      ? `SELECT r.*, p.razon_social as proveedor_nombre,
               (SELECT COUNT(*) FROM remito_items ri WHERE ri.remito_id = r.id) as n_items
         FROM remitos r JOIN proveedores p ON p.id = r.proveedor_id
         WHERE r.estado='pendiente' AND r.proveedor_id=?
         ORDER BY r.fecha DESC, r.rowid DESC`
      : `SELECT r.*, p.razon_social as proveedor_nombre,
               (SELECT COUNT(*) FROM remito_items ri WHERE ri.remito_id = r.id) as n_items
         FROM remitos r JOIN proveedores p ON p.id = r.proveedor_id
         WHERE r.estado='pendiente'
         ORDER BY r.fecha DESC, r.rowid DESC`;

    const rows = db().query(sql, filtroProveedorId ? [filtroProveedorId] : []);

    if (!rows.length) {
      listEl.innerHTML = `<div class="cv2-remitos-empty">No hay remitos pendientes de factura.</div>`;
      return;
    }

    listEl.innerHTML = rows.map(r => {
      const [y, m, d] = (r.fecha || '').split('-');
      const fechaFmt = d && m && y ? `${d}/${m}/${y}` : (r.fecha || '—');
      return `
        <div class="cv2-remito-item">
          <div class="cv2-remito-info">
            <strong>${esc(r.proveedor_nombre)}</strong>
            <span>Remito: <strong>${esc(r.numero_remito || '—')}</strong> · ${r.n_items} producto${r.n_items !== 1 ? 's' : ''}</span>
            <span class="cv2-remito-meta">Fecha: ${fechaFmt}</span>
          </div>
          <div class="cv2-remito-actions">
            ${(window.ADMIN_MODE || window.SGA_Permisos?.can('can_editar_remitos'))
              ? `<button class="cv2-btn-editar-remito" data-id="${esc(r.id)}" title="Corregir productos o cantidades de este remito">✏️ Editar</button>` : ''}
            ${window.ADMIN_MODE ? `<button class="cv2-btn-eliminar-remito" data-id="${esc(r.id)}" title="Eliminar este remito (ej.: cargado por error/duplicado)">🗑️ Eliminar</button>` : ''}
            <button class="cv2-btn-vincular" data-id="${esc(r.id)}">Vincular Factura →</button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.cv2-btn-vincular').forEach(btn => {
      btn.addEventListener('click', () => {
        ge('cv2-remitos-overlay').style.display = 'none';
        vincularFacturaDesdeRemito(btn.dataset.id);
      });
    });
    listEl.querySelectorAll('.cv2-btn-editar-remito').forEach(btn => {
      btn.addEventListener('click', () => {
        ge('cv2-remitos-overlay').style.display = 'none';
        cargarRemitoParaEditar(btn.dataset.id);
      });
    });
    listEl.querySelectorAll('.cv2-btn-eliminar-remito').forEach(btn => {
      btn.addEventListener('click', () => showEliminarRemitoModal(btn.dataset.id, filtroProveedorId));
    });
  }

  // ── Eliminar un remito pendiente (cargado por error/duplicado) ──────────────
  // Mismo patrón que anularCompra (operaciones_stock.js): solo Admin-POS,
  // motivo obligatorio, y revierte el stock que el remito sumó al cargarse
  // antes de borrarlo con marca (para que el borrado viaje -- 'remitos' está
  // en HIJOS_DE desde el 10/10/2026, antes no se podía).
  function eliminarRemito(remitoId, motivo) {
    if (!window.ADMIN_MODE) return { success: false, error: 'Eliminar un remito solo se puede desde Admin-POS' };
    motivo = String(motivo || '').trim();
    if (!motivo) return { success: false, error: 'El motivo es obligatorio' };

    const remito = db().query('SELECT * FROM remitos WHERE id=?', [remitoId])[0];
    if (!remito) return { success: false, error: 'No se encontró el remito' };
    if (remito.estado !== 'pendiente') {
      return { success: false, error: 'Este remito ya está facturado -- anulá la compra vinculada primero (Historial de Compras).' };
    }

    const items = db().query(`
      SELECT ri.producto_id, pr.nombre, ri.cantidad
      FROM remito_items ri JOIN productos pr ON pr.id = ri.producto_id
      WHERE ri.remito_id = ?
    `, [remitoId]);

    const ts = nowISO();
    try {
      db().beginBatch();
      for (const it of items) {
        db().moverStock({
          productoId: it.producto_id, sucursalId: remito.sucursal_id, delta: -it.cantidad,
          tipo: 'ajuste_correccion', refTipo: 'remitos', refId: remitoId,
          motivo: `Remito eliminado: ${motivo}`, fecha: ts,
        });
      }
      db().run('DELETE FROM remito_items WHERE remito_id=?', [remitoId]);
      db().run('DELETE FROM remitos WHERE id=?', [remitoId]);
      db().registrarEliminacion('remitos', remitoId);
      db().commitBatch();
    } catch (e) {
      db().rollbackBatch();
      return { success: false, error: 'Error al eliminar: ' + e.message };
    }

    return { success: true, items };
  }

  function showEliminarRemitoModal(remitoId, filtroProveedorId) {
    const remito = db().query(
      `SELECT r.*, p.razon_social AS proveedor_nombre FROM remitos r JOIN proveedores p ON p.id = r.proveedor_id WHERE r.id=?`,
      [remitoId]
    )[0];
    if (!remito) { alert('Remito no encontrado'); return; }
    const items = db().query(`
      SELECT ri.producto_id, pr.nombre, ri.cantidad
      FROM remito_items ri JOIN productos pr ON pr.id = ri.producto_id
      WHERE ri.remito_id = ?
    `, [remitoId]);

    const existing = document.getElementById('cv2-eliminar-remito-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'cv2-eliminar-remito-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,0.5);z-index:700;display:flex;align-items:center;justify-content:center';
    overlay.innerHTML = `
      <div style="background:#fff;border-radius:12px;box-shadow:0 8px 32px rgba(0,0,0,0.25);width:92%;max-width:480px;padding:20px">
        <div style="font-size:15px;font-weight:800;color:#1a2744;margin-bottom:4px">🗑️ Eliminar remito</div>
        <div style="font-size:13px;color:#607080;margin-bottom:12px">
          <strong>${esc(remito.proveedor_nombre)}</strong> · Remito ${esc(remito.numero_remito || '—')} · ${esc((remito.fecha || '').slice(0, 10))}
        </div>
        <div style="font-size:13px;color:#2d3748">
          <div style="font-weight:700;margin-bottom:4px">Al eliminarlo:</div>
          <ul style="margin:0 0 12px 18px;padding:0">
            ${items.length
              ? `<li style="margin:3px 0">Se descuenta el stock que sumó este remito: ${items.map(it => `${esc(it.nombre)} (−${it.cantidad})`).join(', ')}.</li>`
              : `<li style="margin:3px 0">Este remito no tiene productos cargados.</li>`}
            <li style="margin:3px 0">El remito deja de aparecer como pendiente de factura.</li>
          </ul>
          <label for="cv2-elim-remito-motivo" style="display:block;font-size:11px;font-weight:700;color:#607080;text-transform:uppercase;margin-bottom:3px">Motivo (obligatorio)</label>
          <textarea id="cv2-elim-remito-motivo" rows="2" placeholder="Ej.: cargado por error, duplicado" style="width:100%;box-sizing:border-box;padding:7px 9px;border:1px solid #c8d0dc;border-radius:5px;font-size:13px;font-family:inherit"></textarea>
          <div id="cv2-elim-remito-error" style="display:none;color:#c62828;font-size:12px;margin-top:6px"></div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px">
            <button id="cv2-elim-remito-cancelar" style="padding:7px 16px;background:#eef0f3;color:#445566;border:none;border-radius:5px;cursor:pointer;font-size:13px">Cancelar</button>
            <button id="cv2-elim-remito-confirmar" style="padding:7px 16px;background:#c62828;color:#fff;border:none;border-radius:5px;cursor:pointer;font-size:13px;font-weight:700">Eliminar remito</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    setTimeout(() => ge('cv2-elim-remito-motivo')?.focus(), 50);

    const cerrar = () => overlay.remove();
    ge('cv2-elim-remito-cancelar').addEventListener('click', cerrar);
    ge('cv2-elim-remito-confirmar').addEventListener('click', () => {
      const motivo = ge('cv2-elim-remito-motivo').value.trim();
      const err = ge('cv2-elim-remito-error');
      if (!motivo) { err.textContent = 'Escribí el motivo de la eliminación.'; err.style.display = 'block'; return; }
      const res = eliminarRemito(remitoId, motivo);
      if (!res.success) { err.textContent = res.error || 'No se pudo eliminar el remito.'; err.style.display = 'block'; return; }
      cerrar();
      window.SGA_Utils.showNotification('Remito eliminado', 'success');
      renderRemitosList(filtroProveedorId);
    });
  }

  // ── Vincular factura a remito existente ──────────────────────────────────────
  function vincularFacturaDesdeRemito(remitoId) {
    const remito = db().query(
      `SELECT r.*, p.razon_social as proveedor_nombre, p.condicion_iva,
              p.agente_retencion_iva, p.agente_retencion_iibb, p.condicion_compra as cond_compra_prov
       FROM remitos r JOIN proveedores p ON p.id = r.proveedor_id
       WHERE r.id = ?`,
      [remitoId]
    )[0];
    if (!remito) { alert('Remito no encontrado'); return; }

    const items = db().query(
      `SELECT ri.*, pr.nombre, pr.costo, pr.iva,
              (SELECT codigo FROM codigos_barras
               WHERE producto_id = pr.id AND es_principal = 1 LIMIT 1) AS barcode
       FROM remito_items ri
       JOIN productos pr ON pr.id = ri.producto_id
       WHERE ri.remito_id = ?`,
      [remitoId]
    );
    console.log('[vincular] remitoId:', remitoId, '| items del JOIN:', items.length, items);

    // Reset state
    state.modoRemito         = false;
    state.vinculandoRemitoId = remitoId;
    state.remitoNumero       = remito.numero_remito || '';
    state.proveedorId        = remito.proveedor_id;
    state.proveedorNombre    = remito.proveedor_nombre;
    state.proveedorSaldo     = getProveedorSaldo(remito.proveedor_id);
    state.proveedorCreditoDisponible = getCreditoDisponibleProveedor(remito.proveedor_id);
    state.aplicarSaldo       = state.proveedorCreditoDisponible > 0.01;
    state.proveedorCondicionIva  = remito.condicion_iva || null;
    state.proveedorAgRetIva      = remito.agente_retencion_iva  ? 1 : 0;
    state.proveedorAgRetIibb     = remito.agente_retencion_iibb ? 1 : 0;
    state.condicionCompra    = remito.cond_compra_prov || '';
    state.fecha              = todayDate();
    state.condicionPago      = 'pendiente';
    state.items              = items.map(ri => ({
      productoId:    ri.producto_id,
      nombre:        ri.nombre,
      barcode:       ri.barcode || '',
      cantidad:      parseFloat(ri.cantidad) || 1,
      udsPaquete:    parseFloat(ri.unidades_por_paquete) || 1,
      unidadCompra:  ri.unidad_compra || 'Unidad',
      costoActual:   parseFloat(ri.costo) || 0,
      costoNuevo:    parseFloat(ri.costo) || 0,
      descuento:     0,
      descuentoMonto: 0,
      // Faltaba esto: sin precargar el IVA ya guardado en el producto, CADA
      // línea que viene del remito (la gran mayoría de una factura real)
      // arrancaba en blanco y había que elegirlo a mano aunque el producto
      // ya tuviera IVA registrado de una compra anterior. El resto de los
      // caminos para agregar un producto (buscador) sí lo precargaban --
      // reportado por el usuario 13/10/2026 ("a casi todos les tuve que
      // seleccionar el IVA... los únicos que me trajo son los que agregué
      // aparte, no los del remito").
      iva:           ri.iva || '',
      // Vino del remito: su stock ya se sumó al cargarlo (ver commitCompra) y su
      // cantidad queda bloqueada. Lo que se agregue después NO lleva esta marca.
      deRemito:      true,
    }));

    if (state.items.length === 0) {
      const cnt = db().query(`SELECT COUNT(*) as n FROM remito_items WHERE remito_id = ?`, [remitoId]);
      const n   = parseInt(cnt[0]?.n) || 0;
      if (n === 0) {
        window.SGA_Utils.showNotification(
          'Este remito no tiene ítems registrados — puede haber sido creado con una versión anterior. Ingresá los productos manualmente.',
          'warning'
        );
      } else {
        window.SGA_Utils.showNotification(
          `No se pudieron cargar los ${n} ítems del remito (error en la consulta). Reintentá o contactá soporte.`,
          'error'
        );
      }
    }

    // Restore UI to cabecera with proveedor pre-selected
    const cab  = ge('cv2-cabecera');
    const cart = ge('cv2-carrito-wrap');
    if (cab)  cab.style.display  = 'flex';
    if (cart) cart.style.display = 'none';

    // Show proveedor card (locked, no clear button)
    const provInp  = ge('cv2-prov-search');
    const provCard = ge('cv2-prov-card');
    const provNom  = ge('cv2-prov-nombre');
    const provClr  = ge('cv2-prov-clear');
    if (provInp)  { provInp.value = ''; provInp.style.display = 'none'; }
    if (provCard) provCard.style.display = 'flex';
    if (provNom)  provNom.textContent = remito.proveedor_nombre;
    if (provClr)  provClr.style.display = 'none';

    // Pre-fill condicion_compra y sincronizar state desde el select actual
    const condSel = ge('cv2-condicion-compra');
    if (condSel) {
      if (state.condicionCompra) condSel.value = state.condicionCompra;
      // Re-read from the DOM element to ensure state matches what's displayed
      state.condicionCompra = condSel.value || '';
    }

    // Pre-fill fecha
    const fechaInp = ge('cv2-fecha');
    if (fechaInp) fechaInp.value = state.fecha;

    renderFiscalBadges();
    renderCabeceraFields();

    // Show vincular banner in cabecera section
    const root = ge('cv2-root');
    const existingBanner = root?.querySelector('.cv2-remito-banner');
    if (existingBanner) existingBanner.remove();
    const banner = document.createElement('div');
    banner.className = 'cv2-remito-banner cv2-vincular-banner';
    banner.innerHTML = `📎 Vinculando factura al remito <strong>${esc(state.remitoNumero || remitoId.slice(-6).toUpperCase())}</strong> de <strong>${esc(remito.proveedor_nombre)}</strong>. Ingresá los datos de la factura y revisá los costos.`;
    cab?.insertBefore(banner, cab.firstChild);

    // Hide Sin Factura toggle in vincular mode
    const sinFact = ge('cv2-btn-sin-factura');
    if (sinFact) sinFact.closest('.cv2-sinf-toggle-wrap')?.style && (sinFact.closest('.cv2-sinf-toggle-wrap').style.display = 'none');
  }

  // ── Post-compra screen ───────────────────────────────────────────────────────
  function showSuccessScreen({ compraId = null, total, neto, netoSubtotal = null, saldoAplicado, sesion, preEnrichedItems = null, snap = null, totalCompra = null }) {
    // Compras pausadas antes de este cambio no tienen totalCompra guardado: se
    // cae a neto, que es lo que se mostraba hasta ahora.
    const totalAMostrar = totalCompra != null ? totalCompra : neto;
    const root = ge('cv2-root');
    if (!root) return;

    // Distribución de markup del proveedor de ESTA compra (ver
    // getDistribucionMarkupProveedor) -- se recalcula en cada render, nunca se
    // guarda: siempre tiene que reflejar las compras recientes tal cual están
    // ahora, incluso al retomar una compra pausada hace unos días.
    const distProveedor = getDistribucionMarkupProveedor(state.proveedorId, compraId);

    // Enrich items with current precio_venta from DB (or use pre-enriched on retomar).
    // Los ajustes (envío/descuento) no son productos — no hay precio que sugerir.
    // Las muestras tampoco: su costo (~$0) no debe disparar una sugerencia de
    // "bajar el precio de venta" del producto real.
    const items = preEnrichedItems || state.items.filter(it => !isAjuste(it) && !it.esMuestra).map(it => {
      const row = db().query(
        `SELECT precio_venta FROM productos WHERE id = ?`, [it.productoId]
      )[0];
      const costoAnt  = parseFloat(it.costoActual) || 0;
      // Con el descuento de la linea aplicado: es el costo real de reposicion,
      // y es el que tiene que mandar la variacion y el precio sugerido. Antes
      // se usaba el de lista, asi que una compra con 50% de descuento se leia
      // como "el costo no cambio" y sugeria un precio calculado sobre el doble.
      const costoNeto = costoNetoUsado(it);
      const costoNvo  = costoNeto > 0 ? costoNeto : costoAnt;
      // Markup fijo: aplicarMarkupFijo() (commitCompra/commitCompraEdicion) ya
      // reescribió productos.precio_venta ANTES de llegar acá -- si se
      // consultara row.precio_venta ahora, "pvActual" leería por error el
      // precio NUEVO en vez del que había antes de esta compra. Los valores
      // quedaron guardados en el item mismo (sobreviven el spread de arriba).
      const tieneMarkup = it.markupFijo != null;
      const pvActual  = tieneMarkup ? it.markupPvAntes : (parseFloat(row?.precio_venta) || 0);
      const cant      = parseFloat(it.cantidad) || 0;
      const udsPaq    = parseFloat(it.udsPaquete) || 1;
      const cantUds   = cant * udsPaq;
      const varPct    = costoAnt > 0.001
        ? ((costoNvo / costoAnt) - 1)
        : (costoNvo > 0 ? 1 : 0);
      // Redondeo a múltiplo de 10 (pedido del usuario, 2/10/2026): el dueño
      // nunca carga un precio de venta que no sea múltiplo de 10 -- aplica
      // tanto al recalculo de markup fijo (arriba) como a la sugerencia
      // normal de acá, para no sugerir algo que igual va a tener que redondear.
      const pvSugerido = tieneMarkup
        ? it.markupPvNuevo
        : window.SGA_Utils.roundTo10(pvActual > 0 ? pvActual * (1 + varPct) : costoNvo * 1.3);
      return { ...it, costoAnt, costoNvo, pvActual, cantUds, varPct, pvSugerido };
    });

    // El id de la compra viaja en los items: "Pausar -> Retomar" y "Volver" desde el Resumen Final
    // vuelven a entrar aca SIN compraId, y los precios revisados se guardaban en el historial sin
    // saber de que compra eran (el detalle de compra no podia marcarlos).
    compraId = compraId || items.find(it => it.compraIdAjuste)?.compraIdAjuste || null;
    items.forEach(it => { it.compraIdAjuste = compraId; });

    const totalArticulos = items.length;
    const totalUds       = items.reduce((s, it) => s + it.cantUds, 0);
    // Use snap fields when restoring from a paused state
    const _pv   = snap?.facturaPv   ?? state.facturaPv;
    const _nf   = snap?.numeroFactura ?? state.numeroFactura;
    const _cond = snap?.condicionPago ?? state.condicionPago;
    const _cc   = snap?.condicionCompra ?? state.condicionCompra;
    const _tf   = snap?.totalFactura  ?? state.totalFactura;
    const _sn   = snap?.subtotalNeto  ?? state.subtotalNeto;
    const _prov = snap?.proveedorNombre ?? state.proveedorNombre;
    const _fecha = snap?.fecha ?? state.fecha;
    const facturaStr     = _pv && _nf ? `${_pv}-${_nf}` : (_nf || _pv || '—');
    const condStr        = _cond === 'efectivo' ? 'Contado' : 'Cta. Cte.';
    // Factura A: el control es el Subtotal Neto (sin IVA/percepciones), igual que en la pantalla de Revisión.
    // Para el resto, el control es el Total Factura (que ya no discrimina impuestos).
    const isACompra       = _cc === 'Factura A';
    const controlLabel    = isACompra ? 'Subtotal Neto' : 'Total Factura';
    const controlValue    = isACompra ? _sn : _tf;
    // El chequeo de "coincide con la factura" tiene que ser contra el
    // subtotal SIN impuestos (netoSubtotal) — "neto" acá es el monto real
    // adeudado (con IVA incluido en Factura A), que siempre va a diferir del
    // Subtotal Neto de la cabecera aunque esté todo bien cargado.
    const netoParaControl = netoSubtotal != null ? netoSubtotal : neto;
    const verifyMismatch  = netoParaControl > 0.001 && controlValue > 0.001 && Math.abs(controlValue - netoParaControl) > TOLERANCIA_CONTROL;

    // Format date dd/mm/yyyy
    const fechaFmt = (() => {
      const [y, m, d] = _fecha.split('-');
      return d && m && y ? `${d}/${m}/${y}` : _fecha;
    })();

    // Ordenar: primero los que tienen cambio de costo o son nuevos, luego los demás; dentro de cada grupo, alfabético
    items.sort((a, b) => {
      const aNuevo   = a.isNuevo === true || (parseFloat(a.pvActual) || 0) === 0;
      const bNuevo   = b.isNuevo === true || (parseFloat(b.pvActual) || 0) === 0;
      const aRelevant = Math.abs(a.varPct) > 0.001 || aNuevo;
      const bRelevant = Math.abs(b.varPct) > 0.001 || bNuevo;
      if (aRelevant !== bRelevant) return aRelevant ? -1 : 1;
      return a.nombre.localeCompare(b.nombre, 'es');
    });

    const rowsHtml = items.map((it, i) => {
      const esNuevoItem    = it.isNuevo === true || (parseFloat(it.pvActual) || 0) === 0;
      const hasCostChange  = Math.abs(it.varPct) > 0.001;
      const needsAttention = hasCostChange || esNuevoItem;
      const pvSugFmt       = it.pvSugerido.toFixed(2);
      const hasPriceChange = Math.abs(it.pvSugerido - it.pvActual) > 0.01 || esNuevoItem;
      const varSign        = it.varPct > 0.001 ? '+' : '';
      const varClass       = it.varPct > 0.001 ? 'cv2-post-var-up'
                           : it.varPct < -0.001 ? 'cv2-post-var-down' : 'cv2-post-var-zero';
      const varIcon        = it.varPct > 0.001 ? '▲' : it.varPct < -0.001 ? '▼' : '';
      const varText        = Math.abs(it.varPct) < 0.0001
        ? '[0.0%]' : `[${varIcon}${varSign}${(it.varPct * 100).toFixed(1)}%]`;
      const rowClass       = needsAttention
        ? 'cv2-post-tr cv2-post-tr-changed'
        : 'cv2-post-tr cv2-post-tr-unchanged cv2-post-tr-aldia';

      // Si la compra se pauso despues de tocar esta fila, se vuelve a dibujar
      // como quedo. Antes se dibujaba siempre "sin tocar", asi que al retomar
      // habia que rehacer todos los precios ya actualizados.
      const yaGuardada = it.pvGuardado != null;
      const yaIgnorada = it.ignorado === true;
      // Markup fijo: el precio YA se recalculó y guardó solo al confirmar la
      // compra (aplicarMarkupFijo) -- esta fila arranca resuelta, a modo
      // informativo, no pide "Actualizar/Ignorar". markupAutoShown se apaga
      // en doSaveRow() si el dueño corrige el precio a mano, para que esa
      // corrección se vea como un "✓ Guardado" normal (ya no es el automático).
      const markupAuto = it.markupFijo != null && it.markupAutoShown === true;

      // Markup real (pedido del usuario, 18/11/2026): el actual contra el
      // costo que ya tenía, y el que quedaría con el precio que se está
      // mostrando ahora mismo (sugerido, o el que haya quedado guardado /
      // mantenido) -- no siempre es pvSugerido, por eso usa la misma cuenta
      // que decide el `value` del input, un poco más abajo.
      const precioMostrado  = markupAuto ? it.pvSugerido
                             : yaGuardada ? Number(it.pvGuardado)
                             : yaIgnorada ? it.pvActual : it.pvSugerido;
      const markupActualPct = it.costoAnt > 0.001 ? ((it.pvActual / it.costoAnt) - 1) * 100 : null;
      const markupNuevoPct  = it.costoNvo > 0.001 ? ((precioMostrado / it.costoNvo) - 1) * 100 : null;

      const actionHtml = markupAuto
        ? `<div class="cv2-post-aldia-wrap">
             <span class="cv2-post-badge-markup" title="Precio recalculado solo por el markup predeterminado de este producto">Markup fijo (${esc(String(it.markupFijo))}%)</span>
             <button class="cv2-post-editar-aldia-btn" data-idx="${i}" data-prodid="${esc(it.productoId)}"
                     data-volver="markup" title="Corregir este precio">✎</button>
           </div>`
        : yaGuardada
        ? `<div class="cv2-post-aldia-wrap">
             <span class="cv2-post-badge-guardado">✓ Guardado</span>
             <button class="cv2-post-editar-aldia-btn" data-idx="${i}" data-prodid="${esc(it.productoId)}"
                     data-volver="guardado" title="Corregir este precio">✎</button>
           </div>`
        : yaIgnorada
        ? `<div class="cv2-post-aldia-wrap">
             <span class="cv2-post-badge-mantenido">Precio Mantenido</span>
             <button class="cv2-post-editar-aldia-btn" data-idx="${i}" data-prodid="${esc(it.productoId)}"
                     data-volver="mantenido" title="Cambiar de opinión">✎</button>
           </div>`
        : !hasPriceChange
        ? `<div class="cv2-post-aldia-wrap">
             <span class="cv2-post-badge-aldia">✓ Al día</span>
             <button class="cv2-post-editar-aldia-btn" data-idx="${i}" data-prodid="${esc(it.productoId)}"
                     data-volver="aldia" title="Editar precio manualmente">✎</button>
           </div>`
        : `<div class="cv2-post-action-wrap">
             <button class="cv2-post-actualizar-btn" data-idx="${i}" data-prodid="${esc(it.productoId)}">✓ Actualizar</button>
             <button class="cv2-post-ignorar-btn" data-idx="${i}">⊘ Ignorar</button>
           </div>`;

      return `
        <tr class="${rowClass}" data-idx="${i}" data-costo="${it.costoNvo}">
          <td class="cv2-post-td-num">${i + 1}</td>
          <td class="cv2-post-td-cod">${esc(it.barcode || '—')}</td>
          <td class="cv2-post-td-nombre">${esc(it.nombre)}</td>
          <td class="cv2-post-td-cant c">[${it.cantUds}]</td>
          <td class="cv2-post-costo-ant r">${fmt$(it.costoAnt)}</td>
          <td class="cv2-post-costo-nuevo r">${fmt$(it.costoNvo)}</td>
          <td class="c"><span class="${varClass}">${varText}</span></td>
          <td class="cv2-post-pv-actual r">
            ${fmt$(it.pvActual)}
            ${markupBadgeHtml(markupActualPct, distProveedor)}
          </td>
          <td>
            <div class="cv2-post-precio-input-wrap">
              <input type="number" class="cv2-post-precio-input" data-idx="${i}"
                     data-sugerido="${pvSugFmt}" data-pvactual="${it.pvActual.toFixed(2)}"
                     value="${markupAuto ? pvSugFmt
                            : yaGuardada ? Number(it.pvGuardado).toFixed(2)
                            : yaIgnorada ? it.pvActual.toFixed(2) : pvSugFmt}"
                     ${markupAuto || yaGuardada || yaIgnorada ? 'disabled' : ''}
                     step="0.01" min="0">
              <button class="cv2-post-recalc-btn" data-idx="${i}" title="Recalcular precio sugerido">&#x21bb;</button>
            </div>
            ${markupBadgeHtml(markupNuevoPct, distProveedor, i)}
            <div class="cv2-post-bajo-costo-warn" data-idx="${i}" style="display:none">
              ⚠ Precio por debajo del costo
            </div>
          </td>
          <td class="cv2-post-td-accion">${actionHtml}</td>
        </tr>`;
    }).join('');

    root.innerHTML = `
      <div class="cv2-post-root">

        <!-- Header -->
        <div class="cv2-post-header">
          <div>
            <div class="cv2-post-header-title">Compras — Ajuste de Precios</div>
            <div class="cv2-post-header-sub">Ajuste Post-Compra</div>
          </div>
        </div>

        <!-- Form bar: purchase summary -->
        <div class="cv2-post-form-bar">
          <div class="cv2-post-fb-field">
            <div class="cv2-post-fb-label">Proveedor</div>
            <div class="cv2-post-fb-value">${esc(_prov)}</div>
          </div>
          <div class="cv2-post-fb-field">
            <div class="cv2-post-fb-label">Nro. Factura</div>
            <div class="cv2-post-fb-value">${esc(facturaStr)}</div>
          </div>
          <div class="cv2-post-fb-field">
            <div class="cv2-post-fb-label">Fecha Emisión</div>
            <div class="cv2-post-fb-value">${esc(fechaFmt)}</div>
          </div>
          <div class="cv2-post-fb-field">
            <div class="cv2-post-fb-label">Condición de Pago</div>
            <div class="${_cond === 'efectivo' ? 'cv2-post-chip-contado' : 'cv2-post-chip-cc'}">${esc(condStr)}</div>
          </div>
          <div class="cv2-post-total-block">
            <div class="cv2-post-total-label">Total Compra: <span class="cv2-post-total-amount">${fmt$(totalAMostrar)}</span></div>
            <div class="${verifyMismatch ? 'cv2-post-verify-warn' : 'cv2-post-verify-ok'}">
              ${verifyMismatch
                ? `⚠ Advertencia: no coincide con ${controlLabel} (${fmt$(controlValue)})`
                : `✓ Ingreso verificado: coincide con ${controlLabel} (Control)`}
            </div>
            ${state.condicionPago === 'efectivo' && !sesion
              ? `<div class="cv2-post-verify-warn">⚠ Sin sesión de caja abierta — egreso no registrado</div>`
              : ''}
          </div>
        </div>

        <!-- Orphan credit hook (populated after render) -->
        <div id="cv2-post-credito-wrap"></div>

        <!-- Impact banner -->
        <div class="cv2-post-banner">
          <span class="cv2-post-banner-icon">↻</span>
          <span>
            <strong>RESUMEN DE INGRESO DE STOCK:</strong>
            Se procesaron <strong>${totalArticulos}</strong> artículos distintos,
            sumando <strong>${totalUds} unidades totales</strong> al stock.
          </span>
        </div>

        <!-- Markup de referencia del proveedor (pedido del usuario, 18/11/2026):
             el color de los badges de markup no alcanza solo -- hace falta poder
             ver el número contra el que se está comparando. -->
        <div class="cv2-post-markup-ref-banner">
          <span class="cv2-post-banner-icon">📊</span>
          ${distProveedor ? `
            <span>
              <strong>Markup de referencia de ${esc(_prov)}</strong>
              (últimos ${MARKUP_DIST_DIAS} días, ${distProveedor.n} productos comprados):
              <span style="color:${MARKUP_BADGE_COLOR.bajo}">● bajo &lt; ${distProveedor.p33.toFixed(1)}%</span> ·
              <span style="color:${MARKUP_BADGE_COLOR.normal}">● normal ${distProveedor.p33.toFixed(1)}–${distProveedor.p66.toFixed(1)}%</span> ·
              <span style="color:${MARKUP_BADGE_COLOR.alto}">● alto &gt; ${distProveedor.p66.toFixed(1)}%</span>
            </span>
          ` : `
            <span>
              Todavía no hay suficientes compras de <strong>${esc(_prov)}</strong> en los últimos ${MARKUP_DIST_DIAS} días
              (hacen falta al menos ${MARKUP_DIST_MIN_N} productos distintos) para calcular un markup de referencia —
              los porcentajes de abajo se muestran sin color.
            </span>
          `}
        </div>

        <!-- Table -->
        <div class="cv2-post-table-section">
          <div class="cv2-post-table-title">Listado de Productos con Cambios Aplicados</div>
          <table class="cv2-post-table">
            <thead>
              <tr>
                <th class="c">#</th>
                <th>Código</th>
                <th>Descripción</th>
                <th class="c">Cant. Ingresada</th>
                <th class="r">Costo Ant.</th>
                <th class="r">Costo Actual</th>
                <th class="c">Variación % Costo</th>
                <th class="r">Precio Venta Actual</th>
                <th class="r">NUEVO PRECIO Venta (Sugerido)</th>
                <th>Acción</th>
              </tr>
            </thead>
            <tbody id="cv2-post-tbody">
              ${rowsHtml}
            </tbody>
          </table>
        </div>

        <!-- Footer -->
        <div class="cv2-post-footer">
          <button class="cv2-post-btn-save-all" id="cv2-post-btn-save-all">
            ✓ Guardar Todos los Precios
          </button>
          <button class="cv2-post-btn-pausar" id="cv2-post-btn-pausar">
            ${textoPausar()}
          </button>
          <button class="cv2-post-btn-finish" id="cv2-post-btn-finish">
            Siguiente · F10
          </button>
        </div>

      </div>
    `;

    // ── Orphan credit hook ────────────────────────────────────────────────────
    // Only relevant when compra is on credit (saldo pendiente) and there are
    // pre-existing orphan payments for this supplier.
    if (compraId && state.condicionPago === 'pendiente') {
      const creditoWrap = ge('cv2-post-credito-wrap');
      if (creditoWrap) {
        // Read orphan credits directly from DB (no dependency on external module)
        const pagos = db().query(
          `SELECT p.id, p.fecha,
                  COALESCE((SELECT SUM(m.monto) FROM pagos_proveedores_metodos m WHERE m.pago_id = p.id), 0) AS total_pago
           FROM pagos_proveedores p
           WHERE p.proveedor_id = ?
           ORDER BY p.fecha ASC`,
          [state.proveedorId]
        ).map(p => {
          const imputado = parseFloat(
            db().query(`SELECT COALESCE(SUM(monto_imputado),0) AS t FROM imputaciones_pagos WHERE pago_id=?`, [p.id])[0]?.t
          ) || 0;
          return { ...p, credito: (parseFloat(p.total_pago) || 0) - imputado };
        }).filter(p => p.credito > 0.01);

        const totalCredito = pagos.reduce((s, p) => s + p.credito, 0);

        if (totalCredito > 0.01) {
          const saldoCompra = neto; // condicion=pendiente, nada fue imputado aún
          const aAplicar    = Math.min(totalCredito, saldoCompra);
          const saldoResta  = Math.max(0, saldoCompra - aAplicar);
          const sobrante    = Math.max(0, totalCredito - saldoCompra);

          // Build method summary for orphan payments
          const pagoIds = pagos.map(p => `'${p.id}'`).join(',');
          const metodosRows = pagoIds.length
            ? db().query(`SELECT metodo, SUM(monto) as total FROM pagos_proveedores_metodos WHERE pago_id IN (${pagoIds}) GROUP BY metodo`)
            : [];
          const METODO_LABEL = { efectivo: 'Efectivo', transferencia: 'Transferencia', caja_seamus: 'Caja Seamus', mercadopago: 'MercadoPago', nota_credito: 'Nota de crédito' };
          const metodosLabel = metodosRows.map(m => `${METODO_LABEL[m.metodo] || m.metodo}: ${fmt$(m.total)}`).join(' · ');

          creditoWrap.innerHTML = `
            <div class="cv2-post-credito-banner" id="cv2-credito-banner">
              <div class="cv2-post-credito-icon">💡</div>
              <div class="cv2-post-credito-body">
                <strong>Pago adelantado disponible</strong>
                <span>
                  Hay <strong>${fmt$(totalCredito)}</strong> en pagos sin aplicar de
                  <em>${esc(state.proveedorNombre)}</em>${metodosLabel ? ` <small style="opacity:.75">(${metodosLabel})</small>` : ''}.
                  ${aAplicar < saldoCompra
                    ? `Aplicando quedaría un saldo de <strong>${fmt$(saldoResta)}</strong>.`
                    : `Aplicando, la compra quedará <strong>completamente saldada</strong>.`}
                  ${sobrante > 0.01 ? ` Sobrante: <strong>${fmt$(sobrante)}</strong> se mantiene como crédito a favor.` : ''}
                </span>
              </div>
              <div class="cv2-post-credito-actions">
                <button class="cv2-post-credito-btn-si" id="cv2-credito-btn-si">
                  ✓ Aplicar ${fmt$(aAplicar)}
                </button>
                <button class="cv2-post-credito-btn-no" id="cv2-credito-btn-no">
                  Dejar pendiente
                </button>
              </div>
            </div>
          `;

          ge('cv2-credito-btn-si').addEventListener('click', () => {
            // Apply orphan credits oldest-first up to compra saldo
            let restante = saldoCompra;
            try {
              db().beginBatch();
              for (const p of pagos) {
                if (restante <= 0.01) break;
                const monto = Math.min(restante, p.credito);
                db().run(
                  `INSERT INTO imputaciones_pagos (id, pago_id, compra_id, monto_imputado, fecha)
                   VALUES (?, ?, ?, ?, ?)`,
                  [uuid(), p.id, compraId, monto, todayDate()]
                );
                // El pago original viaja a la otra compu con sus imputaciones
                // embebidas (ver denormalizePagoProveedor en sync.js) — sin
                // esto, la otra compu nunca se entera de que se aplicó.
                db().run(
                  `UPDATE pagos_proveedores SET sync_status='pending', updated_at=? WHERE id=?`,
                  [nowISO(), p.id]
                );
                restante -= monto;
              }
              db().commitBatch();

              const aplicado = saldoCompra - Math.max(0, restante);
              const nuevoSaldo = Math.max(0, saldoCompra - aplicado);
              creditoWrap.innerHTML = `
                <div class="cv2-post-credito-banner cv2-post-credito-ok">
                  <div class="cv2-post-credito-icon">✅</div>
                  <div class="cv2-post-credito-body">
                    <strong>Crédito aplicado</strong>
                    <span>
                      Se aplicaron <strong>${fmt$(aplicado)}</strong>.
                      ${nuevoSaldo > 0.01
                        ? `Saldo pendiente de esta compra: <strong>${fmt$(nuevoSaldo)}</strong>.`
                        : `Esta compra quedó <strong>completamente saldada</strong>.`}
                    </span>
                  </div>
                </div>
              `;
            } catch(e) {
              db().rollbackBatch();
              console.error('Error aplicando crédito:', e);
            }
          });

          ge('cv2-credito-btn-no').addEventListener('click', () => {
            creditoWrap.innerHTML = `
              <div class="cv2-post-credito-banner cv2-post-credito-dismissed">
                <div class="cv2-post-credito-icon">📋</div>
                <div class="cv2-post-credito-body">
                  <span>Crédito no aplicado. Podés imputarlo desde <strong>Cuentas Corrientes</strong> cuando quieras.</span>
                </div>
              </div>
            `;
          });
        }
      }
    }

    // ── Helpers ───────────────────────────────────────────────────────────────
    function checkBajoCosto(idx) {
      const tr     = root.querySelector(`.cv2-post-tr[data-idx="${idx}"]`);
      const input  = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
      const warn   = root.querySelector(`.cv2-post-bajo-costo-warn[data-idx="${idx}"]`);
      if (!tr || !input || !warn) return;
      const costo  = parseFloat(tr.dataset.costo) || 0;
      const precio = parseFloat(input.value) || 0;
      const bajo   = precio > 0 && precio < costo;
      warn.style.display = bajo ? 'block' : 'none';
      input.classList.toggle('cv2-post-input-bajo-costo', bajo);
    }

    // Recalcula el badge de markup "Nuevo Precio" a partir de lo que esté
    // puesto AHORA en el input (no siempre pvSugerido: la cajera lo puede
    // haber corregido a mano) -- se llama en cada punto donde el valor del
    // input cambia, sea por tipeo, por "recalcular" o por guardar/ignorar.
    function updateMarkupBadge(idx) {
      const tr     = root.querySelector(`.cv2-post-tr[data-idx="${idx}"]`);
      const input  = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
      const badge  = root.querySelector(`.cv2-post-markup-badge[data-idx="${idx}"]`);
      if (!tr || !input || !badge) return;
      const costo  = parseFloat(tr.dataset.costo) || 0;
      const precio = parseFloat(input.value) || 0;
      const markupPct = costo > 0.001 && precio > 0 ? ((precio / costo) - 1) * 100 : null;
      if (markupPct == null) { badge.textContent = ''; badge.removeAttribute('title'); return; }
      const clase = clasificarMarkup(markupPct, distProveedor);
      badge.style.color = clase ? MARKUP_BADGE_COLOR[clase] : '#8090a0';
      badge.textContent = `${markupPct.toFixed(1)}%`;
      badge.title = distProveedor
        ? `Markup ${clase} frente a lo que le compraste a este proveedor en los últimos ${MARKUP_DIST_DIAS} días (n=${distProveedor.n})`
        : 'Sin suficientes compras recientes de este proveedor para comparar';
    }

    function markRowSaved(idx) {
      const actWrap = root.querySelector(`.cv2-post-tr[data-idx="${idx}"] .cv2-post-td-accion`);
      const input   = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
      const prodId  = items[idx]?.productoId || '';
      if (input) {
        // Se deja a la vista el precio que quedó guardado, no lo que hubiera
        // tipeado antes de cancelar una correccion.
        const guardado = parseFloat(items[idx]?.pvGuardado);
        if (!isNaN(guardado)) input.value = guardado.toFixed(2);
        input.disabled = true; input.style.opacity = '0.6';
      }
      updateMarkupBadge(idx);
      // El ✎ es el mismo que ya usaban las filas "Al dia": si te equivocaste
      // de precio, se corrige aca y no hay que ir al producto despues.
      if (actWrap) actWrap.innerHTML = `
        <div class="cv2-post-aldia-wrap">
          <span class="cv2-post-badge-guardado">✓ Guardado</span>
          <button class="cv2-post-editar-aldia-btn" data-idx="${idx}" data-prodid="${esc(prodId)}"
                  data-volver="guardado" title="Corregir este precio">✎</button>
        </div>`;
    }

    // Cancelar una edición sobre una fila "Markup fijo" sin llegar a guardar:
    // vuelve a mostrar el precio que el markup calculó solo (it.pvSugerido),
    // no lo que se haya tipeado antes de cancelar.
    function markRowMarkupAuto(idx) {
      const actWrap = root.querySelector(`.cv2-post-tr[data-idx="${idx}"] .cv2-post-td-accion`);
      const input   = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
      const item    = items[idx];
      if (!item) return;
      if (input) {
        input.value = item.pvSugerido.toFixed(2);
        input.disabled = true; input.style.opacity = '0.6';
      }
      updateMarkupBadge(idx);
      if (actWrap) actWrap.innerHTML = `
        <div class="cv2-post-aldia-wrap">
          <span class="cv2-post-badge-markup" title="Precio recalculado solo por el markup predeterminado de este producto">Markup fijo (${esc(String(item.markupFijo))}%)</span>
          <button class="cv2-post-editar-aldia-btn" data-idx="${idx}" data-prodid="${esc(item.productoId)}"
                  data-volver="markup" title="Corregir este precio">✎</button>
        </div>`;
    }

    function markRowIgnorado(idx) {
      // Queda anotado en el item para que sobreviva a una pausa.
      if (items[idx]) items[idx].ignorado = true;
      const actWrap  = root.querySelector(`.cv2-post-tr[data-idx="${idx}"] .cv2-post-td-accion`);
      const input    = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
      const tr       = root.querySelector(`.cv2-post-tr[data-idx="${idx}"]`);
      const pvActual = parseFloat(input?.dataset.pvactual) || 0;
      if (input)   { input.value = pvActual.toFixed(2); input.disabled = true; input.style.opacity = '0.5'; }
      updateMarkupBadge(idx);
      if (actWrap) actWrap.innerHTML = `
        <div class="cv2-post-aldia-wrap">
          <span class="cv2-post-badge-mantenido">Precio Mantenido</span>
          <button class="cv2-post-editar-aldia-btn" data-idx="${idx}"
                  data-prodid="${esc(items[idx]?.productoId || '')}"
                  data-volver="mantenido" title="Cambiar de opinión">✎</button>
        </div>`;
      if (tr)      tr.classList.add('cv2-post-tr-ignorado');
      const warn = root.querySelector(`.cv2-post-bajo-costo-warn[data-idx="${idx}"]`);
      if (warn) warn.style.display = 'none';
    }

    function doSaveRow(idx, prodId) {
      const input = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
      const nuevoPrecio = parseFloat(input?.value) || 0;
      if (nuevoPrecio <= 0) { alert('Precio inválido'); return; }
      const item = items[idx];

      // Markup fijo: si lo que se va a guardar difiere de lo que el markup
      // predeterminado calculó solo, preguntar si esto cambia el markup de
      // ahora en más o si es una excepción puntual de esta factura (pedido
      // del usuario, 30/9/2026). Sin pregunta -> se asume "solo esta vez":
      // el markup guardado no se toca, y la próxima compra que le cambie el
      // costo a este producto vuelve a aplicar el de siempre.
      if (item.markupFijo != null && Math.abs(nuevoPrecio - item.pvSugerido) > 0.01) {
        const actualizarDefault = confirm(
          `Este precio (${fmt$(nuevoPrecio)}) no coincide con el markup predeterminado de ` +
          `${item.nombre} (${item.markupFijo}%, que da ${fmt$(item.pvSugerido)}).\n\n` +
          `Aceptar = actualizar el markup predeterminado a partir de este precio (de ahora en más, las próximas compras van a calcular con el markup nuevo).\n` +
          `Cancelar = usar este precio SOLO esta vez (la próxima compra que le cambie el costo a este producto vuelve a aplicar el ${item.markupFijo}% de siempre).`
        );
        if (actualizarDefault && item.costoNvo > 0) {
          const nuevoMarkup = Math.round(((nuevoPrecio / item.costoNvo) - 1) * 10000) / 100;
          db().run(`UPDATE productos SET markup_fijo=?, sync_status='pending', updated_at=? WHERE id=?`,
                   [nuevoMarkup, nowISO(), prodId]);
        }
      }
      // Ya sea que el markup predeterminado haya cambiado o no, esta fila deja
      // de mostrarse como "recién auto-aplicada" -- lo que se ve ahora es una
      // corrección manual, con su propio ✓ Guardado.
      items[idx].markupAutoShown = false;

      db().conOrigenCambio({ origen: 'compra', refTipo: 'compras', refId: compraId,
                             detalle: 'Precio de venta revisado tras la compra' }, () =>
        db().run(`UPDATE productos SET precio_venta=?, ultima_modificacion_precio=?, sync_status='pending', updated_at=? WHERE id=?`,
                 [nuevoPrecio, nowISO(), nowISO(), prodId]));
      items[idx].pvGuardado = nuevoPrecio;
      items[idx].ignorado   = false;
      const hasFam = checkHasFamily(prodId);
      if (hasFam) {
        showHerenciaModal({ compraId, prodId, prodNombre: item.nombre, nuevoCosto: item.costoNvo,
                            nuevoPrecio, onDone: () => markRowSaved(idx) });
      } else {
        markRowSaved(idx);
      }
    }

    // ── Recalc buttons ────────────────────────────────────────────────────────
    root.querySelectorAll('.cv2-post-recalc-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const idx = parseInt(btn.dataset.idx, 10);
        const input = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
        if (!input) return;
        input.value = parseFloat(input.dataset.sugerido).toFixed(2);
        input.classList.remove('modified');
        checkBajoCosto(idx);
        updateMarkupBadge(idx);
      });
    });

    // ── Input: modified flag + bajo-costo + markup en vivo ────────────────────
    root.querySelectorAll('.cv2-post-precio-input').forEach(input => {
      input.addEventListener('input', () => {
        const idx = parseInt(input.dataset.idx, 10);
        const sugerido = parseFloat(input.dataset.sugerido).toFixed(2);
        input.classList.toggle('modified', input.value !== sugerido);
        checkBajoCosto(idx);
        updateMarkupBadge(idx);
      });
    });

    // ── Actualizar buttons ────────────────────────────────────────────────────
    root.querySelectorAll('.cv2-post-actualizar-btn').forEach(btn => {
      btn.addEventListener('click', () => doSaveRow(parseInt(btn.dataset.idx, 10), btn.dataset.prodid));
    });

    // ── Ignorar buttons ───────────────────────────────────────────────────────
    root.querySelectorAll('.cv2-post-ignorar-btn').forEach(btn => {
      btn.addEventListener('click', () => markRowIgnorado(parseInt(btn.dataset.idx, 10)));
    });

    // ── Editar precio en filas "Al día" (event delegation) ───────────────────
    function aldiaWrapHtml(idx, prodId) {
      return `<div class="cv2-post-aldia-wrap">
        <span class="cv2-post-badge-aldia">✓ Al día</span>
        <button class="cv2-post-editar-aldia-btn" data-idx="${idx}" data-prodid="${prodId}"
                data-volver="aldia" title="Editar precio manualmente">✎</button>
      </div>`;
    }

    root.addEventListener('click', e => {
      const editBtn   = e.target.closest('.cv2-post-editar-aldia-btn');
      const cancelBtn = e.target.closest('.cv2-post-cancelar-aldia-btn');

      if (editBtn) {
        const idx    = parseInt(editBtn.dataset.idx, 10);
        const prodId = editBtn.dataset.prodid;
        const actWrap = root.querySelector(`.cv2-post-tr[data-idx="${idx}"] .cv2-post-td-accion`);
        const input   = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
        const tr      = root.querySelector(`.cv2-post-tr[data-idx="${idx}"]`);
        if (!actWrap) return;
        // Las filas ya guardadas o mantenidas tienen el campo bloqueado.
        if (input) { input.disabled = false; input.style.opacity = ''; }
        tr?.classList.remove('cv2-post-tr-ignorado');
        // De donde venia, para saber a que estado volver si cancela.
        const volver = editBtn.dataset.volver || 'aldia';
        actWrap.innerHTML = `
          <div class="cv2-post-action-wrap">
            <button class="cv2-post-actualizar-btn" data-idx="${idx}" data-prodid="${prodId}">✓ Actualizar</button>
            <button class="cv2-post-cancelar-aldia-btn" data-idx="${idx}" data-prodid="${prodId}"
                    data-volver="${volver}">✕ Cancelar</button>
          </div>`;
        // Wire Actualizar directly (delegation doesn't cover doSaveRow)
        actWrap.querySelector('.cv2-post-actualizar-btn')
          .addEventListener('click', () => doSaveRow(idx, prodId));
        if (input) { input.focus(); input.select(); }
        checkBajoCosto(idx);
        updateMarkupBadge(idx);
      }

      if (cancelBtn) {
        const idx    = parseInt(cancelBtn.dataset.idx, 10);
        const prodId = cancelBtn.dataset.prodid;
        const volver = cancelBtn.dataset.volver || 'aldia';

        // Cancelar tiene que devolver la fila al estado en el que estaba, no
        // dejarla siempre como "Al dia": una fila guardada sigue guardada.
        if (volver === 'guardado')  { markRowSaved(idx);     return; }
        if (volver === 'mantenido') { markRowIgnorado(idx);  return; }
        if (volver === 'markup')    { markRowMarkupAuto(idx); return; }

        const actWrap = root.querySelector(`.cv2-post-tr[data-idx="${idx}"] .cv2-post-td-accion`);
        const input   = root.querySelector(`.cv2-post-precio-input[data-idx="${idx}"]`);
        if (input) input.value = parseFloat(input.dataset.pvactual).toFixed(2);
        updateMarkupBadge(idx);
        if (actWrap) actWrap.innerHTML = aldiaWrapHtml(idx, prodId);
      }
    });

    // ── Save all: solo filas con Actualizar activo ────────────────────────────
    ge('cv2-post-btn-save-all')?.addEventListener('click', () => {
      root.querySelectorAll('.cv2-post-actualizar-btn').forEach(btn => btn.click());
    });

    // Helper: construye el objeto a guardar en localStorage con el step y snap
    function buildPendingPayload() {
      return {
        step: 'post-compra',
        items,
        herenciaSincs: state.herenciaSincronizados,
        snap: {
          proveedorNombre: _prov,
          facturaPv:       _pv,
          numeroFactura:   _nf,
          fecha:           _fecha,
          condicionPago:   _cond,
          totalFactura:    _tf,
          neto,
          netoSubtotal,
          saldoAplicado,
          totalCompra,
        }
      };
    }


    // Pausar → guardar estado actual (sincroniza) y volver al POS. Antes esto
    // solo se podía retomar "desde Operaciones de Stock" en la MISMA compu
    // donde se pausó (localStorage) — ahora es una fila que llega a cualquier
    // otra máquina, incluido Admin-POS.
    ge('cv2-post-btn-pausar')?.addEventListener('click', () => {
      saveAjustePendiente(buildPendingPayload());
      window.SGA_Utils.showNotification('Ajuste pausado. Podés retomarlo desde Operaciones de Stock (en esta u otra computadora).', 'info');
      irAVentaNueva();
    });

    // Finish → resumen final antes de ir al POS
    ge('cv2-post-btn-finish')?.addEventListener('click', () => {
      showResumenFinal({ items, herenciaSincs: state.herenciaSincronizados });
    });

    // Markup fijo + familia (pedido del usuario, 30/9/2026): si el precio se
    // recalculó solo para un producto que tiene familia (madre/hijos con
    // herencia), preguntar si sincronizarla -- mismo wizard que ya se abre al
    // corregir un precio a mano, uno por uno (es un modal, no puede haber dos
    // abiertos a la vez). showSuccessScreen() puede volver a renderizarse para
    // los MISMOS items (retomar una compra pausada, o "Volver" desde el
    // Resumen Final) -- sin esta marca, cada re-render volvería a preguntar
    // por productos ya consultados. markupFamiliaPreguntado vive en el item
    // mismo (como markupAutoShown), así que sobrevive tanto en memoria como
    // en el localStorage de buildPendingPayload().
    const familiaPendientesMarkup = items.filter(it =>
      it.markupFijo != null && it.markupAutoShown === true
      && !it.markupFamiliaPreguntado && checkHasFamily(it.productoId)
    );
    (function procesarFamiliaPendientesMarkup(cola) {
      if (!cola.length) return;
      const [it, ...resto] = cola;
      it.markupFamiliaPreguntado = true;
      showHerenciaModal({
        compraId,
        prodId: it.productoId, prodNombre: it.nombre,
        nuevoCosto: it.costoNvo, nuevoPrecio: it.pvSugerido,
        onDone: () => procesarFamiliaPendientesMarkup(resto),
      });
    })(familiaPendientesMarkup);
  }

  // ── Resumen Final (paso previo al POS) ──────────────────────────────────────
  function showResumenFinal({ items, herenciaSincs }) {
    const root = ge('cv2-root');
    if (!root) return;

    // Persistir para poder restaurar al volver del editor o reanudar más tarde
    // (sincroniza, igual que el paso anterior — ver saveAjustePendiente).
    saveAjustePendiente({ step: 'resumen-final', items, herenciaSincs });

    // ── Preparar datos ────────────────────────────────────────────────────────
    const esNuevo = (it) => it.isNuevo === true || (parseFloat(it.pvActual) || 0) === 0;

    const conCambios = items.filter(it => {
      if (esNuevo(it)) return false;
      const costoCambio = Math.abs((parseFloat(it.costoNvo) || 0) - (parseFloat(it.costoAnt) || 0)) > 0.001;
      return costoCambio || it.pvGuardado != null;
    });
    const cartIds      = new Set(items.map(it => it.productoId));
    const herenciaExtra = herenciaSincs.filter(h => !cartIds.has(h.id));
    const nuevos       = items.filter(it => esNuevo(it));
    const hayCambios   = conCambios.length > 0 || herenciaExtra.length > 0;
    const hayNuevos    = nuevos.length > 0;

    // Unified list for share text generation
    const allCambios = [
      ...conCambios.map(it => ({
        nombre: it.nombre, barcode: it.barcode || '',
        costoAnt: parseFloat(it.costoAnt) || 0, costoNvo: parseFloat(it.costoNvo) || 0,
        pvAnt: parseFloat(it.pvActual) || 0, pvNvo: it.pvGuardado ?? null,
        badge: null,
      })),
      ...herenciaExtra.map(h => ({
        nombre: h.nombre, barcode: '',
        costoAnt: h.costoAnt, costoNvo: h.costoNvo,
        pvAnt: h.pvAnt, pvNvo: h.hp ? h.pvNvo : null,
        badge: 'Familia',
      })),
    ];

    // ── Row builders ──────────────────────────────────────────────────────────
    let rowIdx = 0;
    const rowCambio = (p) => {
      const i = rowIdx++;
      const costoTag = Math.abs(p.costoNvo - p.costoAnt) > 0.001
        ? `<span class="cv2-rf-chip cv2-rf-chip-costo">${fmt$(p.costoAnt)} → ${fmt$(p.costoNvo)}</span>`
        : `<span class="cv2-rf-chip cv2-rf-chip-nc">Sin cambio de costo</span>`;
      const precioTag = p.pvNvo != null && Math.abs(p.pvNvo - (p.pvAnt || 0)) > 0.001
        ? `<span class="cv2-rf-chip cv2-rf-chip-precio">${fmt$(p.pvAnt)} → ${fmt$(p.pvNvo)}</span>`
        : p.pvNvo != null
          ? `<span class="cv2-rf-chip cv2-rf-chip-nc">Sin cambio de precio</span>`
          : `<span class="cv2-rf-chip cv2-rf-chip-nc">Precio no modificado</span>`;
      return `<tr>
        <td class="cv2-rf-td-chk c"><input type="checkbox" class="cv2-rf-chk" data-sec="cambios" data-i="${i}" checked></td>
        <td class="cv2-rf-td-nombre">${p.badge ? `<span class="cv2-rf-badge">${p.badge}</span> ` : ''}${esc(p.nombre)}</td>
        <td class="cv2-rf-td-cod">${esc(p.barcode || '—')}</td>
        <td>${costoTag}</td>
        <td>${precioTag}</td>
      </tr>`;
    };

    let nuevoIdx = 0;
    const rowNuevo = (it) => {
      const i = nuevoIdx++;
      return `<tr>
        <td class="cv2-rf-td-chk c"><input type="checkbox" class="cv2-rf-chk" data-sec="nuevos" data-i="${i}" checked></td>
        <td class="cv2-rf-td-nombre">${esc(it.nombre)}</td>
        <td class="cv2-rf-td-cod">${esc(it.barcode || '—')}</td>
        <td>${fmt$(it.costoNvo)}</td>
        <td>${it.pvGuardado != null ? fmt$(it.pvGuardado) : '—'}</td>
        <td><button class="cv2-rf-btn-edit" data-prodid="${esc(it.productoId)}">✏ Editar</button></td>
      </tr>`;
    };

    const cambiosRows = allCambios.map(p => rowCambio(p)).join('');
    const nuevosRows  = nuevos.map(it => rowNuevo(it)).join('');

    // ── Share text builder ────────────────────────────────────────────────────
    function buildShareText() {
      const lines = ['*Resumen de Cambios — Sistema Kalulu*', ''];
      const checked = root.querySelectorAll('.cv2-rf-chk[data-sec="cambios"]:checked');
      if (checked.length) {
        lines.push('*Cambios de Costo y/o Precio:*');
        checked.forEach(chk => {
          const i = parseInt(chk.dataset.i, 10);
          const p = allCambios[i];
          if (!p) return;
          const costoPart = Math.abs(p.costoNvo - p.costoAnt) > 0.001
            ? `Costo: ${fmt$(p.costoAnt)} → ${fmt$(p.costoNvo)}`
            : null;
          const precioPart = p.pvNvo != null && Math.abs(p.pvNvo - (p.pvAnt || 0)) > 0.001
            ? `Precio: ${fmt$(p.pvAnt)} → ${fmt$(p.pvNvo)}`
            : null;
          const cambioStr = [costoPart, precioPart].filter(Boolean).join(' | ');
          lines.push(`• ${p.nombre}${p.barcode ? ` (${p.barcode})` : ''}: ${cambioStr || 'sin cambios'}`);
        });
        lines.push('');
      }
      const checkedN = root.querySelectorAll('.cv2-rf-chk[data-sec="nuevos"]:checked');
      if (checkedN.length) {
        lines.push('*Productos Nuevos:*');
        checkedN.forEach(chk => {
          const i = parseInt(chk.dataset.i, 10);
          const it = nuevos[i];
          if (!it) return;
          lines.push(`• ${it.nombre}${it.barcode ? ` (${it.barcode})` : ''} — Costo: ${fmt$(it.costoNvo)}`);
        });
      }
      return lines.join('\n');
    }

    // ── HTML ──────────────────────────────────────────────────────────────────
    root.innerHTML = `
      <div class="cv2-rf-root">
        <div class="cv2-rf-header">
          <div style="display:flex;align-items:center;gap:16px">
            <button class="cv2-rf-btn-volver" id="cv2-rf-btn-volver">← Volver</button>
            <div>
              <div class="cv2-rf-header-title">Resumen de Cambios</div>
              <div class="cv2-rf-header-sub">Modificaciones aplicadas durante esta compra</div>
            </div>
          </div>
          <div class="cv2-rf-header-actions">
            <button class="cv2-rf-btn-share" id="cv2-rf-btn-wa" title="Compartir por WhatsApp">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413z"/></svg>
              WhatsApp
            </button>
            <button class="cv2-rf-btn-share cv2-rf-btn-share-mail" id="cv2-rf-btn-mail" title="Compartir por Email">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m2 7 10 7 10-7"/></svg>
              Email
            </button>
          </div>
        </div>

        <div class="cv2-rf-body">
          ${hayCambios ? `
          <div class="cv2-rf-section">
            <div class="cv2-rf-section-title">Cambios de Costo y/o Precio</div>
            <table class="cv2-rf-table">
              <thead><tr>
                <th class="c"><input type="checkbox" class="cv2-rf-chk-all" data-sec="cambios" checked title="Seleccionar todos"></th>
                <th>Producto</th><th>Código</th><th>Costo</th><th>Precio Venta</th>
              </tr></thead>
              <tbody>${cambiosRows}</tbody>
            </table>
          </div>` : `
          <div class="cv2-rf-section cv2-rf-empty">
            No hubo modificaciones de costo o precio en esta compra.
          </div>`}

          ${hayNuevos ? `
          <div class="cv2-rf-section">
            <div class="cv2-rf-section-title">Productos Nuevos</div>
            <table class="cv2-rf-table">
              <thead><tr>
                <th class="c"><input type="checkbox" class="cv2-rf-chk-all" data-sec="nuevos" checked title="Seleccionar todos"></th>
                <th>Producto</th><th>Código de Barras</th><th>Costo</th><th>Precio Venta</th><th></th>
              </tr></thead>
              <tbody>${nuevosRows}</tbody>
            </table>
          </div>` : ''}
        </div>

        <div class="cv2-rf-footer">
          <button class="cv2-rf-btn-pausar" id="cv2-rf-btn-pausar">${textoPausar()}</button>
          <button class="cv2-rf-btn-pos" id="cv2-rf-btn-pos">Finalizar · Ir al POS · F10</button>
        </div>
      </div>`;

    // ── Eventos ───────────────────────────────────────────────────────────────
    // Select-all por sección
    root.querySelectorAll('.cv2-rf-chk-all').forEach(allChk => {
      allChk.addEventListener('change', function() {
        const sec = this.dataset.sec;
        root.querySelectorAll(`.cv2-rf-chk[data-sec="${sec}"]`).forEach(c => { c.checked = this.checked; });
      });
    });
    // Si se desmarca una fila, desmarcar el select-all
    root.querySelectorAll('.cv2-rf-chk').forEach(chk => {
      chk.addEventListener('change', function() {
        const sec = this.dataset.sec;
        const all = root.querySelector(`.cv2-rf-chk-all[data-sec="${sec}"]`);
        if (all && !this.checked) all.checked = false;
      });
    });

    // Compartir
    root.getElementById?.('cv2-rf-btn-wa') ?? root.querySelector('#cv2-rf-btn-wa');
    root.querySelector('#cv2-rf-btn-wa')?.addEventListener('click', () => {
      const text = buildShareText();
      window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank');
    });
    root.querySelector('#cv2-rf-btn-mail')?.addEventListener('click', () => {
      const text = buildShareText();
      const subject = encodeURIComponent('Resumen de Cambios — Sistema Kalulu');
      const body    = encodeURIComponent(text);
      window.open(`mailto:?subject=${subject}&body=${body}`, '_self');
    });

    root.querySelector('#cv2-rf-btn-volver')?.addEventListener('click', () => {
      // Volver al paso anterior (ajuste de precios) usando los items guardados
      const saved = getAjustePendiente();
      if (saved) {
        try {
          showSuccessScreen({
            total: saved.snap?.neto ?? 0,
            neto: saved.snap?.neto ?? 0,
            totalCompra: saved.snap?.totalCompra ?? null,
            netoSubtotal: saved.snap?.netoSubtotal ?? null,
            saldoAplicado: saved.snap?.saldoAplicado ?? 0,
            sesion: null,
            preEnrichedItems: saved.items,
            snap: saved.snap ?? null,
          });
          return;
        } catch(e) { /* fallback */ }
      }
      window.location.hash = '#pos';
    });

    root.querySelector('#cv2-rf-btn-pausar')?.addEventListener('click', () => {
      window.SGA_Utils.showNotification('Ajuste pausado. Podés retomarlo desde Operaciones de Stock.', 'info');
      irAVentaNueva();
    });

    root.querySelector('#cv2-rf-btn-pos')?.addEventListener('click', () => {
      clearAjustePendiente();
      localStorage.removeItem('compras_resumen_editados');
      window.location.hash = '#pos';
    });

    // Aplicar estado "editado" a botones de productos ya editados
    const editados = JSON.parse(localStorage.getItem('compras_resumen_editados') || '[]');
    root.querySelectorAll('.cv2-rf-btn-edit').forEach(btn => {
      if (editados.includes(btn.dataset.prodid)) markBtnEditado(btn);

      btn.addEventListener('click', () => {
        const lista = JSON.parse(localStorage.getItem('compras_resumen_editados') || '[]');
        if (!lista.includes(btn.dataset.prodid)) lista.push(btn.dataset.prodid);
        localStorage.setItem('compras_resumen_editados', JSON.stringify(lista));
        sessionStorage.setItem('editor_returnTo', '#compras_v2');
        sessionStorage.setItem('compras_resumen_editor_return', '1');
        window.location.hash = `#editor-producto/${btn.dataset.prodid}`;
      });
    });

    function markBtnEditado(btn) {
      btn.textContent = '✓ Editado';
      btn.classList.add('cv2-rf-btn-edit-done');
      btn.disabled = true;
    }
  }

  // ── Family helpers ───────────────────────────────────────────────────────────
  // Una sola definicion de "pertenece a una familia", en familia.js. Antes esta
  // copia se guiaba por la bandera es_madre y devolvia false para productos que
  // tenian hijos con la bandera sin poner: por eso el wizard tampoco se abria
  // desde el ajuste post-compra.
  function checkHasFamily(prodId) {
    return Familia.tieneFamilia(prodId);
  }

  // El wizard de familia vive en js/modules/familia.js (se comparte con el
  // editor de productos). Aca solo se le pasa el callback que alimenta el
  // resumen final de la compra.
  function showHerenciaModal({ prodId, prodNombre, nuevoCosto, nuevoPrecio, onDone, compraId = null }) {
    Familia.showHerenciaModal({
      prodId, prodNombre, nuevoCosto, nuevoPrecio, onDone, compraId,
      onSync: (info) => {
        if (!state.herenciaSincronizados.find(x => x.id === info.id)) {
          state.herenciaSincronizados.push(info);
        }
      },
    });
  }

  // ── Keyboard ─────────────────────────────────────────────────────────────────
  let _docKeydown = null;
  // Cierra el panel de acciones rápidas de Revisión al clickear afuera --
  // documentado a nivel modulo para poder sacarlo en destroy() (ver nota de
  // CLAUDE.md: un listener en document que sobrevive a la navegacion siguiente).
  let _docClickRevPanel = null;
  // Handles de Buscador.attachDropdownKeyboard() para los buscadores de
  // sustituto/madre -- se enganchan una sola vez en init() y se resetean
  // (reset()) en cada búsqueda nueva, ver buscarSustQuick/buscarMadreQuick.
  let sustKbNav  = null;
  let madreKbNav = null;
  // Selección múltiple (pedido del usuario, 2/10/2026): marcar con espacio
  // (o el checkbox) varios candidatos antes de aplicar el cambio a todos de
  // una vez, en vez de repetir "Asociar sustituto"/"Asignar madre" uno por
  // uno. Se reinicia cada vez que se abre el modal (openSustQuickModal /
  // openMadreQuickModal) -- sobrevive a re-búsquedas dentro de la MISMA
  // apertura para poder buscar en varias tandas e ir sumando candidatos.
  let sustMarcados  = new Map(); // id -> nombre
  let madreMarcados = new Map();

  function setupKeyboard() {
    _docKeydown = e => {
      const active = document.activeElement;
      const tag    = active?.tagName;
      const isInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      // Con el modal rápido de sustituto/madre abierto, el teclado es de ESE
      // modal -- antes Escape se filtraba hasta acá y ejecutaba una acción de
      // la pantalla de atrás (ej. "volver" la búsqueda de Revisión) mientras
      // el modal seguía abierto encima (pedido del usuario, 2/10/2026: "el
      // teclado debe servir para lo que se ve más al frente").
      const sustOverlay  = ge('cv2-sust-overlay');
      const madreOverlay = ge('cv2-madre-overlay');
      if ((sustOverlay && sustOverlay.style.display !== 'none')
          || (madreOverlay && madreOverlay.style.display !== 'none')) {
        if (e.key === 'Escape') {
          e.preventDefault();
          if (sustOverlay)  sustOverlay.style.display  = 'none';
          if (madreOverlay) madreOverlay.style.display = 'none';
        }
        return;
      }

      if (e.key === 'F10') {
        e.preventDefault();
        const reviewOverlay = ge('cv2-review-overlay');
        if (reviewOverlay && reviewOverlay.style.display !== 'none') {
          ge('cv2-rev-btn-confirmar')?.click();
        } else if (ge('cv2-rf-btn-pos')) {
          ge('cv2-rf-btn-pos').click();
        } else if (ge('cv2-post-btn-finish')) {
          ge('cv2-post-btn-finish').click();
        } else {
          const btn = ge('cv2-btn-confirmar');
          if (btn && !btn.disabled) btn.click();
        }
        return;
      }

      if (e.key === 'Escape') {
        // Con un menú de acciones abierto, Escape cierra solo el menú (no toda
        // la pantalla de Revisión).
        if (document.querySelector('.cv2-rev-panel')) { cerrarPanelRevAcciones(); return; }
        const reviewOverlay = ge('cv2-review-overlay');
        if (reviewOverlay && reviewOverlay.style.display !== 'none') {
          hideReviewOverlay();
          return;
        }
      }

      if (e.key === 'Escape') {
        if (state.searchResults.length > 0) { e.preventDefault(); clearSearch(); return; }
        if (state.provResults.length > 0) {
          state.provResults = [];
          state.provHighlight = -1;
          renderProvDropdown();
          return;
        }
        return;
      }

      // Don't steal focus from cabecera inputs or cart row inputs
      if (['cv2-prov-search','cv2-condicion-compra','cv2-factura-pv','cv2-factura',
           'cv2-fecha','cv2-fecha-vencimiento','cv2-total-factura',
           'cv2-subtotal-neto','cv2-iva-105','cv2-iva-21','cv2-imp-interno',
           'cv2-percepcion-iva','cv2-percepcion-iibb'].includes(active?.id)) return;
      if (isInput && active?.closest?.('.cv2-cart-row')) return;

      // Redirect printable characters to scan input
      if (!isInput && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        ge('cv2-search')?.focus();
      }
    };
    document.addEventListener('keydown', _docKeydown);
  }

  function teardownKeyboard() {
    if (_docKeydown) { document.removeEventListener('keydown', _docKeydown); _docKeydown = null; }
    if (_docClickRevPanel) { document.removeEventListener('click', _docClickRevPanel); _docClickRevPanel = null; }
    cerrarPanelRevAcciones();   // saca también los listeners de scroll/resize del menú
  }

  // ── Init ─────────────────────────────────────────────────────────────────────
  function init() {
    teardownKeyboard();

    // Retomar desde operaciones_stock o desde el editor de producto
    const fromEditor  = sessionStorage.getItem('compras_resumen_editor_return');
    const fromRetomar = sessionStorage.getItem('compras_v2_retomar');
    if (fromEditor || fromRetomar) {
      sessionStorage.removeItem('compras_resumen_editor_return');
      sessionStorage.removeItem('compras_v2_retomar');
      state.currentUser = window.SGA_Auth.getCurrentUser();
      const saved = getAjustePendiente();
      if (saved) {
        try {
          if (fromEditor || saved.step === 'resumen-final') {
            // Retomar en el resumen final (último paso o retorno del editor)
            showResumenFinal({ items: saved.items, herenciaSincs: saved.herenciaSincs || [] });
          } else {
            // Retomar en el paso de ajuste de precios (post-compra)
            showSuccessScreen({
              total:            saved.snap?.neto ?? 0,
              neto:             saved.snap?.neto ?? 0,
              totalCompra:      saved.snap?.totalCompra ?? null,
              netoSubtotal:     saved.snap?.netoSubtotal ?? null,
              saldoAplicado:    saved.snap?.saldoAplicado ?? 0,
              sesion:           null,
              preEnrichedItems: saved.items,
              snap:             saved.snap ?? null,
            });
          }
          return;
        } catch (e) { /* si falla, continúa al init normal */ }
      }
    }

    state.currentUser  = window.SGA_Auth.getCurrentUser();
    state.sesionActiva = getSesionActiva(state.currentUser.sucursal_id);
    state.proveedorId           = null;
    state.proveedorNombre       = null;
    state.proveedorSaldo        = 0;
    state.proveedorCreditoDisponible = 0;
    state.aplicarSaldo          = false;
    state.condicionPago         = 'pendiente';
    state.condicionCompra       = '';
    state.facturaPv             = '';
    state.numeroFactura         = '';
    state.fecha                 = todayDate();
    state.fechaVencimiento      = '';
    state.totalFactura          = 0;
    state.subtotalNeto          = 0;
    state.iva105                = 0;
    state.iva21                 = 0;
    state.impInterno            = 0;
    state.percepcionIva         = 0;
    state.percepcionIibb        = 0;
    state.proveedorCondicionIva = null;
    state.proveedorAgRetIva     = 0;
    state.proveedorAgRetIibb    = 0;
    state.items                 = [];
    state.pendingAjustes        = [];
    state.pausadaId             = null;
    state.ajustePendienteId     = null;
    state.searchResults         = [];
    state.searchHighlight       = -1;
    state.searchQuerySaved      = '';
    state.modoMuestra           = false;
    state.provResults           = [];
    state.provHighlight         = -1;
    state.modoRemito            = false;
    state.vinculandoRemitoId    = null;
    state.remitoNumero          = '';

    // Mostrar banner si hay ajuste de precios pendiente de una compra anterior
    // (propia o de otra compu — ver ajustes_precio_pendientes / saveAjustePendiente)
    const pendingBanner = ge('cv2-pending-resumen-banner');
    const pendingSaved = getAjustePendiente();
    if (pendingBanner) {
      if (pendingSaved) {
        pendingBanner.style.display = 'flex';
        // Usar onclick para evitar listeners acumulados en recargas del módulo
        const btnRetomar = ge('cv2-pending-resumen-btn');
        const btnDescartar = ge('cv2-pending-resumen-descartar');
        if (btnRetomar) btnRetomar.onclick = () => {
          const saved = getAjustePendiente();
          if (!saved) return;
          try {
            showResumenFinal({ items: saved.items, herenciaSincs: saved.herenciaSincs || [] });
          } catch(e) { alert('No se pudo restaurar el ajuste pendiente.'); }
        };
        if (btnDescartar) btnDescartar.onclick = () => {
          if (!confirm('¿Descartás el ajuste de precios pendiente? Esta acción no se puede deshacer.')) return;
          clearAjustePendiente();
          localStorage.removeItem('compras_resumen_editados');
          pendingBanner.style.display = 'none';
        };
      } else {
        pendingBanner.style.display = 'none';
      }
    }

    // Set date default
    const fechaInp = ge('cv2-fecha');
    if (fechaInp) fechaInp.value = todayDate();

    // Condición de pago fija: siempre cuenta corriente
    state.condicionPago = 'pendiente';

    // ── Sin Factura / Remito mode ──
    ge('cv2-btn-sin-factura')?.addEventListener('click', toggleModoRemito);
    ge('cv2-remito-numero')?.addEventListener('input', e => { state.remitoNumero = e.target.value; });
    ge('cv2-remito-fecha')?.addEventListener('input', e => { state.fecha = e.target.value; });

    // Init remito fecha
    const remitoFechaInp = ge('cv2-remito-fecha');
    if (remitoFechaInp) remitoFechaInp.value = todayDate();

    // Badge de remitos pendientes
    updateRemitoBadge();

    // ── Remitos pendientes panel ──
    ge('cv2-btn-remitos-pendientes')?.addEventListener('click', openRemitosPanel);
    ge('cv2-remitos-close')?.addEventListener('click', () => {
      ge('cv2-remitos-overlay').style.display = 'none';
    });
    ge('cv2-remitos-overlay')?.addEventListener('click', e => {
      if (e.target === ge('cv2-remitos-overlay')) ge('cv2-remitos-overlay').style.display = 'none';
    });

    // ── Cabecera: condición de compra ──
    ge('cv2-condicion-compra')?.addEventListener('change', e => {
      state.condicionCompra = e.target.value;
      renderCabeceraFields();
      // If switching away from Factura A, clear auto-calc total
      if (!isFacturaA()) {
        state.totalFactura = 0;
        const tfInp = ge('cv2-total-factura');
        if (tfInp) tfInp.value = '';
      } else {
        updateTotalFactura();
      }
    });

    // ── Método de carga (paso 0) ──
    ge('cv2-metodo-tradicional')?.addEventListener('click', () => {
      state.metodoCarga = 'tradicional';
      showCabecera();
    });
    ge('cv2-metodo-foto')?.addEventListener('click', () => {
      state.metodoCarga = 'foto';
      showFotoCaptura();
    });
    ge('cv2-foto-volver')?.addEventListener('click', showMetodoCarga);
    ge('cv2-foto-elegir')?.addEventListener('click', () => ge('cv2-foto-input')?.click());
    ge('cv2-foto-input')?.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const { base64, mediaType, dataUrl } = await resizeImageToBase64(file);
        state._fotoBase64    = base64;
        state._fotoMediaType = mediaType;
        const previewImg  = ge('cv2-foto-preview');
        const previewWrap = ge('cv2-foto-preview-wrap');
        const interpretarBtn = ge('cv2-foto-interpretar');
        if (previewImg)  previewImg.src = dataUrl;
        if (previewWrap) previewWrap.style.display = 'block';
        if (interpretarBtn) interpretarBtn.style.display = '';
      } catch (err) {
        window.SGA_Utils.showNotification('No se pudo leer la imagen: ' + err.message, 'error');
      }
    });
    ge('cv2-foto-interpretar')?.addEventListener('click', async () => {
      if (!state._fotoBase64) return;
      const overlay = ge('cv2-foto-overlay');
      if (overlay) overlay.style.display = 'flex';
      try {
        const resultado = USE_MOCK_OCR
          ? await mockInterpretarFactura()
          : await interpretarFacturaReal(state._fotoBase64, state._fotoMediaType);
        aplicarResultadoOCR(resultado);
      } catch (err) {
        window.SGA_Utils.showNotification('Error al interpretar la factura: ' + err.message, 'error');
      } finally {
        if (overlay) overlay.style.display = 'none';
      }
    });

    // ── Cabecera: Continuar al carrito ──
    ge('cv2-btn-continuar')?.addEventListener('click', () => {
      if (!state.proveedorId) {
        ge('cv2-prov-search')?.focus();
        window.SGA_Utils.showNotification('Seleccioná un proveedor', 'warning');
        return;
      }
      if (!state.modoRemito && !state.condicionCompra) {
        ge('cv2-condicion-compra')?.focus();
        window.SGA_Utils.showNotification('Seleccioná la condición de compra', 'warning');
        return;
      }
      showCarrito();
    });

    // ── Cabecera: campos de importe fiscal ──
    function setupFiscalInp(id, stateKey) {
      const inp = ge(id);
      if (!inp) return;
      inp.addEventListener('focus', () => {
        if (state[stateKey] > 0) inp.value = String(state[stateKey]).replace('.', ',');
        else inp.value = '';
        inp.select();
      });
      inp.addEventListener('blur', () => {
        const raw = parseARS(inp.value);
        state[stateKey] = raw;
        inp.value = raw > 0 ? formatARS(raw) : '';
        if (isFacturaA()) updateTotalFactura();
        updateConfirmBtn();
      });
      inp.addEventListener('input', () => { inp.value = inp.value.replace(/[^\d,.]/g, ''); });
    }
    setupFiscalInp('cv2-subtotal-neto',   'subtotalNeto');
    setupFiscalInp('cv2-iva-105',         'iva105');
    setupFiscalInp('cv2-iva-21',          'iva21');
    setupFiscalInp('cv2-imp-interno',     'impInterno');
    setupFiscalInp('cv2-percepcion-iva',  'percepcionIva');
    setupFiscalInp('cv2-percepcion-iibb', 'percepcionIibb');

    // ── Factura / Fecha ──
    ge('cv2-factura-pv')        ?.addEventListener('input', e => { state.facturaPv = e.target.value; });
    ge('cv2-factura')           ?.addEventListener('input', e => { state.numeroFactura = e.target.value; });
    ge('cv2-fecha')             ?.addEventListener('input', e => { state.fecha = e.target.value; });
    ge('cv2-fecha-vencimiento') ?.addEventListener('input', e => { state.fechaVencimiento = e.target.value; });

    // Total factura (editable for non-Factura-A)
    const tfInp = ge('cv2-total-factura');
    if (tfInp) {
      tfInp.addEventListener('focus', () => {
        if (tfInp.readOnly) return; // Factura A: readonly, auto-calculated
        if (state.totalFactura > 0) tfInp.value = String(state.totalFactura).replace('.', ',');
        else tfInp.value = '';
        tfInp.select();
      });
      tfInp.addEventListener('blur', () => {
        if (tfInp.readOnly) return;
        const raw = parseARS(tfInp.value);
        state.totalFactura = raw;
        tfInp.value = raw > 0 ? formatARS(raw) : '';
        updateConfirmBtn();
      });
      tfInp.addEventListener('input', () => {
        if (!tfInp.readOnly) tfInp.value = tfInp.value.replace(/[^\d,.]/g, '');
      });
    }

    // ── Ajustes: envío / descuento (sin producto) ──
    ge('cv2-btn-add-envio')?.addEventListener('click', () => addAjusteToCart('envio'));
    ge('cv2-btn-add-descuento')?.addEventListener('click', () => addAjusteToCart('descuento'));

    // ── Muestra: el próximo producto buscado se agrega como línea aparte ──
    ge('cv2-btn-add-muestra')?.addEventListener('click', () => {
      state.modoMuestra = !state.modoMuestra;
      updateMuestraModeUI();
      if (state.modoMuestra) ge('cv2-search')?.focus();
    });

    // ── Product search ──
    const searchInp = ge('cv2-search');
    if (searchInp) {
      searchInp.addEventListener('input', e => {
        const q = e.target.value;
        state.searchQuerySaved  = q;           // track typed value for arrow-nav restore
        state.searchHighlight   = -1;          // reset highlight on new input
        if (!q.trim()) { state.searchResults = []; renderSearchDropdown(); return; }
        state.searchResults = searchProductos(q);
        renderSearchDropdown();
      });

      searchInp.addEventListener('keydown', e => {
        const results = state.searchResults;

        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!results.length) return;
          state.searchHighlight = Math.min(state.searchHighlight + 1, results.length - 1);
          scrollHighlight('cv2-dropdown', state.searchHighlight);
          searchInp.value = results[state.searchHighlight]?.nombre ?? state.searchQuerySaved;
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (!results.length) return;
          state.searchHighlight = Math.max(state.searchHighlight - 1, -1);
          scrollHighlight('cv2-dropdown', state.searchHighlight);
          searchInp.value = state.searchHighlight >= 0
            ? (results[state.searchHighlight]?.nombre ?? state.searchQuerySaved)
            : state.searchQuerySaved;
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (state.searchHighlight >= 0 && results[state.searchHighlight]) {
            selectSearchResult(state.searchHighlight);
          } else if (results.length === 1) {
            selectSearchResult(0);
          }
          // Sin resultados: NO saltar solo a "Crear producto nuevo". Un
          // lector de código de barras manda Enter automático apenas
          // termina de tipear, así que este Enter también dispara con el
          // código de un producto que ya existe pero no tiene ESE código
          // cargado todavía — antes eso mandaba derecho a duplicar el
          // producto en vez de dejar elegir "Vincular a producto
          // existente". El dropdown ya renderiza las dos opciones en cada
          // tecleo (renderSearchDropdown); acá alcanza con dejarlo abierto
          // para que se elija con un click, sea que el código haya llegado
          // tipeado o escaneado.
        } else if (e.key === 'Escape') {
          clearSearch();
        }
      });
    }

    ge('cv2-dropdown')?.addEventListener('click', e => {
      // Check if click was on a specific action span first
      const accion = e.target.closest('[data-action]');
      if (accion) {
        const barcode = ge('cv2-search')?.value.trim() || '';
        if (accion.dataset.action === 'nuevo') {
          showNewProductForm(barcode);
          clearSearch();
        } else if (accion.dataset.action === 'vincular') {
          showLinkProductForm(barcode);
          clearSearch();
        }
        return;
      }
      const item = e.target.closest('.cv2-dd-item');
      if (!item) return;
      const idx = parseInt(item.dataset.i);
      if (!isNaN(idx)) selectSearchResult(idx);
    });

    // ── Cart events (delegated) ──
    const cartBody = ge('cv2-cart-body');
    if (cartBody) {
      cartBody.addEventListener('change', e => {
        const inp = e.target.closest('input.cv2-num-input');
        if (inp) {
          const idx   = parseInt(inp.dataset.idx);
          const field = inp.dataset.field;
          if (!isNaN(idx) && field) updateItem(idx, field, inp.value);
          return;
        }
        const sel = e.target.closest('select[data-field="iva"]');
        if (sel) {
          const idx = parseInt(sel.dataset.idx);
          if (!isNaN(idx) && state.items[idx]) {
            state.items[idx].iva = sel.value;
            renderTotals();
          }
        }
      });

      cartBody.addEventListener('keydown', e => {
        const inp = e.target.closest('input.cv2-num-input');
        if (!inp) return;

        const field = inp.dataset.field;
        const idx   = parseInt(inp.dataset.idx);

        // Numeric-only filter for cantidad, costoNuevo, descuento, descuentoMonto
        if (['cantidad','costoNuevo','descuento','descuentoMonto','monto'].includes(field)) {
          const allow = ['Backspace','Delete','Tab','Enter','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','.'];
          if (!allow.includes(e.key) && !/^\d$/.test(e.key) && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
          }
        }

        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();          // prevent _docKeydown from also firing
          updateItem(idx, field, inp.value);

          if (field === 'cantidad' && state.items[idx]) {
            // Jump to costoNuevo of the same row
            const costoInp = document.querySelector(
              `.cv2-cart-row[data-idx="${idx}"] input[data-field="costoNuevo"]`
            );
            // En modo remito esa columna está oculta (display:none): el input
            // existe en el DOM pero .focus() sobre algo oculto no hace nada.
            // Por eso se comprueba que el foco REALMENTE llegó; si no, cae al
            // buscador como en cualquier otro caso.
            if (costoInp) {
              costoInp.select();
              costoInp.focus();
              if (document.activeElement === costoInp) return;
            }
          }
          // costoNuevo, udsPaquete, or item removed → back to search
          ge('cv2-search')?.focus();
        }
      });

      cartBody.addEventListener('click', e => {
        const btn = e.target.closest('.cv2-remove-btn');
        if (btn) { const idx = parseInt(btn.dataset.idx); if (!isNaN(idx)) removeItem(idx); }
      });

      // Confirmación por escaneo (carga por foto) — filas pendientes
      cartBody.addEventListener('keydown', e => {
        const scanInp = e.target.closest('input.cv2-codigo-scan');
        if (!scanInp || e.key !== 'Enter') return;
        e.preventDefault();
        e.stopPropagation();
        const idx = parseInt(scanInp.dataset.idx);
        const codigo = scanInp.value.trim();
        if (isNaN(idx) || !codigo) return;
        procesarEscaneoConfirmacion(idx, codigo);
      });
    }

    // ── Proveedor search ──
    const provInp = ge('cv2-prov-search');
    if (provInp) {
      provInp.addEventListener('input', e => {
        const q = e.target.value;
        if (!q.trim()) { state.provResults = []; renderProvDropdown(); return; }
        state.provResults   = searchProveedores(q);
        state.provHighlight = state.provResults.length > 0 ? 0 : -1;
        renderProvDropdown();
      });

      provInp.addEventListener('keydown', e => {
        const results = state.provResults;
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          if (!results.length) return;
          state.provHighlight = Math.min(state.provHighlight + 1, results.length - 1);
          scrollHighlight('cv2-prov-dropdown', state.provHighlight);
        } else if (e.key === 'ArrowUp') {
          e.preventDefault();
          if (!results.length) return;
          state.provHighlight = Math.max(state.provHighlight - 1, -1);
          scrollHighlight('cv2-prov-dropdown', state.provHighlight);
        } else if (e.key === 'Enter') {
          e.preventDefault();
          if (state.provHighlight >= 0 && results[state.provHighlight]) {
            selectProveedor(results[state.provHighlight]);
          } else if (results.length === 1) {
            selectProveedor(results[0]);
          }
        } else if (e.key === 'Escape') {
          state.provResults = []; renderProvDropdown();
        }
      });
    }

    ge('cv2-prov-dropdown')?.addEventListener('click', e => {
      const item = e.target.closest('.cv2-dd-item');
      if (!item) return;
      const idx = parseInt(item.dataset.i);
      if (!isNaN(idx) && state.provResults[idx]) selectProveedor(state.provResults[idx]);
    });

    ge('cv2-prov-clear')?.addEventListener('click', clearProveedor);

    // ── Action buttons ──
    ge('cv2-btn-volver')?.addEventListener('click', () => {
      // From cabecera with no items: go back directly
      const cab = ge('cv2-cabecera');
      if (cab && cab.style.display !== 'none' && !state.items.length) {
        window.location.hash = '#pos';
        return;
      }
      showVolverModal();
    });
    if (!window.ADMIN_MODE && ge('cv2-btn-pausar')) {
      ge('cv2-btn-pausar').textContent = textoPausar();
      const volver = ge('cv2-volver-pausar');
      volver.querySelector('strong').textContent = 'Pausar + nueva venta';
      volver.querySelector('.cv2-volver-option-text span').textContent = 'Guarda la compra en Pausadas y abre una venta';
    }
    ge('cv2-btn-pausar')          ?.addEventListener('click', () => {
      if (pausar() && !window.ADMIN_MODE) irAVentaNueva();
    });
    ge('cv2-btn-confirmar')       ?.addEventListener('click', siguiente);
    ge('cv2-rev-btn-volver')      ?.addEventListener('click', hideReviewOverlay);
    ge('cv2-rev-btn-volver-footer')?.addEventListener('click', hideReviewOverlay);
    ge('cv2-rev-btn-confirmar')   ?.addEventListener('click', commitCompra);
    ge('cv2-btn-pausadas')        ?.addEventListener('click', showPausadasOverlay);
    ge('cv2-btn-nuevo-proveedor') ?.addEventListener('click', showNuevoProveedorModal);

    // ── Volver modal options ──
    ge('cv2-volver-pausar')?.addEventListener('click', () => {
      hideVolverModal();
      if (pausar()) irAVentaNueva();
    });
    ge('cv2-volver-descartar')?.addEventListener('click', () => {
      salirCompras();
    });
    ge('cv2-volver-seguir')?.addEventListener('click', hideVolverModal);
    ge('cv2-volver-overlay')?.addEventListener('click', e => {
      if (e.target === ge('cv2-volver-overlay')) hideVolverModal();
    });

    ge('cv2-pausadas-close')?.addEventListener('click', () => {
      ge('cv2-pausadas-overlay').style.display = 'none';
    });

    // ── Acciones rápidas por fila (Revisión) ──
    ge('cv2-rev-tbody')?.addEventListener('click', e => {
      const chip = e.target.closest('[data-rev-badge-idx]');
      if (chip) {
        clickBadgeAjuste(parseInt(chip.dataset.revBadgeIdx, 10));
        return;
      }
      const btnMenu = e.target.closest('[data-rev-menu]');
      if (!btnMenu) return;
      e.stopPropagation();
      const idx = parseInt(btnMenu.dataset.revIdx, 10);
      abrirPanelRevAcciones(idx, btnMenu.dataset.revMenu, btnMenu);
    });
    _docClickRevPanel = e => {
      if (e.target.closest('.cv2-rev-panel') || e.target.closest('[data-rev-menu]')) return;
      cerrarPanelRevAcciones();
    };
    document.addEventListener('click', _docClickRevPanel);

    ge('cv2-sust-close')?.addEventListener('click', () => { ge('cv2-sust-overlay').style.display = 'none'; });
    ge('cv2-sust-overlay')?.addEventListener('click', e => {
      if (e.target === ge('cv2-sust-overlay')) ge('cv2-sust-overlay').style.display = 'none';
    });
    ge('cv2-sust-search')?.addEventListener('input', e => {
      const overlay = ge('cv2-sust-overlay');
      buscarSustQuick(e.target.value, overlay.dataset.prodId, overlay.dataset.prodNombre);
    });
    sustKbNav = Buscador.attachDropdownKeyboard(ge('cv2-sust-search'), {
      getItems: () => ge('cv2-sust-results')?.querySelectorAll('[data-sust-elegir]'),
      onSpace: (el) => toggleMarcadoSust(el.dataset.sustElegir, el.dataset.sustNombre),
    });
    ge('cv2-sust-batch-btn')?.addEventListener('click', () => {
      const overlay = ge('cv2-sust-overlay');
      avanzarAConfirmSust(overlay.dataset.prodId, overlay.dataset.prodNombre);
    });

    ge('cv2-madre-close')?.addEventListener('click', () => { ge('cv2-madre-overlay').style.display = 'none'; });
    ge('cv2-madre-overlay')?.addEventListener('click', e => {
      if (e.target === ge('cv2-madre-overlay')) ge('cv2-madre-overlay').style.display = 'none';
    });
    ge('cv2-madre-search')?.addEventListener('input', e => {
      const overlay = ge('cv2-madre-overlay');
      buscarMadreQuick(e.target.value, overlay.dataset.prodId, overlay.dataset.prodNombre);
    });
    madreKbNav = Buscador.attachDropdownKeyboard(ge('cv2-madre-search'), {
      getItems: () => ge('cv2-madre-results')?.querySelectorAll('[data-madre-elegir]'),
      onSpace: (el) => toggleMarcadoMadre(el.dataset.madreElegir, el.dataset.madreNombre),
    });

    ge('cv2-ajuste-close')?.addEventListener('click', () => { ge('cv2-ajuste-overlay').style.display = 'none'; });
    ge('cv2-ajuste-btn-cancel')?.addEventListener('click', () => { ge('cv2-ajuste-overlay').style.display = 'none'; });
    ge('cv2-ajuste-overlay')?.addEventListener('click', e => {
      if (e.target === ge('cv2-ajuste-overlay')) ge('cv2-ajuste-overlay').style.display = 'none';
    });
    ge('cv2-ajuste-btn-confirm')?.addEventListener('click', confirmarAjusteQuick);

    ge('cv2-pausadas-overlay')?.addEventListener('click', e => {
      if (e.target === ge('cv2-pausadas-overlay')) {
        ge('cv2-pausadas-overlay').style.display = 'none';
        return;
      }
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      if (btn.dataset.action === 'resume') resumir(btn.dataset.id);
      else if (btn.dataset.action === 'delete') deletePausada(btn.dataset.id);
    });

    // ── Initial render ──
    setupKeyboard();
    renderCabeceraFields();
    renderCart();
    updateConfirmBtn();
    updatePausadasBtn();

    // Vincular factura a un remito (viene desde CxC proveedores)
    // Se detecta AQUÍ para que todos los event listeners estén registrados primero
    const vincularRemitoId = sessionStorage.getItem('compras_v2_vincular_remito');
    // Editar una compra ya confirmada (viene de Operaciones de Stock) — mismo
    // motivo: tiene que ir después de que se registren todos los listeners.
    const editarCompraId = sessionStorage.getItem('compras_v2_editar_id');
    if (vincularRemitoId) {
      sessionStorage.removeItem('compras_v2_vincular_remito');
      vincularFacturaDesdeRemito(vincularRemitoId);
    } else if (editarCompraId) {
      sessionStorage.removeItem('compras_v2_editar_id');
      cargarCompraParaEditar(editarCompraId);
    } else {
      showMetodoCarga();
    }
  }

  // teardownKeyboard ya existia pero no se exportaba, asi que el router nunca
  // podia llamarla y el listener de teclado de cada instancia quedaba vivo.
  return { init, destroy: teardownKeyboard };
})();

export default ComprasV2;
