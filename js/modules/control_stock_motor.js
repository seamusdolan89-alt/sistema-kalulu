/**
 * control_stock_motor.js — reglas del control de stock por tandas (window.SGA_ControlStock).
 *
 * Toda lectura y escritura de ubicaciones_stock / control_stock_tandas / control_stock_items pasa
 * por acá; las pantallas no escriben SQL propio sobre esas tablas.
 *
 * Reglas:
 *  - Se guarda lo contado y la DIFERENCIA contra el stock del momento del conteo. Aprobar mueve
 *    esa diferencia (nunca "poner el stock en N"), así las ventas posteriores se conservan.
 *  - Un solo conteo pendiente por producto: contar de nuevo lo reemplaza.
 *  - El movimiento de stock lleva id fijo 'control:<línea>': si las dos compus aprueban la misma
 *    línea antes de sincronizar, se suma una sola vez.
 *  - Si después del conteo hubo otro ajuste del producto (rotura, ajuste, otro conteo), hay que
 *    contar de nuevo. Ventas y compras no afectan.
 *  - Ninguna fila se borra.
 *  - El stock va siempre en unidades de venta. Si se contó en packs, o por ubicación, el detalle
 *    queda en `desglose`: [{ubicacion_id (null = sin ubicación), nombre, cantidad, packs, sueltas,
 *    por_pack, unidad}].
 */
const SGA_ControlStock = (() => {
  const db = () => window.SGA_DB;
  const ahora = () => new Date().toISOString();
  const uuid = () => window.SGA_Utils.generateUUID();

  // Movimientos que corrigen el stock por su cuenta: aplicar encima la diferencia corregiría dos veces.
  const AJUSTES_QUE_OBLIGAN_A_RECONTAR = [
    'ajuste_conteo', 'ajuste_positivo', 'ajuste_negativo', 'ajuste_aprobado', 'ajuste_correccion',
    'rotura', 'vencimiento', 'consumo_interno',
  ];

  // db().run() no tira ante un error de SQL: sin esto una escritura fallida pasaría inadvertida.
  function escribir(sql, params) {
    db().run(sql, params);
    const err = db().getLastError();
    if (err) throw new Error('Control de stock: ' + err.message);
  }

  function enLote(fn) {
    db().beginBatch();
    try {
      const r = fn();
      db().commitBatch();
      return r;
    } catch (e) {
      db().rollbackBatch();
      throw e;
    }
  }

  const numero = (v, nombre) => {
    const n = typeof v === 'string' ? Number(v.trim().replace(',', '.')) : Number(v);
    if (v === '' || v === null || v === undefined || !Number.isFinite(n) || n < 0) {
      throw new Error(`${nombre}: cantidad inválida`);
    }
    return n;
  };
  const redondear = n => Math.round(n * 1000) / 1000;   // kilos con 3 decimales

  // ── Presentación de compra ───────────────────────────────────────────────
  // El editor de productos no pide "unidades por paquete" en estas: un valor cargado ahí es viejo.
  const SIN_CONVERSION = ['Unidad', 'Kg', 'Lt'];
  function presentacion(producto) {
    const porPack = Number(producto?.unidades_por_paquete_compra) || 0;
    const unidad = producto?.unidad_compra || 'Unidad';
    return porPack > 1 && !SIN_CONVERSION.includes(unidad) ? { unidad, porPack } : null;
  }

  // Lo contado en un lugar: una cantidad suelta, o packs cerrados + unidades sueltas.
  function parte(d, pres, nombre) {
    if (!d || (d.packs === undefined && d.sueltas === undefined)) return { cantidad: numero(d?.cantidad, nombre) };
    if (!pres) throw new Error(`${nombre}: el producto no tiene cargadas las unidades por pack`);
    const vacio = v => v === '' || v === null || v === undefined;
    if (vacio(d.packs) && vacio(d.sueltas)) throw new Error(`${nombre}: cantidad inválida`);
    const packs = numero(vacio(d.packs) ? 0 : d.packs, nombre);
    const sueltas = numero(vacio(d.sueltas) ? 0 : d.sueltas, nombre);
    return { cantidad: redondear(packs * pres.porPack + sueltas), packs, sueltas, por_pack: pres.porPack, unidad: pres.unidad };
  }

  // ── Ubicaciones (dónde puede haber stock) ────────────────────────────────
  function ubicaciones(sucursalId, { incluirInactivas = false } = {}) {
    return db().query(
      `SELECT * FROM ubicaciones_stock WHERE sucursal_id = ? ${incluirInactivas ? '' : 'AND activo = 1'}
       ORDER BY orden, nombre`, [sucursalId]);
  }

  function guardarUbicacion({ id, sucursalId, nombre, orden = 0, activo = 1 }) {
    const limpio = String(nombre || '').trim();
    if (!limpio) throw new Error('La ubicación necesita un nombre');
    const nuevoId = id || uuid();
    escribir(
      `INSERT OR REPLACE INTO ubicaciones_stock (id, sucursal_id, nombre, orden, activo, sync_status, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
      [nuevoId, sucursalId, limpio, orden, activo ? 1 : 0, ahora()]);
    return nuevoId;
  }

  // ── Tandas ───────────────────────────────────────────────────────────────
  const tanda = id => db().query('SELECT * FROM control_stock_tandas WHERE id = ?', [id])[0] || null;
  const item = id => db().query('SELECT * FROM control_stock_items WHERE id = ?', [id])[0] || null;

  function tandaAbierta(sucursalId) {
    return db().query(
      `SELECT * FROM control_stock_tandas WHERE sucursal_id = ? AND estado = 'abierta'
       ORDER BY fecha_inicio DESC LIMIT 1`, [sucursalId])[0] || null;
  }

  function abrirTanda({ sucursalId, usuarioId }) {
    if (!sucursalId) throw new Error('Falta la sucursal');
    const abierta = tandaAbierta(sucursalId);
    if (abierta) return abierta;
    const id = uuid(), ts = ahora();
    escribir(
      `INSERT INTO control_stock_tandas (id, sucursal_id, usuario_id, fecha_inicio, estado, sync_status, updated_at)
       VALUES (?, ?, ?, ?, 'abierta', 'pending', ?)`,
      [id, sucursalId, usuarioId || null, ts, ts]);
    return tanda(id);
  }

  function itemsDeTanda(tandaId) {
    return db().query(
      `SELECT * FROM control_stock_items WHERE tanda_id = ? AND estado != 'descartado' ORDER BY fecha_conteo`,
      [tandaId]);
  }

  // Una tanda terminada se cierra sola cuando no le queda nada por resolver.
  function cerrarSiCorresponde(tandaId) {
    const t = tanda(tandaId);
    if (!t || t.estado !== 'terminada') return;
    const pend = db().query(
      `SELECT COUNT(*) AS n FROM control_stock_items WHERE tanda_id = ? AND estado = 'pendiente'`, [tandaId])[0].n;
    if (pend) return;
    const ts = ahora();
    escribir(
      `UPDATE control_stock_tandas SET estado = 'cerrada', fecha_cierre = ?, sync_status = 'pending', updated_at = ?
       WHERE id = ?`, [ts, ts, tandaId]);
  }

  /** Deja de contar: la tanda pasa a revisión. */
  function terminarTanda(tandaId) {
    enLote(() => {
      escribir(
        `UPDATE control_stock_tandas SET estado = 'terminada', sync_status = 'pending', updated_at = ?
         WHERE id = ? AND estado = 'abierta'`, [ahora(), tandaId]);
      cerrarSiCorresponde(tandaId);
    });
    return tanda(tandaId);
  }

  // ── Conteo ───────────────────────────────────────────────────────────────
  function stockActual(productoId, sucursalId) {
    const f = db().query('SELECT cantidad FROM stock WHERE producto_id = ? AND sucursal_id = ?',
      [productoId, sucursalId])[0];
    return f ? Number(f.cantidad) || 0 : 0;
  }

  /** Unidades vendidas en los últimos minutos (para preguntar si fue antes o después de contar). */
  function ventasRecientes(productoId, sucursalId, minutos = 15) {
    const desde = new Date(Date.now() - minutos * 60000).toISOString();
    const r = db().query(
      `SELECT -SUM(delta) AS unidades, MAX(fecha) AS ultima FROM stock_movimientos
       WHERE producto_id = ? AND sucursal_id = ? AND tipo = 'venta' AND fecha >= ?`,
      [productoId, sucursalId, desde])[0];
    return { unidades: r && r.unidades ? Number(r.unidades) : 0, ultima: r ? r.ultima : null };
  }

  function conteoPendiente(productoId, sucursalId) {
    return db().query(
      `SELECT * FROM control_stock_items WHERE producto_id = ? AND sucursal_id = ? AND estado = 'pendiente'
       ORDER BY fecha_conteo DESC LIMIT 1`, [productoId, sucursalId])[0] || null;
  }

  function marcarDescartado(itemId, usuarioId) {
    const ts = ahora();
    escribir(
      `UPDATE control_stock_items SET estado = 'descartado', resuelto_por = ?, fecha_resolucion = ?,
         sync_status = 'pending', updated_at = ? WHERE id = ? AND estado = 'pendiente'`,
      [usuarioId || null, ts, ts, itemId]);
  }

  // Con desglose hay que completar TODAS las ubicaciones activas (0 vale); lo contado es la suma.
  function validarDesglose(desglose, sucursalId, pres) {
    const porId = new Map((desglose || []).map(d => [d.ubicacionId, d]));
    return ubicaciones(sucursalId).map(u => ({ ubicacion_id: u.id, nombre: u.nombre, ...parte(porId.get(u.id), pres, u.nombre) }));
  }

  /**
   * Registra lo contado de un producto en la tanda.
   * @param {number=} o.contado        no hace falta si viene `desglose`
   * @param {Array=}  o.desglose       [{ubicacionId, cantidad | packs+sueltas}] — todas las ubicaciones activas
   * @param {object=} o.bultos         {packs, sueltas} cuando se cuenta por pack sin desglosar
   * @param {number=} o.vendidoDespues unidades vendidas DESPUÉS de contar y antes de cargar
   */
  function registrarConteo({ tandaId, productoId, sucursalId, usuarioId, contado, desglose, bultos, vendidoDespues = 0 }) {
    const t = tanda(tandaId);
    if (!t || t.estado !== 'abierta') throw new Error('La tanda ya no está abierta');
    if (!productoId) throw new Error('Falta el producto');

    const prod = db().query(
      'SELECT costo, precio_venta, unidad_compra, unidades_por_paquete_compra FROM productos WHERE id = ?', [productoId])[0] || {};
    let detalle = null;
    if (desglose) {
      detalle = validarDesglose(desglose, sucursalId, presentacion(prod));
      if (!detalle.length) throw new Error('No hay ubicaciones configuradas');
    } else if (bultos) {
      detalle = [{ ubicacion_id: null, ...parte(bultos, presentacion(prod), 'Stock contado') }];
    }
    if (detalle) contado = detalle.reduce((s, d) => s + d.cantidad, 0);
    const cant = redondear(numero(contado, 'Stock contado'));
    const sistema = redondear(stockActual(productoId, sucursalId) + numero(vendidoDespues, 'Vendido después'));
    const ts = ahora();

    return enLote(() => {
      const previo = conteoPendiente(productoId, sucursalId);
      let id;
      if (previo && previo.tanda_id === tandaId) {
        id = previo.id;
      } else {
        if (previo) { marcarDescartado(previo.id, usuarioId); cerrarSiCorresponde(previo.tanda_id); }
        id = uuid();
      }
      escribir(
        `INSERT OR REPLACE INTO control_stock_items
           (id, tanda_id, producto_id, sucursal_id, stock_sistema, stock_contado, delta, contado_original,
            desglose, costo_unitario, precio_venta, usuario_id, fecha_conteo, estado, sync_status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'pendiente', 'pending', ?)`,
        [id, tandaId, productoId, sucursalId, sistema, cant, redondear(cant - sistema),
         detalle ? JSON.stringify(detalle) : null,
         Number(prod.costo) > 0 ? Number(prod.costo) : null,   // sin costo = sin valorizar, no $0
         Number(prod.precio_venta) || 0, usuarioId || null, ts, ts]);
      return item(id);
    });
  }

  // ── Revisión ─────────────────────────────────────────────────────────────
  /** El administrador corrige lo contado; se conserva el valor original. */
  function corregirConteo({ itemId, contado }) {
    const it = item(itemId);
    if (!it || it.estado !== 'pendiente') throw new Error('Esa línea ya no está pendiente');
    const cant = redondear(numero(contado, 'Stock contado'));
    escribir(
      `UPDATE control_stock_items SET stock_contado = ?, delta = ?, contado_original = ?,
         sync_status = 'pending', updated_at = ? WHERE id = ?`,
      [cant, redondear(cant - it.stock_sistema), it.contado_original ?? it.stock_contado, ahora(), itemId]);
    return item(itemId);
  }

  function descartar(itemId, usuarioId) {
    const it = item(itemId);
    if (!it) return;
    enLote(() => { marcarDescartado(itemId, usuarioId); cerrarSiCorresponde(it.tanda_id); });
  }

  function necesitaReconteo(it) {
    if (!it) return false;
    const marcas = AJUSTES_QUE_OBLIGAN_A_RECONTAR.map(() => '?').join(',');
    return db().query(
      `SELECT 1 FROM stock_movimientos WHERE producto_id = ? AND sucursal_id = ? AND fecha > ?
         AND tipo IN (${marcas}) AND id != ? LIMIT 1`,
      [it.producto_id, it.sucursal_id, it.fecha_conteo, ...AJUSTES_QUE_OBLIGAN_A_RECONTAR, 'control:' + it.id]
    ).length > 0;
  }

  const ETIQUETA_AJUSTE = {
    ajuste_conteo: 'Control de stock', ajuste_positivo: 'Ajuste (entrada)', ajuste_negativo: 'Ajuste (salida)',
    ajuste_aprobado: 'Ajuste aprobado', ajuste_correccion: 'Corrección', rotura: 'Rotura',
    vencimiento: 'Vencimiento', consumo_interno: 'Consumo interno',
  };

  /** Los ajustes posteriores al conteo que obligan a recontar (los mismos que mira necesitaReconteo). */
  function ajustesPosteriores(it) {
    if (!it) return [];
    const marcas = AJUSTES_QUE_OBLIGAN_A_RECONTAR.map(() => '?').join(',');
    return db().query(
      `SELECT m.id, m.fecha, m.tipo, m.delta, m.motivo, COALESCE(u.nombre, '') AS usuario
       FROM stock_movimientos m LEFT JOIN usuarios u ON u.id = m.usuario_id
       WHERE m.producto_id = ? AND m.sucursal_id = ? AND m.fecha > ? AND m.tipo IN (${marcas}) AND m.id != ?
       ORDER BY m.fecha`,
      [it.producto_id, it.sucursal_id, it.fecha_conteo, ...AJUSTES_QUE_OBLIGAN_A_RECONTAR, 'control:' + it.id]
    ).map(m => ({ ...m, etiqueta: ETIQUETA_AJUSTE[m.tipo] || m.tipo }));
  }

  /** Ids de los productos con un conteo pendiente que hay que repetir (hubo otro ajuste después). */
  function paraRecontar(sucursalId) {
    return new Set(pendientes(sucursalId)
      .filter(i => i.delta !== 0 && necesitaReconteo(i))
      .map(i => i.producto_id));
  }

  /**
   * Repite el conteo de una línea pendiente ahí mismo, contra el stock de ahora. Reemplaza la línea
   * (mismo id, misma tanda): lo viejo no se aprueba nunca.
   */
  function recontarAhora({ itemId, contado, usuarioId }) {
    const it = item(itemId);
    if (!it || it.estado !== 'pendiente') throw new Error('Esa línea ya no está pendiente');
    return registrarConteo({
      tandaId: it.tanda_id, productoId: it.producto_id, sucursalId: it.sucursal_id, usuarioId, contado,
    });
  }

  /**
   * Aprueba líneas pendientes (una o muchas). Las que no se pueden aprobar quedan como están y se
   * devuelven en `omitidos` con el motivo: 'no_pendiente' | 'recontar'.
   */
  function aprobar(itemIds, usuarioId) {
    const aprobados = [], omitidos = [];
    for (const itemId of itemIds) {
      const it = item(itemId);
      if (!it || it.estado !== 'pendiente') { omitidos.push({ id: itemId, motivo: 'no_pendiente' }); continue; }
      // Con diferencia 0 no se mueve nada: la línea solo deja constancia de que se verificó.
      if (it.delta !== 0 && necesitaReconteo(it)) { omitidos.push({ id: itemId, motivo: 'recontar' }); continue; }
      enLote(() => {
        const ts = ahora(), movId = 'control:' + itemId;
        if (!db().query('SELECT 1 FROM stock_movimientos WHERE id = ?', [movId]).length) {
          db().moverStock({
            id: movId, productoId: it.producto_id, sucursalId: it.sucursal_id, delta: it.delta,
            tipo: 'ajuste_conteo', refTipo: 'control_stock_items', refId: itemId,
            motivo: 'Control de stock', usuarioId, fecha: ts,
          });
        }
        escribir(
          `UPDATE control_stock_items SET estado = 'aprobado', resuelto_por = ?, fecha_resolucion = ?,
             sync_status = 'pending', updated_at = ? WHERE id = ?`, [usuarioId || null, ts, ts, itemId]);
        cerrarSiCorresponde(it.tanda_id);
      });
      aprobados.push(itemId);
    }
    return { aprobados, omitidos };
  }

  /** Map producto_id -> fecha del último conteo aprobado (para el filtro "último control"). */
  function ultimoControl(sucursalId) {
    return new Map(db().query(
      `SELECT producto_id, MAX(fecha_conteo) AS fecha FROM control_stock_items
       WHERE sucursal_id = ? AND estado = 'aprobado' GROUP BY producto_id`, [sucursalId]
    ).map(r => [r.producto_id, r.fecha]));
  }

  /** Todas las líneas sin resolver de la sucursal, de cualquier tanda. */
  function pendientes(sucursalId) {
    return db().query(
      `SELECT * FROM control_stock_items WHERE sucursal_id = ? AND estado = 'pendiente' ORDER BY fecha_conteo`,
      [sucursalId]);
  }

  /** Ids de productos que están en alguna compra pausada (mercadería quizá en góndola sin cargar). */
  function enComprasPausadas(sucursalId) {
    const ids = new Set();
    db().query('SELECT snapshot FROM compras_pausadas WHERE sucursal_id = ?', [sucursalId]).forEach(f => {
      try {
        (JSON.parse(f.snapshot).items || []).forEach(i => { if (i.productoId) ids.add(i.productoId); });
      } catch (e) { console.warn('compra pausada ilegible:', e.message); }
    });
    return ids;
  }

  /**
   * Qué conviene contar primero. Map producto -> { nivel (menor = antes), motivo, vendidos, ultimo }.
   *   0 conteo pendiente que hay que repetir (hubo otro ajuste) · 1 stock negativo · 2 queda poco y se vende (faltante probable) · 3 ya dio diferencia antes
   *   4 el resto · 5 contado en los últimos 7 días (al fondo)
   * Dentro de un mismo nivel manda lo que hace más que no se cuenta (nunca = primero).
   */
  function prioridades(sucursalId) {
    const hace = dias => new Date(Date.now() - dias * 86400000).toISOString();
    const vendidos = new Map(db().query(
      `SELECT producto_id, -SUM(delta) AS n FROM stock_movimientos
       WHERE sucursal_id = ? AND tipo = 'venta' AND fecha >= ? GROUP BY producto_id`, [sucursalId, hace(30)]
    ).map(r => [r.producto_id, Number(r.n) || 0]));
    const conDiferencia = new Set(db().query(
      `SELECT DISTINCT producto_id FROM control_stock_items
       WHERE sucursal_id = ? AND estado = 'aprobado' AND delta != 0`, [sucursalId]).map(r => r.producto_id));
    const ultimo = ultimoControl(sucursalId);
    const reciente = hace(7);
    const recontar = paraRecontar(sucursalId);

    return new Map(db().query(
      `SELECT p.id, p.stock_minimo, COALESCE(s.cantidad, 0) AS stock FROM productos p
       LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?`, [sucursalId]
    ).map(p => {
      const v = vendidos.get(p.id) || 0, u = ultimo.get(p.id) || '';
      let nivel = 4, motivo = '';
      if (recontar.has(p.id)) { nivel = 0; motivo = 'recontar: hubo otro ajuste'; }
      else if (u >= reciente) nivel = 5;
      else if (p.stock < 0) { nivel = 1; motivo = 'stock negativo'; }
      else if (v > 0 && p.stock <= Math.max(Number(p.stock_minimo) || 0, 2)) { nivel = 2; motivo = 'queda poco y se vende'; }
      else if (conDiferencia.has(p.id)) { nivel = 3; motivo = 'ya dio diferencia'; }
      return [p.id, { nivel, motivo, vendidos: v, ultimo: u }];
    }));
  }

  /** Tandas que ya tienen algo aprobado (o sea, con informe), la más nueva primero. */
  function tandasConInforme(sucursalId, limite = 15) {
    return db().query(
      `SELECT t.id, t.fecha_inicio, t.estado, COUNT(*) AS lineas,
              SUM(CASE WHEN i.delta != 0 THEN 1 ELSE 0 END) AS con_dif
       FROM control_stock_items i JOIN control_stock_tandas t ON t.id = i.tanda_id
       WHERE i.sucursal_id = ? AND i.estado = 'aprobado'
       GROUP BY t.id ORDER BY t.fecha_inicio DESC LIMIT ${Number(limite) || 15}`, [sucursalId]);
  }

  return {
    tandasConInforme, prioridades, pendientes, enComprasPausadas,
    ubicaciones, guardarUbicacion, presentacion,
    abrirTanda, tandaAbierta, tanda, terminarTanda, itemsDeTanda, item,
    stockActual, ventasRecientes, conteoPendiente, registrarConteo,
    corregirConteo, descartar, necesitaReconteo, aprobar, ultimoControl,
    ajustesPosteriores, paraRecontar, recontarAhora,
  };
})();

window.SGA_ControlStock = SGA_ControlStock;
export default SGA_ControlStock;
