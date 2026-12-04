/**
 * ordenes.js — Módulo de Órdenes de Compra
 *
 * Flujo: borrador → revisada → confirmada → enviada → recibiendo → recibida_parcial → cerrada
 */

import Buscador from './buscador_productos.js?v=4';
import GruposSustitutos from './grupos_sustitutos.js';
import CodigosProveedor from './codigos_proveedor.js';
import { crearCalculadorSinStock, inicioUltimosDias } from './quiebres.js';
// REGLA: los grupos de sustitutos (tabla producto_sustitutos) se leen y se escriben SOLO por el
// motor (grupos_sustitutos.js): stockDelGrupo, miembrosDe, referenciaRealDe, agruparConReferencia,
// aplicarCambioReferencia, moverMiembro, quitarDelGrupo... Nunca con SQL propio en esta pantalla:
// cada camino que lo hizo termino dejando filas duplicadas, cadenas o referencias sin fila propia.
// tests/e2e/test_sustitutos_solo_por_motor.py falla si se escribe la tabla desde otro archivo.

const Ordenes = (() => {
  'use strict';

  // ── Helpers ──────────────────────────────────────────────────────────────────
  const db   = () => window.SGA_DB;
  const uuid = () => window.SGA_Utils.generateUUID();
  const now  = () => window.SGA_Utils.formatISODate(new Date());

  // ── DATA LAYER ───────────────────────────────────────────────────────────────

  /**
   * Devuelve el stock efectivo de un producto en una sucursal.
   * Si el producto pertenece a un grupo de sustitutos, suma el stock de todos los miembros.
   */
  function stockEfectivo(productoId, sucursalId) {
    return GruposSustitutos.stockDelGrupo(productoId, sucursalId);
  }

  /**
   * Unidades vendidas en los últimos N días para un producto.
   * Excluye ventas anuladas.
   */
  function ventasUltimos(productoId, dias) {
    const r = db().query(`
      SELECT COALESCE(SUM(vi.cantidad), 0) AS total
      FROM venta_items vi
      JOIN ventas v ON v.id = vi.venta_id
      WHERE vi.producto_id = ?
        AND v.estado != 'anulada'
        AND v.fecha >= datetime('now', ? || ' days')
    `, [productoId, String(-dias)]);
    return r[0]?.total || 0;
  }

  /**
   * Unidades vendidas en los últimos N días de un producto Y, si pertenece a un
   * grupo de sustitutos, de TODOS sus miembros — misma idea que stockEfectivo:
   * la demanda es del grupo entero, no de un sustituto en particular. Antes esto
   * se calculaba solo sobre la referencia (ventasUltimos(refId)), así que un
   * grupo donde la venta real pasaba por un miembro no-referencia mostraba 0 en
   * la fila de la orden aunque el popup de detalle (que sí suma por miembro)
   * mostrara el total real — bug real reportado por el usuario 21/10/2026.
   */
  function ventasGrupoUltimos(productoId, dias) {
    const miembros = GruposSustitutos.miembrosDe(productoId);
    const ids = miembros.length ? miembros.map(m => m.id) : [productoId];
    return ids.reduce((total, id) => total + ventasUltimos(id, dias), 0);
  }

  /** El producto, o todos los de su grupo de sustitutos. */
  function idsDelGrupo(productoId) {
    const miembros = GruposSustitutos.miembrosDe(productoId);
    return miembros.length > 1 ? miembros.map(m => m.id) : [productoId];
  }

  /**
   * Unidades dadas de baja por vencimiento en los últimos N días (hoy incluido), de los productos
   * indicados. Son dos caminos: la pantalla Vencimientos y la devolución de un cliente por producto
   * vencido ya aprobada (mientras está pendiente no se descontó nada). Se lee consumo_interno, que
   * es donde quedan las dos.
   */
  function vencidosUltimos(ids, sucursalId, dias) {
    return db().query(`
      SELECT COALESCE(SUM(cantidad), 0) AS total
      FROM consumo_interno
      WHERE sucursal_id = ?
        AND producto_id IN (${ids.map(() => '?').join(',')})
        AND motivo IN ('vencimiento', 'Devolución — producto vencido')
        AND fecha >= ?
    `, [sucursalId, ...ids, inicioUltimosDias(dias)])[0]?.total || 0;
  }

  /**
   * Genera una orden de compra en estado 'borrador' para un proveedor.
   *
   * Por defecto incluye solo los productos del proveedor cuyo stock
   * efectivo sea <= stock_minimo (y no estén en pausa de reposición).
   * El stock efectivo considera el grupo de sustitutos para no pedir
   * productos innecesariamente.
   *
   * Con opts.todosLosProductos, trae TODOS los productos activos del
   * proveedor (incluidos los pausados y los que ya tienen stock de
   * sobra) para poder revisar su comportamiento completo — ventas,
   * vencimientos, stock — desde esta misma pantalla. Los que ya tienen
   * stock suficiente entran con cantidad sugerida 0 (no se les fuerza
   * un pedido, el usuario decide fila por fila si pide algo).
   *
   * @param {string} proveedorId
   * @param {string} sucursalId
   * @param {{todosLosProductos?: boolean}} [opts]
   * @returns {{ success: boolean, ordenId: string|null, itemCount: number, message?: string }}
   */
  function generarOrdenCompra(proveedorId, sucursalId, opts = {}) {
    const todos = !!opts.todosLosProductos;
    const user = window.SGA_Auth.getCurrentUser();

    // 1. Obtener todos los productos del proveedor (principal o alternativo)
    const candidatos = db().query(`
      SELECT p.id,
             COALESCE(ps.referencia_id, p.id) AS ref_id
      FROM productos p
      LEFT JOIN producto_sustitutos ps
             ON ps.producto_id = p.id AND ps.referencia_id IS NOT NULL
      WHERE (p.proveedor_principal_id = ? OR p.proveedor_alternativo_id = ?)
        AND p.activo = 1
      ORDER BY p.nombre COLLATE NOCASE ASC
    `, [proveedorId, proveedorId]);

    // 2. Un solo item por grupo de sustitutos, pero guardando cuales de sus
    //    miembros le corresponden a ESTE proveedor.
    const porGrupo = new Map();
    for (const c of candidatos) {
      if (!porGrupo.has(c.ref_id)) porGrupo.set(c.ref_id, []);
      porGrupo.get(c.ref_id).push(c.id);
    }

    // 3. Para cada grupo, evaluar si necesita reposición
    const items = [];
    const diasSinStock = crearCalculadorSinStock(sucursalId, 30);

    const datosDe = (id) => db().query(`
      SELECT id, nombre, stock_minimo, cant_pedido, unidad_medida,
             pedido_unidad, pedido_unidades_por_paquete,
             pausa_reposicion, pausa_reposicion_hasta
      FROM productos WHERE id = ? AND activo = 1
    `, [id])[0];

    for (const [refId, delProveedor] of porGrupo) {
      const prod = datosDe(refId);
      if (!prod) continue;  // referencia inactiva o no existe

      // Reposicion pausada a proposito. La fecha se evalua aca, al generar: si
      // ya vencio, el producto vuelve a sugerirse solo, sin que nada tenga que
      // haber corrido antes a limpiar la bandera. En modo "todos" se ignora:
      // el objetivo ahi es revisar el catalogo completo, no decidir que pedir.
      if (!todos && db().pausaVigente(prod)) continue;

      // El stock y el minimo son del grupo entero: da igual cual de los
      // sustitutos tengas en la gondola, cubren la misma necesidad.
      const stockAct = stockEfectivo(refId, sucursalId);
      const stockMin = prod.stock_minimo || 0;
      const necesitaReposicion = stockAct - stockMin <= 0;

      if (!todos && !necesitaReposicion) continue;  // stock suficiente, no pedir

      // A cual se le pide: la referencia si es de este proveedor y, si no, el
      // producto del grupo que este proveedor si vende. Antes se pedia siempre
      // la referencia, asi que un grupo repartido entre dos proveedores le
      // pedia a uno algo que no vende, y lo que si vende no aparecia nunca.
      const pedidoId = delProveedor.includes(refId) ? refId : delProveedor[0];
      const aPedir = pedidoId === refId ? prod : datosDe(pedidoId);
      if (!aPedir) continue;

      // Ese miembro en particular puede estar pausado aunque el grupo no lo este.
      if (!todos && pedidoId !== refId && db().pausaVigente(aPedir)) continue;

      // Las ventas y los dias sin stock se miran sobre la referencia, sumando
      // TODO el grupo (ventasGrupoUltimos): son la demanda del grupo, que es
      // lo que justifica el pedido.
      const v30d   = ventasGrupoUltimos(refId, 30);
      const v6m    = ventasGrupoUltimos(refId, 180);
      const diasSS = diasSinStock(idsDelGrupo(refId));

      // Si ya tiene stock de sobra, en modo "todos" igual entra a la orden
      // (para poder revisarlo) pero sin sugerir pedirle nada.
      const cantPedido = necesitaReposicion ? (aPedir.cant_pedido || 0) : 0;

      items.push({
        productoId:       pedidoId,
        cantidadPedida:   cantPedido,
        stockActual:      stockAct,
        stockMinimo:      stockMin,
        cantidadDeseada:  cantPedido,
        ventas30d:        v30d,
        ventasProm6m:     Math.round((v6m / 6) * 100) / 100,
        diasSinStock30d:  diasSS,
        vencidos30d:      vencidosUltimos(idsDelGrupo(refId), sucursalId, 30),
        cantidadSugerida: cantPedido,
        unidadPedida:     aPedir.pedido_unidad || 'unidad',
      });
    }

    if (items.length === 0) {
      return {
        success: true,
        ordenId: null,
        itemCount: 0,
        message: todos
          ? 'Este proveedor no tiene productos activos.'
          : 'No hay productos que necesiten reposición para este proveedor.',
      };
    }

    // 4. Crear orden y sus items en una sola transacción
    const ordenId = uuid();
    const ts = now();

    db().beginBatch();
    try {
      db().run(`
        INSERT INTO ordenes_compra
          (id, sucursal_id, proveedor_id, usuario_id, fecha_creacion, estado, notas, sync_status, updated_at)
        VALUES (?, ?, ?, ?, ?, 'borrador', NULL, 'pending', ?)
      `, [ordenId, sucursalId, proveedorId, user.id, ts, ts]);

      for (const it of items) {
        db().run(`
          INSERT INTO orden_compra_items
            (id, orden_id, producto_id, cantidad_pedida, estado,
             stock_actual, stock_minimo, cantidad_deseada,
             ventas_30d, ventas_prom_6m, dias_sin_stock_30d, vencidos_30d,
             cantidad_sugerida, cantidad_final, unidad_pedida)
          VALUES (?, ?, ?, ?, 'pendiente', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `, [
          uuid(), ordenId, it.productoId, it.cantidadSugerida, it.stockActual,
          it.stockMinimo, it.cantidadDeseada, it.ventas30d,
          it.ventasProm6m, it.diasSinStock30d, it.vencidos30d, it.cantidadSugerida, it.unidadPedida,
        ]);
      }

      db().commitBatch();
    } catch (e) {
      db().rollbackBatch();
      console.error('generarOrdenCompra error:', e);
      return { success: false, ordenId: null, itemCount: 0, message: e.message };
    }

    return { success: true, ordenId, itemCount: items.length };
  }

  /**
   * Devuelve todas las órdenes de compra de la sucursal, con nombre del proveedor.
   */
  function getOrdenes(sucursalId) {
    return db().query(`
      SELECT oc.id, oc.proveedor_id, oc.estado, oc.fecha_creacion,
             oc.revisada_en, oc.confirmada_en, oc.notas,
             p.razon_social AS proveedor_nombre,
             (SELECT COUNT(*) FROM orden_compra_items oi WHERE oi.orden_id = oc.id) AS num_items
      FROM ordenes_compra oc
      LEFT JOIN proveedores p ON p.id = oc.proveedor_id
      WHERE oc.sucursal_id = ?
      ORDER BY oc.fecha_creacion DESC
    `, [sucursalId]);
  }

  /**
   * Devuelve una orden con todos sus items y datos de producto.
   */
  function getOrden(ordenId) {
    const orden = db().query(`
      SELECT oc.*, p.razon_social AS proveedor_nombre
      FROM ordenes_compra oc
      LEFT JOIN proveedores p ON p.id = oc.proveedor_id
      WHERE oc.id = ?
    `, [ordenId])[0];

    if (!orden) return null;

    orden.items = db().query(`
      SELECT oi.*,
             (SELECT codigo FROM producto_codigo_proveedor
              WHERE producto_id = oi.producto_id AND proveedor_id = ?
              ORDER BY updated_at DESC LIMIT 1) AS prod_codigo_prov,
             pr.nombre AS producto_nombre,
             pr.unidad_medida,
             pr.costo AS prod_costo,
             pr.pedido_unidad AS prod_pedido_unidad,
             pr.pedido_unidades_por_paquete AS prod_pedido_upp,
             pr.pausa_reposicion, pr.pausa_reposicion_hasta,
             (SELECT codigo FROM codigos_barras
              WHERE producto_id = oi.producto_id AND es_principal = 1 LIMIT 1) AS codigo_barras
      FROM orden_compra_items oi
      LEFT JOIN productos pr ON pr.id = oi.producto_id
      WHERE oi.orden_id = ?
      ORDER BY oi.rowid
    `, [orden.proveedor_id, ordenId]);
    // El código recordado del producto completa las órdenes que no tienen uno propio
    orden.items.forEach(it => { it.codigo_proveedor = it.codigo_proveedor || it.prod_codigo_prov || null; });

    return orden;
  }

  /**
   * Cambia el estado de una orden, registrando timestamps donde corresponde.
   * @param {string} ordenId
   * @param {'revisada'|'confirmada'|'enviada'} nuevoEstado
   */
  function cambiarEstado(ordenId, nuevoEstado) {
    const ts = now();
    const extraCols = {
      revisada:   ', revisada_en = ?',
      confirmada: ', confirmada_en = ?',
    };
    const extra = extraCols[nuevoEstado] || '';
    const params = extra
      ? [nuevoEstado, ts, ts, ordenId]
      : [nuevoEstado, ts, ordenId];

    db().run(
      `UPDATE ordenes_compra SET estado = ?, sync_status = 'pending', updated_at = ?${extra} WHERE id = ?`,
      params
    );
  }

  /**
   * Marca la orden para que el proximo push la suba.
   *
   * Los items NO tienen sync_status propio: viajan embebidos en la orden (ver
   * denormalizeOrden en sync.js), asi que alcanza con marcar el padre. Sin
   * esto, todo lo que se editaba desde el POS —marcarla revisada, sacar un
   * producto, corregir una cantidad— se quedaba en esa maquina: el push
   * selecciona por sync_status y la orden seguia figurando como 'synced'.
   */
  function marcarOrdenPendiente(ordenId) {
    if (!ordenId) return;
    db().run(
      `UPDATE ordenes_compra SET sync_status = 'pending', updated_at = ? WHERE id = ?`,
      [now(), ordenId]
    );
  }

  function ordenDeItem(itemId) {
    const r = db().query(
      `SELECT orden_id FROM orden_compra_items WHERE id = ?`, [itemId]
    )[0];
    return r ? r.orden_id : null;
  }

  /**
   * Guarda cantidad_final y notas de un item.
   */
  function guardarItem(itemId, cantidadFinal, notas) {
    db().run(
      `UPDATE orden_compra_items SET cantidad_final = ?, notas = ? WHERE id = ?`,
      [cantidadFinal, notas || null, itemId]
    );
    marcarOrdenPendiente(ordenDeItem(itemId));
  }

  /**
   * Elimina un item de la orden (solo en borrador/revisada).
   */
  function eliminarItem(itemId) {
    // El id de la orden hay que leerlo ANTES de borrar la fila.
    const ordenId = ordenDeItem(itemId);
    db().run(`DELETE FROM orden_compra_items WHERE id = ?`, [itemId]);
    marcarOrdenPendiente(ordenId);
  }

  /**
   * Agrega un producto manualmente a una orden.
   */
  function agregarItem(ordenId, productoId, sucursalId) {
    const prod = db().query(
      `SELECT id, nombre, stock_minimo, cant_pedido, pedido_unidad FROM productos WHERE id = ?`,
      [productoId]
    )[0];
    if (!prod) return false;

    const stockAct = stockEfectivo(productoId, sucursalId);
    const ts = now();

    db().run(`
      INSERT INTO orden_compra_items
        (id, orden_id, producto_id, cantidad_pedida, estado,
         stock_actual, stock_minimo, cantidad_deseada,
         ventas_30d, ventas_prom_6m, dias_sin_stock_30d, vencidos_30d,
         cantidad_sugerida, cantidad_final, unidad_pedida)
      VALUES (?, ?, ?, ?, 'pendiente', ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `, [
      uuid(), ordenId, productoId, prod.cant_pedido || 0,
      stockAct, prod.stock_minimo || 0, prod.cant_pedido || 0,
      ventasGrupoUltimos(productoId, 30),
      Math.round((ventasGrupoUltimos(productoId, 180) / 6) * 100) / 100,
      crearCalculadorSinStock(sucursalId, 30)(idsDelGrupo(productoId)),
      vencidosUltimos(idsDelGrupo(productoId), sucursalId, 30),
      prod.cant_pedido || 0,
      prod.pedido_unidad || 'unidad',
    ]);

    db().run(
      `UPDATE ordenes_compra SET sync_status = 'pending', updated_at = ? WHERE id = ?`,
      [ts, ordenId]
    );
    return true;
  }

  /**
   * Agrega a la orden un producto que todavía no existe en el catálogo (una
   * novedad que el proveedor ofrece). No tiene producto_id: viaja solo con
   * la descripción que se tipeó, y las columnas de stock/ventas/sugerencia
   * no aplican (quedan NULL — se muestran como "—", no como cero).
   */
  function agregarItemLibre(ordenId, descripcion) {
    const desc = (descripcion || '').trim();
    if (!desc) return false;

    const ts = now();
    db().run(`
      INSERT INTO orden_compra_items
        (id, orden_id, producto_id, cantidad_pedida, estado,
         stock_actual, stock_minimo, cantidad_deseada,
         ventas_30d, ventas_prom_6m, dias_sin_stock_30d, vencidos_30d,
         cantidad_sugerida, cantidad_final, unidad_pedida, descripcion_libre)
      VALUES (?, ?, NULL, ?, 'pendiente', NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, NULL, ?, ?)
    `, [uuid(), ordenId, 1, 1, 'unidad', desc]);

    db().run(
      `UPDATE ordenes_compra SET sync_status = 'pending', updated_at = ? WHERE id = ?`,
      [ts, ordenId]
    );
    return true;
  }

  /**
   * Reordena los items de una orden alfabéticamente por nombre de producto,
   * de forma persistente (no es un sort de UI que se pierde al recargar).
   *
   * getOrden() lee ORDER BY oi.rowid (orden de inserción, ver [[project_pos_bugs]]
   * / commit "agregar un producto lo deja al final") para que los productos
   * agregados manualmente aparezcan al final en vez de reordenarse solos. Este
   * botón es la salida manual para el caso opuesto: antes de mandarle la orden
   * al proveedor, conviene que esté alfabética para que le sea más fácil de
   * recorrer.
   *
   * No hace falta una columna nueva ni migración: reasigna el rowid de cada
   * item (el mismo mecanismo que ya determina el orden) permutando el propio
   * conjunto de rowids que ya usan los items de ESTA orden — nunca pisa el
   * rowid de una fila de otra orden. La reasignación se hace en dos pasadas
   * (primero a valores negativos temporales, después a los definitivos) para
   * no pisar en el camino un rowid que todavía ocupa otra fila de la misma
   * orden que se está por mover.
   */
  function reordenarAlfabetico(ordenId) {
    const rows = db().query(`
      SELECT oi.id, oi.rowid AS rid
      FROM orden_compra_items oi
      LEFT JOIN productos pr ON pr.id = oi.producto_id
      WHERE oi.orden_id = ?
      ORDER BY COALESCE(pr.nombre, oi.descripcion_libre) COLLATE NOCASE ASC
    `, [ordenId]);
    if (rows.length < 2) return; // nada que reordenar

    const slots = rows.map(r => r.rid).sort((a, b) => a - b);

    rows.forEach((r, i) => {
      db().run(`UPDATE orden_compra_items SET rowid = ? WHERE id = ?`, [-(i + 1), r.id]);
    });
    rows.forEach((r, i) => {
      db().run(`UPDATE orden_compra_items SET rowid = ? WHERE id = ?`, [slots[i], r.id]);
    });

    db().run(
      `UPDATE ordenes_compra SET sync_status = 'pending', updated_at = ? WHERE id = ?`,
      [now(), ordenId]
    );
  }

  // ── UI STATE ─────────────────────────────────────────────────────────────────

  const ui = {
    view:          'lista',   // 'lista' | 'orden'
    filtroLista:   'activas',
    tabOrdenIds:   [],        // IDs de órdenes activas mostradas como tabs
    ordenActiva:   null,      // ID de la orden en el tab activo
    user:          null,
    kbHandler:     null,
    focusedItemId: null,      // ID del item con foco de teclado en la tabla
    panelAbierto: false,      // panel de acciones desplegado sobre la fila con foco
  };

  let agHlIdx = -1; // highlight index para el dropdown de agregar producto

  const ge  = id => document.getElementById(id);
  const esc = s  => String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const fmt$ = n => window.SGA_Utils.formatCurrency(n);
  const fmtN = n => (n == null ? '—' : Number(n).toLocaleString('es-AR', { maximumFractionDigits: 1 }));
  // Nombre a mostrar: el del catálogo, o la descripción libre si el item es
  // una novedad sin producto_id (ver agregarItemLibre).
  const nombreItem = it => esc(it.producto_nombre || it.descripcion_libre || '—');

  const DIAS_SEMANA = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

  const PEDIDO_UNIDAD_LABEL = {
    unidad: 'Unidad', kg: 'Kg',
    bulto_cerrado: 'Bulto cerrado', pack: 'Pack', display: 'Display', bolsa: 'Bolsa',
  };
  const PEDIDO_UNIDAD_OPTIONS = [
    { v: 'unidad', l: 'Unidad' }, { v: 'kg', l: 'Kg' },
    { v: 'bulto_cerrado', l: 'Bulto cerrado' }, { v: 'pack', l: 'Pack' },
    { v: 'display', l: 'Display' }, { v: 'bolsa', l: 'Bolsa' },
  ];

  function labelApedir(cant, unidad) {
    const u = PEDIDO_UNIDAD_LABEL[unidad] || unidad || 'Unidad';
    return `${cant != null ? cant : '—'} ${u}`;
  }
  const ESTADO_LABEL = {
    borrador: 'Borrador', revisada: 'Revisada', confirmada: 'Confirmada',
    enviada: 'Enviada', recibiendo: 'Recibiendo',
    recibida_parcial: 'Parcial', cerrada: 'Cerrada',
  };
  const EDITABLE_ESTADOS = new Set(['borrador', 'revisada']);

  function showToast(msg, type = 'success') {
    window.SGA_Utils.showNotification(msg, type);
  }

  // ── VISTA LISTA ──────────────────────────────────────────────────────────────

  function showLista() {
    ui.view = 'lista';
    ge('ord-view-lista').style.display = '';
    ge('ord-view-orden').style.display = 'none';
    ge('ord-btn-back').style.display = 'none';
    ge('ord-header-title').textContent = 'Órdenes de Compra';
    teardownKeyboard();
    renderLista();
  }

  function renderLista() {
    const sucId  = ui.user.sucursal_id;
    const filtro = ui.filtroLista;

    const estadosFiltro = {
      activas:   ['borrador', 'revisada', 'confirmada'],
      enviadas:  ['enviada', 'recibiendo', 'recibida_parcial'],
      historial: ['cerrada'],
    };

    const ordenes = getOrdenes(sucId).filter(o =>
      (estadosFiltro[filtro] || []).includes(o.estado)
    );

    const tbody = ge('ord-lista-tbody');
    const empty = ge('ord-lista-empty');

    if (!ordenes.length) {
      tbody.innerHTML = '';
      empty.style.display = '';
      return;
    }
    empty.style.display = 'none';

    tbody.innerHTML = ordenes.map(o => {
      const fecha = o.fecha_creacion ? o.fecha_creacion.slice(0, 10) : '—';
      return `<tr data-abrir-fila="${esc(o.id)}">
        <td>${esc(fecha)}</td>
        <td style="font-weight:600">${esc(o.proveedor_nombre || '—')}</td>
        <td style="text-align:center">${o.num_items || 0}</td>
        <td><span class="ord-badge ord-badge-${esc(o.estado)}">${esc(ESTADO_LABEL[o.estado] || o.estado)}</span></td>
        <td style="display:flex;gap:6px">
          <button class="ord-btn-sm-primary" data-abrir="${esc(o.id)}">Ver</button>
          <button class="ord-btn-sm ord-btn-eliminar" data-eliminar="${esc(o.id)}"
            data-prov="${esc(o.proveedor_nombre || '')}" title="Eliminar orden">🗑</button>
        </td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-abrir]').forEach(btn =>
      btn.addEventListener('click', () => abrirOrden(btn.dataset.abrir))
    );

    // Tocar la card entera abre la orden — en mobile el botón "Ver" queda
    // oculto (redundante, ver CSS), así que hace falta este camino.
    tbody.querySelectorAll('tr[data-abrir-fila]').forEach(row =>
      row.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        abrirOrden(row.dataset.abrirFila);
      })
    );

    tbody.querySelectorAll('[data-eliminar]').forEach(btn =>
      btn.addEventListener('click', () => {
        const prov = btn.dataset.prov || 'esta orden';
        if (!confirm(`¿Eliminar la orden de ${prov}? Esta acción no se puede deshacer.`)) return;
        const ordenId = btn.dataset.eliminar;
        db().run(`DELETE FROM orden_compra_items WHERE orden_id = ?`, [ordenId]);
        db().run(`DELETE FROM ordenes_compra WHERE id = ?`, [ordenId]);
        // Deja la marca para que el borrado llegue a la otra maquina: un DELETE
        // por si solo no se puede sincronizar, la fila deja de existir y no hay
        // nada que pushear.
        db().registrarEliminacion('ordenes_compra', ordenId);
        renderLista();
      })
    );
  }

  // ── VISTA ORDEN ───────────────────────────────────────────────────────────────

  function abrirOrden(ordenId) {
    ui.view = 'orden';

    // Cargar todos los tabs activos (borrador + revisada + confirmada)
    const sucId = ui.user.sucursal_id;
    const activas = getOrdenes(sucId).filter(o =>
      ['borrador', 'revisada', 'confirmada', 'enviada'].includes(o.estado)
    );
    ui.tabOrdenIds = activas.map(o => o.id);

    // Si la orden pedida no está en activas, la agrego al inicio
    if (!ui.tabOrdenIds.includes(ordenId)) ui.tabOrdenIds.unshift(ordenId);
    ui.ordenActiva = ordenId;

    ge('ord-view-lista').style.display = 'none';
    ge('ord-view-orden').style.display = '';
    ge('ord-btn-back').style.display = '';
    ge('ord-header-title').textContent = 'Órdenes de Compra';

    renderTabs();
    renderOrden();
    setupKeyboard();
  }

  function renderTabs() {
    const tabBar = ge('ord-tab-bar');
    const ordenes = getOrdenes(ui.user.sucursal_id).filter(o =>
      ui.tabOrdenIds.includes(o.id)
    );
    // Mantener orden de tabOrdenIds
    const map = Object.fromEntries(ordenes.map(o => [o.id, o]));

    tabBar.innerHTML = ui.tabOrdenIds.map(id => {
      const o = map[id];
      if (!o) return '';
      const active = id === ui.ordenActiva ? ' active' : '';
      return `<button class="ord-tab${active}" data-tab="${esc(id)}">
        ${esc(o.proveedor_nombre || '—')}
        <span class="ord-tab-badge">${o.num_items || 0}</span>
      </button>`;
    }).join('');

    tabBar.querySelectorAll('[data-tab]').forEach(btn =>
      btn.addEventListener('click', () => {
        ui.ordenActiva = btn.dataset.tab;
        renderTabs();
        renderOrden();
      })
    );
  }

  function renderOrden() {
    const orden = getOrden(ui.ordenActiva);
    if (!orden) return;

    const editable = EDITABLE_ESTADOS.has(orden.estado);

    // Info bar
    ge('ord-infobar-proveedor').textContent = orden.proveedor_nombre || '—';
    const badge = ge('ord-infobar-badge');
    badge.textContent = ESTADO_LABEL[orden.estado] || orden.estado;
    badge.className = `ord-badge ord-badge-${orden.estado}`;
    ge('ord-infobar-fecha').textContent = orden.fecha_creacion
      ? 'Creada: ' + orden.fecha_creacion.slice(0, 10) : '';

    const notasInput = ge('ord-notas-input');
    notasInput.value = orden.notas || '';
    notasInput.disabled = !editable;
    notasInput.onblur = () => {
      if (editable) {
        db().run(
          `UPDATE ordenes_compra SET notas = ?, sync_status = 'pending', updated_at = ? WHERE id = ?`,
          [notasInput.value || null, now(), orden.id]
        );
      }
    };

    // Items table
    renderItems(orden, editable);

    // Action buttons
    renderActionBtns(orden, editable);

    // Agregar producto — solo en editable
    ge('ord-btn-add-item').style.display = editable ? '' : 'none';
  }

  function setRowFocus(itemId) {
    const tbody = ge('ord-items-tbody');
    if (!tbody) return;
    tbody.querySelectorAll('tr[data-item-id]').forEach(r =>
      r.classList.toggle('ord-row-focus', r.dataset.itemId === itemId)
    );
    ui.focusedItemId = itemId;
    tbody.querySelector(`tr[data-item-id="${itemId}"]`)?.scrollIntoView({ block: 'nearest' });
  }

  function renderItems(orden, editable) {
    const tbody = ge('ord-items-tbody');
    const thead = ge('ord-items-thead');
    // Marca la tabla de solo-consulta (confirmada+) para el CSS mobile de
    // ord-items-table — sin esto, las reglas nth-child de la versión
    // recortada (5 columnas) pisarían mal a la editable (10 columnas,
    // "armar/editar la orden sigue siendo cosa de la compu", ver BACKLOG.md).
    thead.closest('table')?.classList.toggle('ord-items-readonly', !editable);

    if (editable) {
      thead.innerHTML = `<tr>
        <th style="text-align:left;min-width:90px">Cód. prov.</th>
        <th style="text-align:left">
          <span style="display:inline-flex;align-items:center;gap:6px">
            Descripción
            <button id="ord-btn-sort-az" class="ord-btn-sort-az" type="button"
              title="Reordenar alfabéticamente (útil antes de enviarle la orden al proveedor)">A→Z</button>
          </span>
        </th>
        <th>Stock act.</th>
        <th>Stock mín.</th>
        <th style="min-width:120px">A pedir</th>
        <th>Vtas 30d</th>
        <th>Prom. 6m</th>
        <th title="Días de los últimos 30 que terminaron sin stock, contados al generar la orden">Sin stock 30d</th>
        <th title="Unidades dadas de baja por vencimiento en los últimos 30 días, contadas al generar la orden">Vencidos 30d</th>
        <th style="text-align:left;min-width:140px">Notas</th>
        <th></th>
      </tr>`;
      ge('ord-btn-sort-az')?.addEventListener('click', () => {
        reordenarAlfabetico(orden.id);
        renderOrden();
        showToast('Productos reordenados alfabéticamente');
      });
    } else {
      thead.innerHTML = `<tr>
        <th style="text-align:left;min-width:90px">Cód. prov.</th>
        <th style="text-align:left">Descripción</th>
        <th>Stock act.</th>
        <th style="min-width:120px">A pedir</th>
        <th style="text-align:left;min-width:140px">Notas</th>
      </tr>`;
    }

    if (!orden.items.length) {
      tbody.innerHTML = `<tr><td colspan="${editable ? 11 : 5}" style="text-align:center;padding:24px;color:#8090a0">Sin productos en esta orden.</td></tr>`;
      return;
    }

    // Se reconstruye el tbody: el panel se va con el, asi que la bandera
    // tiene que acompanar o quedan atajos activos sin panel a la vista.
    ui.panelAbierto = false;

    tbody.innerHTML = orden.items.map(it => {
      const esLibre = !it.producto_id;
      const vencidos = it.vencidos_30d;     // null: orden anterior a esta columna
      const dias = it.dias_sin_stock_30d;   // null: orden anterior a esta cuenta, o sin historial
      const diasCls = esLibre || dias == null ? '' : (dias === 0 ? 'ord-dias-ok' : dias <= 5 ? 'ord-dias-warn' : 'ord-dias-crit');
      const cantFinal = it.cantidad_final != null ? it.cantidad_final : it.cantidad_sugerida;
      const unidad    = it.unidad_pedida || it.prod_pedido_unidad || 'unidad';
      // Pausado se evalúa en vivo (no al generar la orden): si lo pausaron/despausaron
      // después, la etiqueta tiene que reflejar el estado actual del producto.
      const pausado   = !esLibre && db().pausaVigente(it);
      const nombre    = nombreItem(it)
        + (esLibre ? ' <span class="ord-tag-libre" title="No está en el catálogo — se pidió como novedad">nuevo</span>' : '')
        + (pausado ? ' <span class="ord-tag-pausado" title="Tiene la reposición pausada — por eso no se sugiere solo">PAUSADO</span>' : '');

      // Grupo de sustitutos: stock/ventas de la fila son los del grupo entero
      // (ver stockEfectivo arriba) — se marcan en negrita y sus numeros abren
      // el detalle por producto (openDetalleGrupoOverlay).
      const grupo   = esLibre ? [] : GruposSustitutos.miembrosDe(it.producto_id);
      const enGrupo = grupo.length > 1;
      const nombreHtml = enGrupo
        ? `<strong class="ord-nombre-grupo" title="Pertenece a un grupo de sustitutos: el stock y las ventas son las del grupo entero">${nombre}</strong>`
        : nombre;
      const valorGrupo = (tipo, valor) => enGrupo
        ? `<button class="ord-valor-grupo" data-detalle="${tipo}" data-prod="${esc(it.producto_id)}"
             title="Ver el detalle por producto del grupo">${fmtN(valor)}</button>`
        : fmtN(valor);

      if (editable) {
        // producto_id y nombre viajan en el <tr> porque el panel los necesita
        // y ya no hay botones por accion de donde leerlos.
        return `<tr data-item-id="${esc(it.id)}" data-prod="${esc(it.producto_id)}"
                    data-nombre="${esc(it.producto_nombre || it.descripcion_libre || '')}">
          <td><input class="ord-cell-input ord-cell-input-cod" type="text"
            value="${esc(it.codigo_proveedor || '')}" placeholder="—"
            style="width:80px;text-align:left"></td>
          <td>${nombreHtml}</td>
          <td>${valorGrupo('stock', it.stock_actual)}</td>
          <td>${fmtN(it.stock_minimo)}</td>
          <td>
            <div class="ord-apedir-wrap">
              <span class="ord-apedir-label">${esc(labelApedir(cantFinal, unidad))}</span>
              <button class="ord-btn-edit-cant" data-edit-cant="${esc(it.id)}"
                data-cant="${cantFinal}" data-unidad="${esc(unidad)}"
                title="Editar cantidad">✏</button>
            </div>
          </td>
          <td>${valorGrupo('ventas30', it.ventas_30d)}</td>
          <td>${valorGrupo('ventas6m', it.ventas_prom_6m)}</td>
          <td class="${diasCls}">${esLibre || dias == null ? '—' : valorGrupo('sinstock', dias)}</td>
          <td class="${vencidos > 0 ? 'ord-dias-crit' : ''}">${esLibre || vencidos == null ? '—' : valorGrupo('vencidos', vencidos)}</td>
          <td><input class="ord-cell-input ord-cell-input-text" type="text"
            value="${esc(it.notas || '')}" placeholder="—"></td>
          <td class="ord-acciones-cell" style="white-space:nowrap;text-align:right">
            <button class="ord-mas-opciones" data-mas-opciones="${esc(it.id)}"
              title="Más opciones — flecha derecha">Más opciones <span class="ord-tecla-inline">→</span></button>
          </td>
        </tr>`;
      } else {
        return `<tr>
          <td>${esc(it.codigo_proveedor || '—')}</td>
          <td>${nombreHtml}</td>
          <td>${valorGrupo('stock', it.stock_actual)}</td>
          <td style="font-weight:700">${esc(labelApedir(cantFinal, unidad))}</td>
          <td>${esc(it.notas || '—')}</td>
        </tr>`;
      }
    }).join('');

    tbody.querySelectorAll('[data-detalle]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openDetalleGrupoOverlay(btn.dataset.prod, btn.dataset.detalle);
      });
    });

    if (!editable) return;

    // Restaurar foco de teclado si el item sigue existiendo
    if (ui.focusedItemId) {
      const focusedRow = tbody.querySelector(`tr[data-item-id="${ui.focusedItemId}"]`);
      if (focusedRow) focusedRow.classList.add('ord-row-focus');
      else ui.focusedItemId = null;
    }

    // Click en fila → seleccionar con teclado
    tbody.querySelectorAll('tr[data-item-id]').forEach(r =>
      r.addEventListener('mousedown', () => setRowFocus(r.dataset.itemId))
    );

    // Auto-save notas y código proveedor on blur
    tbody.querySelectorAll('tr[data-item-id]').forEach(row => {
      const itemId  = row.dataset.itemId;
      const inputCod   = row.querySelector('.ord-cell-input-cod');
      const inputNotas = row.querySelector('.ord-cell-input-text');

      let codGuardado = inputCod?.value?.trim() || '';
      const saveRow = () => {
        const notas = inputNotas?.value?.trim() || null;
        let cod     = inputCod?.value?.trim() || null;
        // Lo que se escribe en la orden queda recordado para ese producto y proveedor
        if (inputCod && (cod || '') !== codGuardado) {
          const prodId = row.dataset.prod;
          if (prodId && orden.proveedor_id
              && !CodigosProveedor.asignarConAviso(orden.proveedor_id, prodId, cod, row.dataset.nombre)) {
            inputCod.value = codGuardado;
            cod = codGuardado || null;
          }
          codGuardado = cod || '';
        }
        db().run(
          `UPDATE orden_compra_items SET notas = ?, codigo_proveedor = ? WHERE id = ?`,
          [notas, cod, itemId]
        );
        marcarOrdenPendiente(ui.ordenActiva);
      };

      inputNotas?.addEventListener('blur', saveRow);
      inputCod?.addEventListener('blur', saveRow);
    });

    // Botón lápiz → overlay editar cantidad
    tbody.querySelectorAll('[data-edit-cant]').forEach(btn => {
      btn.addEventListener('click', () => {
        openEditCantOverlay(btn.dataset.editCant, Number(btn.dataset.cant), btn.dataset.unidad);
      });
    });

    tbody.querySelectorAll('[data-mas-opciones]').forEach(btn => {
      btn.addEventListener('click', () => {
        setRowFocus(btn.dataset.masOpciones);
        abrirPanelFila();
      });
    });

    // Eliminar item

  }

  /**
   * Detalle de un valor compuesto (stock, ventas 30d, promedio 6m, días sin stock o vencidos) de un
   * grupo de sustitutos: la fila de la orden solo muestra el total del grupo
   * (ver stockEfectivo/generarOrdenCompra) — este overlay abre el desglose
   * por miembro para que se entienda de dónde sale ese número. Solo lectura:
   * no escribe nada, así que no hace falta pasar por el motor de sustitutos.
   */
  function openDetalleGrupoOverlay(productoId, tipo) {
    const overlay = ge('ord-grupo-overlay');
    if (!overlay || !productoId) return;

    const sucId = ui.user.sucursal_id;
    const grupo = GruposSustitutos.miembrosDe(productoId);
    const refId = GruposSustitutos.referenciaRealDe(productoId);

    const TITULOS = {
      stock:    'Stock actual del grupo',
      ventas30: 'Ventas de los últimos 30 días del grupo',
      ventas6m: 'Promedio mensual (6 meses) del grupo',
      sinstock: 'Días sin stock en los últimos 30 días',
      vencidos: 'Unidades vencidas en los últimos 30 días',
    };

    const diasSinStock = tipo === 'sinstock' ? crearCalculadorSinStock(sucId, 30) : null;
    const valorDe = (id) => {
      if (diasSinStock) return diasSinStock([id]);
      if (tipo === 'vencidos') return vencidosUltimos([id], sucId, 30);
      if (tipo === 'ventas30') return ventasUltimos(id, 30);
      if (tipo === 'ventas6m') return Math.round((ventasUltimos(id, 180) / 6) * 100) / 100;
      return db().query(
        `SELECT COALESCE(cantidad, 0) AS q FROM stock WHERE producto_id = ? AND sucursal_id = ?`,
        [id, sucId]
      )[0]?.q || 0;
    };

    const filas = grupo.map(m => ({ ...m, valor: valorDe(m.id) }));
    // Los dias sin stock no se suman: el grupo se queda sin stock cuando la SUMA llega a 0.
    const total = diasSinStock
      ? diasSinStock(grupo.map(m => m.id))
      : filas.reduce((s, f) => s + (f.valor || 0), 0);

    ge('ord-grupo-titulo').textContent = TITULOS[tipo] || 'Detalle del grupo';
    ge('ord-grupo-cuerpo').innerHTML = `
      <table class="ord-grupo-tabla">
        <thead><tr><th>Producto</th><th style="text-align:right">Valor</th></tr></thead>
        <tbody>
          ${filas.map(f => `
            <tr${f.id === refId ? ' class="ord-grupo-fila-ref"' : ''}>
              <td>${esc(f.nombre)}${f.id === refId ? ' <span class="ord-grupo-ref-tag">se le pide a este</span>' : ''}</td>
              <td style="text-align:right">${f.valor == null ? '—' : fmtN(f.valor)}</td>
            </tr>`).join('')}
        </tbody>
        <tfoot><tr><td>${diasSinStock ? 'El grupo entero (sumando su stock)' : 'Total del grupo'}</td>
          <td style="text-align:right">${total == null ? '—' : fmtN(total)}</td></tr></tfoot>
      </table>
    `;

    overlay.style.display = 'flex';
    const cerrar = () => { overlay.style.display = 'none'; };
    ge('ord-grupo-close').onclick      = cerrar;
    ge('ord-grupo-cerrar-btn').onclick = cerrar;
    overlay.onclick   = e => { if (e.target === overlay) cerrar(); };
    overlay.onkeydown = e => { if (e.key === 'Escape') { e.stopPropagation(); cerrar(); } };
    setTimeout(() => ge('ord-grupo-cerrar-btn')?.focus(), 50);
  }

  // ── OVERLAY: EDITAR CANTIDAD ──────────────────────────────────────────────────

  // ── Panel de acciones de la fila ───────────────────────────────────────────
  //
  // Las tres primeras teclas solo valen con el panel abierto. Con el panel
  // cerrado, cualquier letra sigue yendo al campo Notas de la fila, que es como
  // funcionaba hasta ahora y se usa seguido: si las acciones tuvieran letra
  // suelta, escribir una nota seria imposible.
  const PANEL_ACCIONES = [
    { key: 'P',      tecla: 'P',     label: 'Cambiar proveedor', accion: 'prov' },
    { key: 'S',      tecla: 'S',     label: 'Asociar sustituto', accion: 'sust' },
    { key: 'X',      tecla: 'X',     label: 'Pausar reposición', accion: 'pausa' },
    { key: 'Enter',  tecla: 'Enter', label: 'Editar cantidad',   accion: 'cant' },
    { key: 'Delete', tecla: 'Supr',  label: 'Quitar',            accion: 'del', peligro: true },
  ];

  /**
   * Quita un item de la orden, con confirmacion, y deja el foco en el que sigue.
   *
   * Vive en un solo lugar porque ahora la piden dos caminos: la tecla Supr y la
   * accion "Quitar" del panel.
   */
  function quitarItemConConfirm(itemId) {
    if (!itemId) return;
    if (!confirm('¿Eliminar este producto de la orden?')) return;

    const antes = Array.from(ge('ord-items-tbody')?.querySelectorAll('tr[data-item-id]') || [])
      .map(r => r.dataset.itemId);
    const pos = antes.indexOf(itemId);

    eliminarItem(itemId);
    ui.focusedItemId = null;
    renderOrden();
    renderTabs();

    const quedan = Array.from(ge('ord-items-tbody')?.querySelectorAll('tr[data-item-id]') || [])
      .map(r => r.dataset.itemId);
    if (quedan.length) setRowFocus(quedan[Math.min(Math.max(pos, 0), quedan.length - 1)]);
  }

  function cerrarPanelFila() {
    const tbody = ge('ord-items-tbody');
    tbody?.querySelector('.ord-panel-fila')?.remove();
    tbody?.querySelectorAll('.ord-panel-open')
      .forEach(c => c.classList.remove('ord-panel-open'));
    ui.panelAbierto = false;
  }

  function abrirPanelFila() {
    cerrarPanelFila();
    if (!ui.focusedItemId) return;
    const row = ge('ord-items-tbody')?.querySelector(`tr[data-item-id="${ui.focusedItemId}"]`);
    const celda = row?.querySelector('.ord-acciones-cell');
    if (!celda) return;   // orden ya confirmada: la fila no es editable

    // Cambiar proveedor / asociar sustituto / pausar reposición operan sobre
    // un producto del catálogo — no aplican a un item de texto libre (sin
    // producto_id, ver agregarItemLibre).
    const esLibre = !row.dataset.prod;
    const acciones = esLibre
      ? PANEL_ACCIONES.filter(a => !['prov', 'sust', 'pausa'].includes(a.accion))
      : PANEL_ACCIONES;

    const div = document.createElement('div');
    div.className = 'ord-panel-fila';
    div.setAttribute('role', 'group');
    div.setAttribute('aria-label', 'Acciones del producto');
    div.innerHTML = acciones.map(a =>
      // El separador divide lo que se agrego (proveedor, sustituto, pausa) de
      // lo que la fila ya hacia (editar cantidad, quitar).
      (a.accion === 'cant' ? '<span class="ord-panel-sep"></span>' : '') +
      `<button class="ord-panel-acc${a.peligro ? ' peligro' : ''}" data-panel-acc="${a.accion}">` +
        `<span class="ord-panel-tecla">${esc(a.tecla)}</span>${esc(a.label)}</button>`
    ).join('');

    div.querySelectorAll('[data-panel-acc]').forEach(b =>
      b.addEventListener('click', () => ejecutarAccionPanel(b.dataset.panelAcc))
    );
    celda.appendChild(div);
    // El panel tapa la celda: el "Mas opciones" ya no aplica mientras esta abierto.
    celda.classList.add('ord-panel-open');
    ui.panelAbierto = true;
  }

  function ejecutarAccionPanel(accion) {
    const itemId = ui.focusedItemId;
    const row = ge('ord-items-tbody')?.querySelector(`tr[data-item-id="${itemId}"]`);
    if (!row) return;
    const prodId = row.dataset.prod;
    const nombre = row.dataset.nombre;
    cerrarPanelFila();

    // El boton no se renderiza para estas 3 en una fila de texto libre, pero
    // el atajo de teclado (PANEL_ACCIONES es fijo) igual podria dispararlas.
    if (!prodId && ['prov', 'sust', 'pausa'].includes(accion)) {
      showToast('Esta fila no tiene producto de catálogo asociado', 'error');
      return;
    }

    if (accion === 'prov')       openCambiarProvOverlay(itemId, prodId, nombre);
    else if (accion === 'sust')  openSustitutoOverlay(itemId, prodId, nombre);
    else if (accion === 'pausa') openPausaOverlay(itemId, prodId, nombre);
    else if (accion === 'del')  quitarItemConConfirm(itemId);
    // Editar cantidad sigue teniendo su propio boton en la columna "A pedir",
    // asi que ahi si conviene reusarlo y no duplicar la lectura de la fila.
    else if (accion === 'cant') row.querySelector('[data-edit-cant]')?.click();
  }

  // ── Asociar sustituto ──────────────────────────────────────────────────────

  /**
   * Pausa la reposicion de un producto desde la revision de la orden.
   *
   * Pausar NO es lo mismo que dar de baja: el producto se sigue vendiendo y su
   * stock queda intacto. Lo unico que cambia es que deja de sugerirse al
   * generar ordenes.
   *
   * Lo delicado son los grupos de sustitutos. La orden le pide siempre a la
   * referencia del grupo, asi que pausar la referencia dejaria al grupo entero
   * sin pedirse aunque los demas miembros sigan activos. Por eso, si se pausa
   * la referencia y queda algun miembro sin pausar, hay que elegir a cual se le
   * pide de ahora en mas — y esa eleccion es del usuario, porque es decidir a
   * quien comprarle, no un detalle tecnico.
   */
  function openPausaOverlay(itemId, productoId, productoNombre) {
    const overlay = ge('ord-pausa-overlay');
    if (!overlay) return;

    const selMotivo  = ge('ord-pausa-motivo');
    const inpOtro    = ge('ord-pausa-motivo-otro');
    const inpFecha   = ge('ord-pausa-fecha');
    const refWrap    = ge('ord-pausa-ref-wrap');
    const selRef     = ge('ord-pausa-ref');
    const grupoWrap  = ge('ord-pausa-grupo-wrap');
    const grupoCont  = ge('ord-pausa-grupo');
    const aviso      = ge('ord-pausa-aviso');

    let modo = 'indef';

    const grupo    = GruposSustitutos.miembrosDe(productoId);
    const refGrupo = GruposSustitutos.referenciaRealDe(productoId);
    const enGrupo  = grupo.length > 1;

    ge('ord-pausa-producto').textContent = productoNombre || 'Producto';

    // Familia: informativo. La generacion de ordenes no mira producto_madre_id y
    // la familia solo propaga costo y precio, asi que la pausa no la afecta —
    // pero conviene decirlo, porque no es obvio.
    const hijos = db().query(
      `SELECT COUNT(*) AS n FROM productos WHERE producto_madre_id = ?`, [productoId]
    )[0]?.n || 0;
    const madreId = db().query(
      `SELECT producto_madre_id FROM productos WHERE id = ?`, [productoId]
    )[0]?.producto_madre_id;

    const infos = [];
    if (hijos)   infos.push(`Es madre de ${hijos} producto${hijos > 1 ? 's' : ''}. La pausa no los afecta: la familia solo comparte costo y precio.`);
    if (madreId) infos.push('Pertenece a una familia. La pausa no afecta al resto: la familia solo comparte costo y precio.');
    if (!enGrupo && !infos.length) infos.push('No tiene sustitutos ni familia: la pausa afecta solo a este producto.');
    ge('ord-pausa-info').textContent = infos.join(' ');

    // ── miembros del grupo ──
    if (enGrupo) {
      grupoWrap.style.display = '';
      grupoCont.innerHTML = grupo.map(m => `
        <label class="ord-pausa-miembro">
          <input type="checkbox" data-miembro="${esc(m.id)}"
                 ${m.id === productoId ? 'checked' : ''}>
          <span style="flex:1">${esc(m.nombre)}</span>
          ${m.id === refGrupo ? '<span class="ref">se le pide a este</span>' : ''}
        </label>`).join('');
      grupoCont.querySelectorAll('[data-miembro]').forEach(chk =>
        chk.addEventListener('change', recalcular)
      );
    } else {
      grupoWrap.style.display = 'none';
      grupoCont.innerHTML = '';
    }

    const elegidos = () => enGrupo
      ? Array.from(grupoCont.querySelectorAll('[data-miembro]:checked')).map(c => c.dataset.miembro)
      : [productoId];

    function recalcular() {
      const sel = elegidos();
      const quedan = grupo.filter(m => !sel.includes(m.id));
      const pausaLaReferencia = enGrupo && refGrupo && sel.includes(refGrupo);

      if (pausaLaReferencia && quedan.length) {
        refWrap.style.display = '';
        selRef.innerHTML = quedan
          .map(m => `<option value="${esc(m.id)}">${esc(m.nombre)}</option>`).join('');
      } else {
        refWrap.style.display = 'none';
      }

      const partes = [];
      if (!sel.length) partes.push('Elegí al menos un producto.');
      else if (enGrupo && !quedan.length) {
        partes.push('Se pausa el grupo completo: no se va a pedir ninguno de estos productos.');
      } else if (pausaLaReferencia && quedan.length) {
        partes.push('El grupo pasa a pedirse a través del producto que elijas acá arriba. ' +
                    'El cambio es permanente: al despausar no vuelve solo, se cambia desde el editor del producto.');
      }
      aviso.textContent = partes.join(' ');
    }

    // ── motivo y plazo ──
    selMotivo.value = selMotivo.options[0].value;
    inpOtro.value = '';
    inpOtro.style.display = 'none';
    selMotivo.onchange = () => {
      const otro = selMotivo.value === '__otro';
      inpOtro.style.display = otro ? '' : 'none';
      if (otro) inpOtro.focus();
    };

    modo = 'indef';
    inpFecha.value = '';
    inpFecha.style.display = 'none';
    overlay.querySelectorAll('.ord-pausa-radio').forEach(btn => {
      btn.classList.toggle('activo', btn.dataset.modo === 'indef');
      btn.onclick = () => {
        modo = btn.dataset.modo;
        overlay.querySelectorAll('.ord-pausa-radio')
          .forEach(b => b.classList.toggle('activo', b === btn));
        inpFecha.style.display = modo === 'fecha' ? '' : 'none';
        if (modo === 'fecha') inpFecha.focus();
      };
    });

    recalcular();

    const cerrar = () => { overlay.style.display = 'none'; };

    const guardar = () => {
      const motivo = selMotivo.value === '__otro' ? inpOtro.value.trim() : selMotivo.value;
      if (!motivo) { showToast('Escribí el motivo', 'error'); return; }

      const hasta = modo === 'fecha' ? inpFecha.value : null;
      if (modo === 'fecha' && !hasta) { showToast('Elegí hasta qué fecha', 'error'); return; }

      const sel = elegidos();
      if (!sel.length) { showToast('Elegí al menos un producto', 'error'); return; }

      const desde = window.SGA_Utils.formatISODate(new Date());
      const ts    = now();
      for (const pid of sel) {
        db().run(
          `UPDATE productos SET pausa_reposicion = 1, pausa_reposicion_hasta = ?,
             pausa_reposicion_motivo = ?, pausa_reposicion_desde = ?,
             sync_status = 'pending', updated_at = ? WHERE id = ?`,
          [hasta, motivo, desde, ts, pid]
        );
      }

      // Si se pauso la referencia y quedan miembros activos, el grupo tiene que
      // pasar a pedirle a otro o dejaria de pedirse entero.
      if (refWrap.style.display !== 'none' && selRef.value) {
        GruposSustitutos.aplicarCambioReferencia(refGrupo, selRef.value);
        GruposSustitutos.marcarPendientesSync([refGrupo, selRef.value]);
      }

      cerrar();

      // El producto pausado ya no corresponde en esta orden.
      const salgo = sel.includes(productoId);
      if (salgo) { eliminarItem(itemId); ui.focusedItemId = null; }
      renderOrden();
      renderTabs();

      const cuantos = sel.length;
      showToast(
        (cuantos > 1 ? `${cuantos} productos pausados` : 'Producto pausado') +
        (hasta ? ` hasta el ${hasta.split('-').reverse().join('/')}` : '') +
        '. Se sigue vendiendo.',
        'success'
      );
    };

    overlay.style.display = 'flex';
    setTimeout(() => selMotivo.focus(), 60);

    ge('ord-pausa-ok').onclick     = guardar;
    ge('ord-pausa-cancel').onclick = cerrar;
    ge('ord-pausa-close').onclick  = cerrar;
    overlay.onclick   = e => { if (e.target === overlay) cerrar(); };
    overlay.onkeydown = e => {
      if (e.key === 'Escape') { e.stopPropagation(); cerrar(); }
    };
  }

  /**
   * Asocia un sustituto sin salir de la revision de la orden.
   *
   * Al asociar, el grupo pasa a pedirse a traves de una sola referencia y su
   * stock efectivo es la suma del grupo. Por eso, si este producto deja de ser
   * la referencia —o si el stock del grupo ya cubre el minimo— sale de la orden:
   * es exactamente el criterio con que se genero.
   */
  function openSustitutoOverlay(itemId, productoId, productoNombre) {
    const overlay = ge('ord-sustituto-overlay');
    if (!overlay) return;

    const search   = ge('ord-sust-search');
    const results  = ge('ord-sust-results');
    const confirm_ = ge('ord-sust-confirm');
    const selRef   = ge('ord-sust-ref');
    const aviso    = ge('ord-sust-aviso');
    const btnOk    = ge('ord-sust-ok');

    let elegido = null;   // { id, nombre }
    let hl = -1;          // resultado resaltado con las flechas

    const grupo = GruposSustitutos.miembrosDe(productoId);
    ge('ord-sust-producto').textContent = productoNombre || 'Producto';
    ge('ord-sust-grupo').textContent = grupo.length
      ? 'Ya está agrupado con: ' + grupo.filter(m => m.id !== productoId)
          .map(m => m.nombre).join(', ')
      : 'Todavía no pertenece a ningún grupo de sustitutos.';

    search.value = '';
    results.innerHTML = '';
    confirm_.style.display = 'none';
    btnOk.disabled = true;

    const pintarAviso = () => {
      const refId = selRef.value;
      aviso.textContent = refId === productoId
        ? `Se sigue pidiendo ${productoNombre}, y su stock ahora suma el del grupo. ` +
          'Si con eso ya supera el mínimo, sale de esta orden.'
        : `El grupo pasa a pedirse a través de ${selRef.selectedOptions[0]?.textContent || 'la referencia'}, ` +
          `así que ${productoNombre} sale de esta orden.`;
    };

    const elegir = (id, nombre) => {
      elegido = { id, nombre };
      const opciones = [];
      const vistos = new Set();
      for (const m of [...grupo, ...GruposSustitutos.miembrosDe(id),
                       { id: productoId, nombre: productoNombre }, { id, nombre }]) {
        if (m.id && !vistos.has(m.id)) { vistos.add(m.id); opciones.push(m); }
      }
      const refActual = grupo.length ? GruposSustitutos.referenciaRealDe(productoId) : null;
      // Por defecto, el producto que acabas de buscar: lo normal es marcar que
      // el de la orden ya esta cubierto por ese otro.
      const porDefecto = refActual || id;
      selRef.innerHTML = opciones
        .map(o => `<option value="${esc(o.id)}"${o.id === porDefecto ? ' selected' : ''}>${esc(o.nombre)}</option>`)
        .join('');
      confirm_.style.display = '';
      btnOk.disabled = false;
      pintarAviso();
      // Elegido el producto, lo que sigue es decidir a cual se le pide.
      setTimeout(() => selRef.focus(), 0);
    };

    const buscar = (q) => {
      hl = -1;
      if (!q.trim()) { results.innerHTML = ''; return; }
      const res = Buscador.porTexto(q, {
        sucursalId: ui.user.sucursal_id, limite: 20, minimo: 1, excluir: [productoId],
      });

      results.innerHTML = res.length
        ? res.map(p => `
            <div class="ord-search-result" data-sust-pick="${esc(p.id)}" data-nom="${esc(p.nombre)}">
              <span style="font-weight:600">${esc(p.nombre)}${GruposSustitutos.referenciaRealDe(p.id) === p.id
                ? ' <span style="font-size:10px;font-weight:700;background:#e0ecff;color:#1d4ed8;border-radius:4px;padding:1px 6px;margin-left:4px">REF</span>' : ''}</span>
              <span style="color:#607080;font-size:11px">Stock: ${fmtN(p.stock)}</span>
            </div>`).join('')
        : '<p style="color:#8090a0;padding:8px 0">Sin resultados.</p>';

      results.querySelectorAll('[data-sust-pick]').forEach(el =>
        el.addEventListener('click', () => {
          results.querySelectorAll('.ord-search-result')
                 .forEach(r => r.classList.toggle('highlighted', r === el));
          elegir(el.dataset.sustPick, el.dataset.nom);
        })
      );
    };

    const cerrar = () => { overlay.style.display = 'none'; };

    const guardar = () => {
      if (!elegido) return;
      const refId = selRef.value;
      // Si algun producto ya tenia OTRA referencia (o su grupo entero se va a mover), avisar antes
      // de pisarla: un producto nunca debe cambiar de referencia sin que el usuario lo sepa.
      // "Cancelar" mantiene la referencia actual y no escribe nada.
      const agrupar = () => GruposSustitutos.agruparConReferencia([productoId, elegido.id], refId);
      const pisan = GruposSustitutos.soloCambiosDeReferencia(GruposSustitutos.previsualizar(agrupar));
      if (pisan.length) {
        const lista = pisan.slice(0, 12).map(c => `• ${c.nombre}: de "${c.desde}" a "${c.hacia}"`).join('\n') +
          (pisan.length > 12 ? `\n… y ${pisan.length - 12} más` : '');
        if (!confirm(
          `Estos productos ya tenían otra referencia y van a cambiar:\n\n${lista}\n\n` +
          '¿Cambiar la referencia? (Cancelar mantiene la actual y no cambia nada.)'
        )) return;
      }
      agrupar();

      const stockGrupo = stockEfectivo(refId, ui.user.sucursal_id);
      const item = db().query(
        `SELECT stock_minimo FROM orden_compra_items WHERE id = ?`, [itemId]
      )[0] || {};
      const min = item.stock_minimo || 0;

      cerrar();

      // Sale de la orden si ya no es la referencia (el grupo se pide por ella)
      // o si el stock sumado del grupo ya cubre el minimo.
      const yaNoEsReferencia = refId !== productoId;
      const stockAlcanza     = stockGrupo - min > 0;

      if (yaNoEsReferencia || stockAlcanza) {
        eliminarItem(itemId);
        ui.focusedItemId = null;
        renderOrden();
        renderTabs();
        showToast(yaNoEsReferencia
          ? `Agrupado. La orden ahora le pide a ${elegido.nombre}`
          : 'Agrupado. Con el stock del grupo ya no hace falta pedirlo', 'success');
        return;
      }

      // Sigue haciendo falta: al menos que la fila muestre el stock real del grupo.
      db().run(`UPDATE orden_compra_items SET stock_actual = ? WHERE id = ?`,
               [stockGrupo, itemId]);
      marcarOrdenPendiente(ui.ordenActiva);
      renderOrden();
      showToast('Agrupado. Sigue haciendo falta pedirlo', 'success');
    };

    // Navegacion de la lista con el teclado, igual que el buscador de "Agregar
    // producto": las flechas mueven el resaltado y Enter elige.
    const resultados = () => results.querySelectorAll('[data-sust-pick]');
    const resaltar = (i) => {
      const els = resultados();
      hl = Math.max(-1, Math.min(i, els.length - 1));
      els.forEach((el, n) => el.classList.toggle('highlighted', n === hl));
      if (hl >= 0) els[hl].scrollIntoView({ block: 'nearest' });
    };

    overlay.style.display = 'flex';
    setTimeout(() => search.focus(), 60);

    search.oninput  = () => buscar(search.value);
    selRef.onchange = pintarAviso;
    btnOk.onclick   = guardar;
    ge('ord-sust-cancel').onclick = cerrar;
    ge('ord-sust-close').onclick  = cerrar;

    // Clic fuera del cuadro cierra, como en los demas dialogos de la pantalla.
    overlay.onclick = e => { if (e.target === overlay) cerrar(); };

    // Escape desde cualquier parte del dialogo, no solo desde el buscador: si
    // el foco estaba en la lista o en el selector, antes no habia forma de salir
    // con el teclado. stopPropagation para no disparar tambien el de la tabla.
    overlay.onkeydown = e => {
      if (e.key === 'Escape') { e.stopPropagation(); cerrar(); }
    };

    search.onkeydown = e => {
      const els = resultados();
      if (e.key === 'ArrowDown') { e.preventDefault(); if (els.length) resaltar(hl + 1); return; }
      if (e.key === 'ArrowUp')   { e.preventDefault(); resaltar(hl - 1); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (hl >= 0 && els[hl]) els[hl].click();
        else if (elegido) guardar();
      }
    };

    // Con el producto ya elegido, Enter sobre el selector confirma.
    selRef.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); guardar(); }
    };
  }

  /**
   * Cambia el proveedor de un producto desde la revision de una orden.
   *
   * Al confirmar pasan dos cosas: el producto queda asignado al proveedor
   * nuevo y sale de esta orden, que es de otro proveedor y por lo tanto ya no
   * le corresponde.
   */
  function openCambiarProvOverlay(itemId, productoId, productoNombre) {
    const overlay = ge('ord-cambiar-prov-overlay');
    const select   = ge('ord-cambprov-select');
    const aviso    = ge('ord-cambprov-aviso');
    const titulo   = ge('ord-cambprov-producto');
    if (!overlay || !select) return;

    const orden = getOrden(ui.ordenActiva);
    const provOrdenId = orden?.proveedor_id || null;

    const prod = db().query(
      `SELECT proveedor_principal_id, proveedor_alternativo_id FROM productos WHERE id = ?`,
      [productoId]
    )[0] || {};

    const proveedores = db().query(
      `SELECT id, razon_social FROM proveedores WHERE activo = 1
       ORDER BY razon_social COLLATE NOCASE ASC`
    ) || [];

    titulo.textContent = productoNombre || 'Producto';
    select.innerHTML =
      '<option value="">— Seleccionar proveedor —</option>' +
      proveedores
        .filter(p => p.id !== provOrdenId)   // el de esta orden es justamente el que no va
        .map(p => `<option value="${esc(p.id)}">${esc(p.razon_social)}</option>`)
        .join('');

    // Si el proveedor de esta orden figura como alternativo del producto, hay
    // que sacarlo tambien: la orden se arma con
    // (proveedor_principal_id = ? OR proveedor_alternativo_id = ?), asi que si
    // queda, el producto vuelve a aparecer en la proxima orden de este mismo
    // proveedor y el cambio no sirve de nada.
    const eraAlternativo = prod.proveedor_alternativo_id
      && prod.proveedor_alternativo_id === provOrdenId;

    aviso.innerHTML = 'El producto se quita de esta orden y queda asignado al proveedor elegido.'
      + (eraAlternativo
          ? '<br>También se lo va a quitar como proveedor alternativo, porque si no volvería a aparecer en la próxima orden.'
          : '');

    overlay.style.display = 'flex';
    setTimeout(() => select.focus(), 60);

    const cerrar = () => { overlay.style.display = 'none'; };

    const doSave = () => {
      const nuevoProv = select.value;
      if (!nuevoProv) { showToast('Elegí un proveedor', 'error'); return; }

      const ts = now();
      const campos = ['proveedor_principal_id = ?'];
      const vals   = [nuevoProv];
      if (eraAlternativo) { campos.push('proveedor_alternativo_id = NULL'); }
      campos.push("sync_status = 'pending'", 'updated_at = ?');
      vals.push(ts, productoId);

      db().run(`UPDATE productos SET ${campos.join(', ')} WHERE id = ?`, vals);

      // Sale de esta orden (eliminarItem ya marca la orden como pendiente)
      eliminarItem(itemId);

      cerrar();
      renderOrden();
      const nombreProv = proveedores.find(p => p.id === nuevoProv)?.razon_social || 'el nuevo proveedor';
      showToast(`Producto reasignado a ${nombreProv} y quitado de esta orden`, 'success');
    };

    ge('ord-cambprov-ok').onclick     = doSave;
    ge('ord-cambprov-cancel').onclick = cerrar;
    ge('ord-cambprov-close').onclick  = cerrar;
    select.onkeydown = e => {
      if (e.key === 'Enter')  doSave();
      if (e.key === 'Escape') cerrar();
    };
  }

  function openEditCantOverlay(itemId, cantActual, unidadActual) {
    const overlay = ge('ord-edit-cant-overlay');
    const inputCant   = ge('ord-editcant-cant');
    const selectUnidad = ge('ord-editcant-unidad');

    inputCant.value = cantActual != null ? cantActual : '';
    selectUnidad.value = unidadActual || 'unidad';
    overlay.style.display = 'flex';
    setTimeout(() => inputCant.focus(), 60);

    const doSave = () => {
      const cant   = parseFloat(inputCant.value);
      const unidad = selectUnidad.value;
      if (isNaN(cant) || cant < 0) { showToast('Ingresá una cantidad válida', 'error'); return; }
      db().run(
        `UPDATE orden_compra_items SET cantidad_final = ?, unidad_pedida = ? WHERE id = ?`,
        [cant, unidad, itemId]
      );
      marcarOrdenPendiente(ui.ordenActiva);
      overlay.style.display = 'none';
      renderOrden();
    };

    ge('ord-editcant-ok').onclick  = doSave;
    ge('ord-editcant-cancel').onclick = () => { overlay.style.display = 'none'; };
    inputCant.onkeydown = e => { if (e.key === 'Enter') doSave(); if (e.key === 'Escape') overlay.style.display = 'none'; };
  }

  function renderActionBtns(orden, editable) {
    const cont = ge('ord-action-btns');
    const btns = [];

    btns.push(`<button class="ord-btn-action" id="ord-btn-costo"
      title="Suma costo guardado × cantidad pedida de cada producto (sirve para el pedido mínimo del proveedor)">💲 Calcular costo del pedido</button>`);

    if (editable) {
      btns.push(`<button class="ord-btn-action ord-btn-save" id="ord-btn-guardar">✓ Guardar borrador</button>`);
    }
    if (orden.estado === 'borrador') {
      btns.push(`<button class="ord-btn-action ord-btn-revisar" id="ord-btn-revisar">Marcar revisada - F2</button>`);
    }
    if (orden.estado === 'revisada') {
      btns.push(`<button class="ord-btn-action ord-btn-confirmar" id="ord-btn-confirmar">Confirmar - F2</button>`);
    }
    if (orden.estado === 'confirmada') {
      btns.push(`<button class="ord-btn-action ord-btn-enviar" id="ord-btn-enviar">Enviar</button>`);
    }
    if (!editable) {
      btns.push(`<button class="ord-btn-action ord-btn-exportar" id="ord-btn-exportar">📷 Exportar imagen</button>`);
      btns.push(`<button class="ord-btn-action ord-btn-exportar-pdf" id="ord-btn-exportar-pdf"
        title="WhatsApp comprime cualquier imagen enviada como Foto — el PDF llega siempre sin pérdida de calidad">🖨 Exportar PDF</button>`);
    }

    cont.innerHTML = btns.join('');

    ge('ord-btn-costo')?.addEventListener('click', () => mostrarCostoPedido(orden));

    ge('ord-btn-guardar')?.addEventListener('click', () => {
      showToast('Orden guardada');
    });

    ge('ord-btn-revisar')?.addEventListener('click', () => {
      if (!confirm('¿Marcar esta orden como revisada?')) return;
      cambiarEstado(ui.ordenActiva, 'revisada');
      renderOrden();
      renderTabs();
      showToast('Orden marcada como revisada');
    });

    ge('ord-btn-confirmar')?.addEventListener('click', () => {
      if (!confirm('¿Confirmar esta orden? Quedará en solo lectura hasta el envío.')) return;
      cambiarEstado(ui.ordenActiva, 'confirmada');
      renderOrden();
      renderTabs();
      showToast('Orden confirmada');
    });

    ge('ord-btn-enviar')?.addEventListener('click', () => {
      if (!confirm('¿Marcar esta orden como enviada al proveedor?')) return;
      cambiarEstado(ui.ordenActiva, 'enviada');
      renderOrden();
      renderTabs();
      showToast('Orden enviada');
    });

    ge('ord-btn-exportar')?.addEventListener('click', () => exportarImagen(orden));
    ge('ord-btn-exportar-pdf')?.addEventListener('click', () => exportarPDF(orden));
  }

  // ── COSTO DEL PEDIDO ─────────────────────────────────────────────────────────

  /**
   * Costo de una línea: costo guardado del producto × lo que se pide. Si se pide por pack,
   * display, bulto o bolsa se multiplica por las unidades por paquete del producto; si falta
   * ese dato la línea cuenta como 1 unidad y se marca para que se vea.
   */
  function costoLineaPedido(it) {
    const cant = Number(it.cantidad_final != null ? it.cantidad_final : it.cantidad_sugerida) || 0;
    if (!it.producto_id) return { cant, costo: null, motivo: 'no está en el catálogo' };
    const unitario = Number(it.prod_costo) || 0;
    if (unitario <= 0) return { cant, costo: null, motivo: 'sin costo guardado' };
    const unidad = it.unidad_pedida || it.prod_pedido_unidad || 'unidad';
    const porPaquete = !['unidad', 'kg'].includes(unidad);
    const upp = Number(it.prod_pedido_upp) || 0;
    const factor = porPaquete && upp > 0 ? upp : 1;
    return {
      cant, unitario, factor, unidad,
      costo: cant * factor * unitario,
      aviso: porPaquete && !(upp > 0) ? 'sin unidades por paquete: se contó como unidades' : '',
    };
  }

  function mostrarCostoPedido(orden) {
    const lineas = orden.items
      .map(it => ({ it, ...costoLineaPedido(it) }))
      .filter(l => l.cant > 0);
    const total = lineas.reduce((s, l) => s + (l.costo || 0), 0);
    const sinCosto = lineas.filter(l => l.costo == null);

    document.getElementById('ord-costo-overlay')?.remove();
    const overlay = document.createElement('div');
    overlay.id = 'ord-costo-overlay';
    overlay.className = 'ord-overlay';
    overlay.style.display = 'flex';
    overlay.innerHTML = `
      <div class="ord-editcant-box" style="max-width:640px;width:95%">
        <div class="ord-overlay-header">
          <span>Costo del pedido</span>
          <button class="ord-overlay-close" id="ord-costo-close" aria-label="Cerrar" title="Cerrar">×</button>
        </div>
        <div class="ord-editcant-body" style="max-height:60vh;overflow-y:auto">
          <div style="font-size:1.6em;font-weight:700" id="ord-costo-total">${fmt$(total)}</div>
          <div style="color:#607080;font-size:12px;margin-bottom:10px">
            ${lineas.length} producto${lineas.length === 1 ? '' : 's'} con cantidad · a costo guardado, sin IVA ni descuentos
          </div>
          ${sinCosto.length ? `<div style="background:#fff7e0;border:1px solid #f0d78a;border-radius:6px;padding:8px;margin-bottom:10px;font-size:13px">
            ⚠ ${sinCosto.length} producto${sinCosto.length === 1 ? '' : 's'} no suma${sinCosto.length === 1 ? '' : 'n'} (${[...new Set(sinCosto.map(l => l.motivo))].join(' / ')}): el total real es mayor.</div>` : ''}
          <table class="inf-table" style="width:100%;font-size:13px">
            <thead><tr><th style="text-align:left">Producto</th><th class="num">Cant.</th><th class="num">Costo</th><th class="num">Subtotal</th></tr></thead>
            <tbody>
              ${lineas.map(l => `<tr>
                <td>${nombreItem(l.it)}${l.aviso ? `<div style="color:#b45309;font-size:11px">${esc(l.aviso)}</div>` : ''}</td>
                <td class="num">${fmtN(l.cant)}${l.factor > 1 ? ` × ${fmtN(l.factor)}` : ''}</td>
                <td class="num">${l.costo == null ? '—' : fmt$(l.unitario)}</td>
                <td class="num">${l.costo == null ? `<span style="color:#b45309">${esc(l.motivo)}</span>` : fmt$(l.costo)}</td>
              </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="ord-overlay-footer">
          <button class="ord-btn-action ord-btn-confirmar" id="ord-costo-ok">Cerrar</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); } };
    const cerrar = () => { document.removeEventListener('keydown', onKey, true); overlay.remove(); };
    document.addEventListener('keydown', onKey, true);
    overlay.querySelector('#ord-costo-close').onclick = cerrar;
    overlay.querySelector('#ord-costo-ok').onclick = cerrar;
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) cerrar(); });
    overlay.querySelector('#ord-costo-ok').focus();
  }

  // ── EXPORTAR IMAGEN / PDF ────────────────────────────────────────────────────

  /**
   * Tabla (Cód. prov./)Descripción/Pedido(/Notas) compartida entre "Exportar imagen"
   * (html2canvas, termina en un PNG) y "Exportar PDF" (impresión nativa del
   * navegador). Se factoriza para que ambos exports muestren siempre lo mismo.
   *
   * La columna Notas solo se agrega si algún item de la orden tiene una nota
   * cargada — si ninguno tiene, ocupaba espacio mostrando "—" en todas las
   * filas para nada. Con "Cód. prov." (el código interno del proveedor, para
   * que arme el pedido con sus propios códigos) pasa lo mismo.
   */
  function construirTablaOrdenHtml(orden) {
    const conNotas = orden.items.some(it => (it.notas || '').trim());
    const conCodigo = orden.items.some(it => String(it.codigo_proveedor || '').trim());
    const thCodigo = conCodigo ? `
            <th style="
              padding: 9px 12px; text-align: left; color: #fff;
              font-weight: 700; font-size: 12px; text-transform: uppercase;
              letter-spacing: 0.04em; border: 1px solid #1a2e4a;
            ">Cód. prov.</th>` : '';
    const thNotas = conNotas ? `
            <th style="
              padding: 9px 12px; text-align: left; color: #fff;
              font-weight: 700; font-size: 12px; text-transform: uppercase;
              letter-spacing: 0.04em; border: 1px solid #1a2e4a;
            ">Notas</th>` : '';
    return `
      <table style="
        width: auto; border-collapse: collapse;
        font-size: 13px; color: #000; white-space: nowrap;
      ">
        <thead>
          <tr style="background: #1a2e4a;">${thCodigo}
            <th style="
              padding: 9px 12px; text-align: left; color: #fff;
              font-weight: 700; font-size: 12px; text-transform: uppercase;
              letter-spacing: 0.04em; border: 1px solid #1a2e4a;
            ">Descripción</th>
            <th style="
              padding: 9px 12px; text-align: right; color: #fff;
              font-weight: 700; font-size: 12px; text-transform: uppercase;
              letter-spacing: 0.04em; border: 1px solid #1a2e4a;
            ">Pedido</th>${thNotas}
          </tr>
        </thead>
        <tbody>
          ${orden.items.map((it, i) => {
            const cantFinal = it.cantidad_final != null ? it.cantidad_final : it.cantidad_sugerida;
            const unidad    = it.unidad_pedida || it.prod_pedido_unidad || 'unidad';
            const bg = i % 2 === 0 ? '#fff' : '#f4f6f9';
            const tdNotas = conNotas
              ? `<td style="padding: 8px 12px; border: 1px solid #d0d7e3; color: #000;">${esc(it.notas || '—')}</td>`
              : '';
            const tdCodigo = conCodigo
              ? `<td style="padding: 8px 12px; border: 1px solid #d0d7e3; color: #000;">${esc(String(it.codigo_proveedor || '').trim() || '—')}</td>`
              : '';
            return `<tr style="background:${bg}">${tdCodigo}
              <td style="padding: 8px 12px; border: 1px solid #d0d7e3; color: #000;">${nombreItem(it)}</td>
              <td style="padding: 8px 12px; border: 1px solid #d0d7e3; color: #000; text-align: right; font-weight: 600;">${esc(labelApedir(cantFinal, unidad))}</td>${tdNotas}
            </tr>`;
          }).join('')}
        </tbody>
      </table>`;
  }

  /**
   * Genera un PDF real (vector, no una imagen rasterizada) vía el diálogo de
   * impresión nativo del navegador — sin depender de ninguna librería externa
   * (jsPDF, etc.), mismo patrón que ya usa `etiquetas.js` para imprimir
   * etiquetas: arma un HTML standalone, lo abre en una pestaña nueva vía Blob
   * URL, y dispara window.print() solo. El usuario elige "Guardar como PDF"
   * en ese diálogo.
   *
   * Por qué esto existe además de "Exportar imagen": WhatsApp recomprime
   * cualquier imagen que se envíe como "Foto" (JPEG con pérdida, y la achica)
   * — eso pasa siempre, no depende de la resolución de origen. Un PDF, en
   * cambio, WhatsApp lo manda siempre como documento (nunca por la vía de
   * "foto"), así que llega sin ninguna pérdida de calidad — y al ser texto
   * vectorial, ni siquiera hay una imagen de por medio que perder.
   */
  function exportarPDF(orden) {
    const fecha = (orden.fecha_creacion || '').slice(0, 10);
    const prov  = orden.proveedor_nombre || '—';

    const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>Orden ${esc(prov)} ${esc(fecha)}</title>
<style>
  @page { margin: 14mm; }
  body { font-family: Arial, sans-serif; margin: 0; padding: 0; }
  .ord-pdf-titulo { font-size: 20px; font-weight: 800; color: #000; margin-bottom: 4px; }
  .ord-pdf-fecha { font-size: 13px; color: #444; margin-bottom: 16px; }
</style>
</head>
<body>
  <div class="ord-pdf-titulo">${esc(prov)}</div>
  <div class="ord-pdf-fecha">${esc(fecha)}</div>
  ${construirTablaOrdenHtml(orden)}
  <script>window.onload = () => setTimeout(() => window.print(), 300);<\/script>
</body>
</html>`;

    const blob = new Blob([html], { type: 'text/html' });
    const url = URL.createObjectURL(blob);
    const win = window.open(url, '_blank');
    if (!win) {
      showToast('El navegador bloqueó la ventana emergente. Permití los popups e intentá de nuevo.', 'error');
      return;
    }
    setTimeout(() => URL.revokeObjectURL(url), 15000);
  }

  async function exportarImagen(orden) {
    if (!window.html2canvas) {
      showToast('html2canvas no disponible', 'error');
      return;
    }

    const btn = ge('ord-btn-exportar');
    btn.disabled = true;
    btn.textContent = 'Generando…';

    try {
      const fecha = (orden.fecha_creacion || '').slice(0, 10);
      const prov  = orden.proveedor_nombre || '—';

      const html = `
        <div id="ord-export-wrap" style="
          font-family: Arial, sans-serif;
          background: #fff;
          padding: 24px 28px;
          display: inline-block;
          box-sizing: border-box;
        ">
          <div style="margin-bottom: 16px;">
            <div style="font-size: 20px; font-weight: 800; color: #000; margin-bottom: 4px;">${esc(prov)}</div>
            <div style="font-size: 13px; color: #444;">${fecha}</div>
          </div>
          ${construirTablaOrdenHtml(orden)}
        </div>`;

      // Insertar en DOM oculto, capturar, eliminar
      const container = document.createElement('div');
      container.style.cssText = 'position:fixed;left:-9999px;top:0;z-index:-1';
      container.innerHTML = html;
      document.body.appendChild(container);
      const target = container.querySelector('#ord-export-wrap');

      const canvas = await window.html2canvas(target, {
        backgroundColor: '#ffffff',
        // scale:2 quedaba borroso al reenviar la imagen por WhatsApp (recomprime
        // agresivo en imagenes chicas) o al hacer zoom para leerla. scale:3 la
        // deja bastante mas nitida a costa de un archivo un poco mas pesado.
        scale: 3,
        useCORS: true,
        logging: false,
      });

      document.body.removeChild(container);

      const provFile = prov.replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ ]/g, '').trim().replace(/\s+/g, '_');
      const filename = `orden_${provFile}_${fecha}.png`;

      canvas.toBlob(blob => {
        const url = URL.createObjectURL(blob);
        const a   = document.createElement('a');
        a.href     = url;
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }, 'image/png');

      showToast('Imagen exportada');
    } catch (e) {
      console.error('exportarImagen:', e);
      showToast('Error al exportar imagen', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '📷 Exportar imagen';
    }
  }

  // ── TECLADO ──────────────────────────────────────────────────────────────────

  function setupKeyboard() {
    teardownKeyboard();
    ui.kbHandler = (e) => {
      // Navegación de tabs (siempre activa)
      if (e.ctrlKey) {
        if (e.key === 'PageDown') { e.preventDefault(); moveTab(1); }
        if (e.key === 'PageUp')   { e.preventDefault(); moveTab(-1); }
        return;
      }

      if (ui.view !== 'orden') return;

      // F2 → Marcar revisada (funciona desde cualquier lugar en la vista de orden)
      if (e.key === 'F2') {
        e.preventDefault();
        ge('ord-btn-revisar')?.click();
        ge('ord-btn-confirmar')?.click();
        return;
      }

      // Si hay overlays abiertos, no interceptar más teclas (cada overlay maneja las suyas)
      const overlayAbierto = ['ord-edit-cant-overlay', 'ord-agregar-overlay',
                              'ord-cambiar-prov-overlay', 'ord-sustituto-overlay',
                              'ord-pausa-overlay', 'ord-grupo-overlay']
        .some(id => ge(id)?.style.display === 'flex');
      if (overlayAbierto) return;

      const tag     = document.activeElement?.tagName?.toLowerCase();
      const inInput = tag === 'input' || tag === 'select' || tag === 'textarea';

      // dedup defensivo: si por lo que sea el mismo item vuelve a aparecer dos
      // veces en la tabla (ver el fix de fan-out en getOrden), un id repetido
      // en este array hacia que indexOf() devolviera siempre la primera
      // ocurrencia y la navegacion quedara trabada en ese par para siempre.
      const getItemIds = () =>
        [...new Set(
          Array.from(ge('ord-items-tbody')?.querySelectorAll('tr[data-item-id]') || [])
            .map(r => r.dataset.itemId)
        )];

      // ArrowDown / ArrowUp — navegar filas (solo si no estamos dentro de un input)
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !inInput) {
        e.preventDefault();
        const ids = getItemIds();
        if (!ids.length) return;
        const idx  = ids.indexOf(ui.focusedItemId);
        const next = e.key === 'ArrowDown'
          ? Math.min(ids.length - 1, idx === -1 ? 0 : idx + 1)
          : Math.max(0, idx === -1 ? 0 : idx - 1);
        cerrarPanelFila();
        setRowFocus(ids[next]);
        return;
      }

      // → abre el panel de acciones de la fila; ← / Esc lo cierran
      if (e.key === 'ArrowRight' && !inInput && ui.focusedItemId && !ui.panelAbierto) {
        e.preventDefault();
        abrirPanelFila();
        return;
      }
      if ((e.key === 'ArrowLeft' || e.key === 'Escape') && !inInput && ui.panelAbierto) {
        e.preventDefault();
        cerrarPanelFila();
        return;
      }

      // Enter — abrir overlay de editar cantidad para la fila seleccionada
      if (e.key === 'Enter' && !inInput && ui.focusedItemId) {
        e.preventDefault();
        cerrarPanelFila();
        const row = ge('ord-items-tbody')?.querySelector(`tr[data-item-id="${ui.focusedItemId}"]`);
        row?.querySelector('[data-edit-cant]')?.click();
        return;
      }

      // Supr — eliminar fila seleccionada
      if (e.key === 'Delete' && !inInput && ui.focusedItemId) {
        e.preventDefault();
        cerrarPanelFila();
        quitarItemConConfirm(ui.focusedItemId);
        return;
      }

      // Con el panel abierto, las letras ejecutan la accion. Va antes del bloque
      // de Notas a proposito: si no, la "P" se escribiria en el campo.
      if (ui.panelAbierto && !inInput && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const acc = PANEL_ACCIONES.find(a => a.key === e.key.toUpperCase());
        if (acc) {
          e.preventDefault();
          ejecutarAccionPanel(acc.accion);
          return;
        }
      }

      // Carácter imprimible → focus al campo Notas de la fila seleccionada
      if (!inInput && ui.focusedItemId && e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) {
        const row = ge('ord-items-tbody')?.querySelector(`tr[data-item-id="${ui.focusedItemId}"]`);
        const notasInput = row?.querySelector('.ord-cell-input-text');
        if (notasInput) {
          e.preventDefault();
          notasInput.focus();
          notasInput.value += e.key;
          notasInput.setSelectionRange(notasInput.value.length, notasInput.value.length);
        }
        return;
      }
    };
    document.addEventListener('keydown', ui.kbHandler);
  }

  function teardownKeyboard() {
    if (ui.kbHandler) {
      document.removeEventListener('keydown', ui.kbHandler);
      ui.kbHandler = null;
    }
  }

  function moveTab(delta) {
    const idx = ui.tabOrdenIds.indexOf(ui.ordenActiva);
    if (idx === -1) return;
    const next = Math.max(0, Math.min(ui.tabOrdenIds.length - 1, idx + delta));
    if (next === idx) return;
    ui.ordenActiva = ui.tabOrdenIds[next];
    renderTabs();
    renderOrden();
  }

  // ── MODAL: GENERAR ÓRDENES ───────────────────────────────────────────────────

  function openGenerarModal() {
    const sucId = ui.user.sucursal_id;
    const todayWd = (new Date().getDay() + 6) % 7; // 0=Lun…6=Dom

    const proveedores = db().query(`
      SELECT p.id, p.razon_social, p.order_day,
        EXISTS(
          SELECT 1 FROM ordenes_compra oc
          WHERE oc.proveedor_id = p.id AND oc.sucursal_id = ?
            AND oc.estado IN ('borrador','revisada','confirmada','enviada')
            AND date(oc.fecha_creacion) = date('now')
        ) AS tiene_orden_hoy
      FROM proveedores p
      WHERE p.activo = 1
      ORDER BY p.razon_social
    `, [sucId]);

    const body = ge('ord-generar-body');
    const todosRowHtml = `
      <label class="ord-generar-todos-row">
        <input type="checkbox" id="ord-generar-todos">
        <span>
          <strong>Traer todos los productos del proveedor</strong><br>
          <span class="ord-generar-todos-hint">Incluye también los que ya tienen stock suficiente (sugeridos en 0) y los pausados, para revisar ventas, vencimientos y stock de todo su catálogo. Si no se marca, solo trae lo que necesita reposición, como siempre.</span>
        </span>
      </label>`;

    if (!proveedores.length) {
      body.innerHTML = '<p style="color:#8090a0;text-align:center;padding:20px 0">No hay proveedores activos.</p>';
    } else {
      body.innerHTML = todosRowHtml + proveedores.map(p => {
        const esHoy = p.order_day === todayWd && !p.tiene_orden_hoy;
        const dayLabel = p.order_day != null ? DIAS_SEMANA[p.order_day] : '';
        return `<label class="ord-prov-item${esHoy ? ' today' : ''}">
          <input type="checkbox" class="ord-prov-check" value="${esc(p.id)}" ${esHoy ? 'checked' : ''}>
          <span class="ord-prov-name">${esc(p.razon_social)}</span>
          ${dayLabel ? `<span class="ord-prov-day">📅 ${dayLabel}</span>` : ''}
          ${p.tiene_orden_hoy ? '<span style="font-size:11px;color:#607080">Ya tiene orden hoy</span>' : ''}
        </label>`;
      }).join('');
    }

    ge('ord-generar-overlay').style.display = 'flex';
  }

  function ejecutarGenerar() {
    const checks = ge('ord-generar-body').querySelectorAll('input.ord-prov-check:checked');
    const ids = [...checks].map(c => c.value);
    if (!ids.length) { showToast('Seleccioná al menos un proveedor', 'error'); return; }

    const todosLosProductos = ge('ord-generar-todos')?.checked || false;
    const sucId = ui.user.sucursal_id;
    const nuevasIds = [];
    const msgs = [];

    for (const provId of ids) {
      const res = generarOrdenCompra(provId, sucId, { todosLosProductos });
      if (!res.success) {
        msgs.push(`Error: ${res.message}`);
      } else if (!res.ordenId) {
        msgs.push(res.message);
      } else {
        nuevasIds.push(res.ordenId);
      }
    }

    ge('ord-generar-overlay').style.display = 'none';

    if (msgs.length) showToast(msgs.join(' | '), 'info');

    if (nuevasIds.length) {
      showToast(`${nuevasIds.length} orden(es) generada(s)`);
      // Abrir la primera orden generada (el resto queda en tabs)
      abrirOrden(nuevasIds[0]);
    }
  }

  // ── MODAL: AGREGAR PRODUCTO ───────────────────────────────────────────────────

  function openAgregarModal() {
    agHlIdx = -1;
    ge('ord-agregar-search').value = '';
    ge('ord-agregar-results').innerHTML = '';
    ge('ord-agregar-overlay').style.display = 'flex';
    setTimeout(() => ge('ord-agregar-search')?.focus(), 80);
  }

  function buscarProductosAgregar(q) {
    agHlIdx = -1;
    const texto = q.trim();
    if (!texto) { ge('ord-agregar-results').innerHTML = ''; return; }
    const res = Buscador.porTexto(q, { sucursalId: ui.user.sucursal_id, limite: 20, minimo: 1 });

    const resultsHtml = res.length
      ? res.map(p => `
          <div class="ord-search-result" data-add-prod="${esc(p.id)}">
            <span style="font-weight:600">${esc(p.nombre)}</span>
            <span style="color:#607080;font-size:11px">Stock: ${fmtN(p.stock)}</span>
          </div>`).join('')
      : '<p style="color:#8090a0;padding:8px 0">Sin resultados en el catálogo.</p>';

    // Para pedir una novedad que el proveedor ofrece pero que todavía no
    // está cargada como producto — ver agregarItemLibre. Siempre visible con
    // texto tipeado, no solo cuando no hay resultados: puede que el usuario
    // ya sepa que es nuevo y no quiera ni buscar.
    const libreHtml = `
      <div class="ord-search-result ord-search-result-libre" data-add-libre="1">
        <span>+ Agregar “${esc(texto)}” como producto nuevo</span>
        <span style="color:#607080;font-size:11px">No está en el catálogo</span>
      </div>`;

    ge('ord-agregar-results').innerHTML = resultsHtml + libreHtml;

    ge('ord-agregar-results').querySelectorAll('[data-add-prod]').forEach(el =>
      el.addEventListener('click', () => {
        const ok = agregarItem(ui.ordenActiva, el.dataset.addProd, ui.user.sucursal_id);
        ge('ord-agregar-overlay').style.display = 'none';
        if (ok) { renderOrden(); renderTabs(); showToast('Producto agregado'); }
        else showToast('Error al agregar producto', 'error');
      })
    );

    ge('ord-agregar-results').querySelector('[data-add-libre]')?.addEventListener('click', () => {
      const ok = agregarItemLibre(ui.ordenActiva, texto);
      ge('ord-agregar-overlay').style.display = 'none';
      if (ok) { renderOrden(); renderTabs(); showToast('Producto agregado como novedad (fuera de catálogo)'); }
      else showToast('Error al agregar producto', 'error');
    });
  }

  // ── INIT ─────────────────────────────────────────────────────────────────────

  function init() {
    ui.user = window.SGA_Auth.getCurrentUser();

    // ── Botones header
    ge('ord-btn-back')?.addEventListener('click', showLista);
    ge('ord-btn-generar')?.addEventListener('click', openGenerarModal);

    // ── Filtros lista
    ge('ord-view-lista')?.querySelectorAll('[data-filter]').forEach(btn =>
      btn.addEventListener('click', () => {
        ui.filtroLista = btn.dataset.filter;
        ge('ord-view-lista').querySelectorAll('[data-filter]').forEach(b =>
          b.classList.toggle('active', b === btn)
        );
        renderLista();
      })
    );

    // ── Modal generar
    const closeGenerar = () => ge('ord-generar-overlay').style.display = 'none';
    ge('ord-generar-close')?.addEventListener('click', closeGenerar);
    ge('ord-generar-cancel')?.addEventListener('click', closeGenerar);
    ge('ord-generar-overlay')?.addEventListener('click', e => {
      if (e.target === ge('ord-generar-overlay')) closeGenerar();
    });
    ge('ord-generar-ok')?.addEventListener('click', ejecutarGenerar);

    // ── Modal agregar producto
    const closeAgregar = () => ge('ord-agregar-overlay').style.display = 'none';
    ge('ord-agregar-close')?.addEventListener('click', closeAgregar);
    ge('ord-agregar-overlay')?.addEventListener('click', e => {
      if (e.target === ge('ord-agregar-overlay')) closeAgregar();
    });
    ge('ord-agregar-search')?.addEventListener('input', e =>
      buscarProductosAgregar(e.target.value)
    );
    ge('ord-agregar-search')?.addEventListener('keydown', e => {
      const items = ge('ord-agregar-results')?.querySelectorAll('[data-add-prod], [data-add-libre]') || [];
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!items.length) return;
        agHlIdx = Math.min(agHlIdx + 1, items.length - 1);
        items.forEach((el, i) => el.classList.toggle('highlighted', i === agHlIdx));
        items[agHlIdx]?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        agHlIdx = Math.max(agHlIdx - 1, -1);
        items.forEach((el, i) => el.classList.toggle('highlighted', i === agHlIdx));
        items[agHlIdx]?.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        if (agHlIdx >= 0 && items[agHlIdx]) { items[agHlIdx].click(); agHlIdx = -1; }
        return;
      }
      if (e.key === 'Escape') {
        ge('ord-agregar-overlay').style.display = 'none';
        agHlIdx = -1;
        e.stopPropagation();
      }
    });
    ge('ord-btn-add-item')?.addEventListener('click', openAgregarModal);

    // ── Overlay editar cantidad
    ge('ord-editcant-close')?.addEventListener('click', () => {
      ge('ord-edit-cant-overlay').style.display = 'none';
    });
    ge('ord-edit-cant-overlay')?.addEventListener('click', e => {
      if (e.target === ge('ord-edit-cant-overlay')) ge('ord-edit-cant-overlay').style.display = 'none';
    });

    // ── Vista inicial
    showLista();
  }

  return {
    init,
    // Igual que en compras_v2: la limpieza estaba escrita pero sin exportar.
    destroy: teardownKeyboard,
    // Data API — accesible desde otros módulos si se necesita
    generarOrdenCompra,
    getOrdenes,
    getOrden,
    cambiarEstado,
    guardarItem,
    eliminarItem,
    agregarItem,
    agregarItemLibre,
    stockEfectivo,
  };
})();

window.SGA_Ordenes = Ordenes;
export default Ordenes;
