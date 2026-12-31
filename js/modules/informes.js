/**
 * informes.js — Reports Module
 */

import GruposSustitutos from './grupos_sustitutos.js';
import { analizarQuiebres, cierresDeDias, inicioHistorial, leerMovimiento } from './quiebres.js';
import Buscador from './buscador_productos.js?v=4';
// Import estatico (no window.SGA_Familia), igual que compras_v2.js/editor-producto.js/
// operaciones_stock.js: el wizard de familia se abre tambien desde "Precios y Etiquetas".
import Familia from './familia.js';
import RevisionPrecios from './revision_precios_import.js?v=1';
import TablaFiltros from './tabla_filtros.js?v=1';
import PreciosRef from './precios_referencia.js?v=2';
// Unica via de impresion de etiquetas (marca "ultima impresion"): la usa "Bajas de Precio".
import Etiquetas from './etiquetas.js';
import CodigosProveedor from './codigos_proveedor.js';
import * as ControlStockInforme from './control_stock_informe.js?v=3';
import Impresion from './impresion.js';

const Informes = (() => {
  'use strict';

  const REPORTES = [
    { id: 'ventas_producto',    label: 'Ventas por Producto' },
    { id: 'analitica_producto', label: 'Análisis de Productos' },
    { id: 'ventas_transaccion', label: 'Ventas por Transacción' },
    { id: 'ventas_lineas',      label: 'Ventas por línea de ticket' },
    { id: 'compras_proveedor',  label: 'Compras a Proveedores' },
    { id: 'iva_cobros',         label: 'Cobros por medio e IVA ventas vs compras' },
    { id: 'quiebres_stock',     label: 'Quiebres de Stock' },
    { id: 'control_stock',      label: 'Controles de Stock' },
    { id: 'ventas_vendedor',    label: 'Ventas por Vendedor' },
    { id: 'aging_cc',           label: 'Aging Cuenta Corriente' },
    { id: 'resumen_diario',     label: 'Resumen Diario de Caja' },
    { id: 'stock_muerto',       label: 'Stock sin Movimiento' },
    { id: 'salidas_stock',      label: 'Salidas de Stock (no venta)' },
    { id: 'sustitutos_grupos',  label: 'Grupos de Sustitutos' },
    { id: 'precios_etiquetas',  label: 'Precios y Etiquetas' },
    { id: 'bajas_precio',       label: 'Bajas de Precio (etiquetas de oferta)' },
    { id: 'accesos_usuarios',   label: 'Accesos de Usuarios' },
    { id: 'codigos_proveedor',  label: 'Códigos de Proveedor' },
  ];

  // can_informes (ruta) es el acceso a la SECCIÓN; cada id de REPORTES tiene
  // además su propio permiso 'can_informes_<id>' (ver auth.js) — el admin
  // (rol='admin') siempre puede todo via SGA_Permisos.can(). Pedido explícito
  // del usuario (21/10/2026): poder elegir qué informes ve cada usuario.
  const reportesPermitidos = () =>
    REPORTES.filter(r => window.SGA_Permisos?.can('can_informes_' + r.id));

  const TIPO_SALIDA_LABEL = {
    consumo:     'Consumo Interno',
    rotura:      'Rotura',
    vencimiento: 'Vencimiento',
    ajuste:      'Ajuste de stock',
  };

  // A qué tipo pertenece cada motivo de consumo_interno. Cada camino lo escribe distinto: las
  // pantallas de Operaciones de Stock ('rotura', 'ajuste', 'uso_interno'…) y lo que se aprueba en
  // Aprobaciones Pendientes ('Rotura', 'Consumo', 'Devolución — …'). Lo que no figura es consumo.
  const MOTIVOS_POR_TIPO = {
    rotura:      ['rotura', 'Rotura', 'Devolución — producto defectuoso'],
    vencimiento: ['vencimiento', 'Devolución — producto vencido'],
    ajuste:      ['ajuste', 'ajuste_negativo', 'Ajuste de stock'],
  };
  const SQL_TIPO_SALIDA = `CASE ${Object.entries(MOTIVOS_POR_TIPO)
    .map(([tipo, motivos]) => `WHEN ci.motivo IN (${motivos.map(m => `'${m}'`).join(',')}) THEN '${tipo}'`)
    .join(' ')} ELSE 'consumo' END`;

  // consumo_interno.motivo tal como lo guarda cada pantalla (lo que no esté acá se muestra tal cual)
  const MOTIVO_SALIDA_LABEL = {
    uso_interno: 'Consumo',
    muestra:     'Muestra / degustación',
    limpieza:    'Limpieza y mantenimiento',
    otro:        'Otro',
    rotura:      'Rotura',
    vencimiento: 'Vencimiento',
    ajuste:      'Ajuste de stock',
    ajuste_negativo: 'Ajuste de stock',
  };

  const MEDIO_LABEL = {
    efectivo: 'Efectivo', mercadopago: 'MP', tarjeta: 'Tarjeta',
    transferencia: 'Transf.', cuenta_corriente: 'Cta.Cte.',
  };

  const state = {
    reporte: 'ventas_producto',
    desde: '',
    hasta: '',
    sucursalId: null,
    pe: { filtros: {}, orden: null, rapido: { atrasados: false, nunca: false }, vista: null },
    user: null,
    data: null,
    diasSinMovimiento: 90,
    diasSinModificarPrecio: 90, // 0 = todos los productos (sin filtrar)
    ventasDiasPrecio: 90,       // "Precios y Etiquetas": ventana (en días) de la columna "Cant. vendida"
    soloConStockPrecio: false,  // "Precios y Etiquetas": ocultar productos sin stock
    tipoSalida: 'todos', // 'todos' | 'consumo' | 'rotura' | 'vencimiento' | 'ajuste'
    motivoSalida: '',    // segundo filtro: nombre del motivo ('' = todos), sirve con o sin persona
    sustMostrarSinGrupo: false, // informe "Grupos de Sustitutos": filtro de productos sin grupo
    sustFiltroTexto: '', // informe "Grupos de Sustitutos": filtro por nombre/código
    mobilePeriod: 'mes', // 'hoy' | 'semana' | 'mes' | 'elegir-mes' — solo Admin-POS mobile
    bajasFormato: 'promo',  // "Bajas de Precio": formato de etiqueta a imprimir ('promo' | 'normal')
    bajasSoloStock: false,
    quiebresOcultarPausados: false, // "Quiebres de Stock": no mostrar los de reposición pausada
    quiebresInfo: null,             // desde cuándo hay historial de movimientos
    controlTanda: '',               // "Controles de Stock": '' = todas las tandas del período
  };

  const ge  = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const fmtPeso = (n) => window.SGA_Utils.formatCurrency(n);
  const fmtNum  = (n, d = 0) => Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: d, maximumFractionDigits: d });

  // ── DATE HELPERS ──────────────────────────────────────────────────────────────

  function defaultDesde() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
  }

  function defaultHasta() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  }

  function addOneDay(dateStr) {
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() + 1);
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  }

  // Local midnight → UTC ISO string for correct date-boundary filtering
  function toUTC(dateStr) {
    return new Date(dateStr + 'T00:00:00').toISOString();
  }

  function fmtFechaCorta(isoStr) {
    if (!isoStr) return '—';
    const [y, m, d] = isoStr.slice(0, 10).split('-');
    return `${d}/${m}/${y}`;
  }

  function fmtPeriodo() {
    return `${fmtFechaCorta(state.desde)} al ${fmtFechaCorta(state.hasta)}`;
  }

  function daysSince(isoStr) {
    if (!isoStr) return null;
    return Math.floor((Date.now() - new Date(isoStr).getTime()) / 86400000);
  }

  // ── QUERIES ───────────────────────────────────────────────────────────────────

  function queryVentasProducto() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const sid   = state.sucursalId;
    return window.SGA_DB.query(`
      SELECT
        p.id,
        COALESCE((SELECT codigo FROM codigos_barras
                  WHERE producto_id = p.id AND es_principal = 1 LIMIT 1), '') AS codigo,
        p.nombre,
        COALESCE(cat.nombre, '') AS categoria,
        COALESCE(pr.razon_social, '') AS proveedor,
        p.costo AS costo_actual,
        p.precio_venta AS precio_actual,
        COALESCE(s.cantidad, 0) AS stock_actual,
        p.stock_minimo,
        SUM(vi.cantidad) AS cant_vendida,
        SUM(vi.cantidad * vi.costo_unitario) AS costo_total,
        SUM(vi.subtotal) AS venta_total,
        SUM(vi.subtotal) - SUM(vi.cantidad * vi.costo_unitario) AS utilidad,
        CASE WHEN SUM(vi.subtotal) > 0
          THEN ROUND((SUM(vi.subtotal) - SUM(vi.cantidad * vi.costo_unitario)) * 100.0 / SUM(vi.subtotal), 1)
          ELSE 0
        END AS margen_pct
      FROM venta_items vi
      JOIN ventas v ON vi.venta_id = v.id
        AND v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      JOIN productos p ON vi.producto_id = p.id
      LEFT JOIN categorias cat ON p.categoria_id = cat.id
      LEFT JOIN proveedores pr ON p.proveedor_principal_id = pr.id
      LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?
      GROUP BY p.id
      ORDER BY venta_total DESC
    `, [sid, desde, hasta, sid]);
  }

  // ── REPORT: Ventas por línea de ticket (23/12/2026) ───────────────────────────
  // Una fila por producto vendido en cada ticket: para ver qué se lleva junto (análisis de canasta:
  // complementarios, reposición, promociones). El N° de venta es el mismo '#' + últimos 6 del id de
  // "Ventas por Transacción", así se pueden cruzar los dos Excel.
  const LIMITE_FILAS_PANTALLA = 500;

  function queryVentasLineas() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const sid   = state.sucursalId;
    return window.SGA_DB.query(`
      SELECT
        v.id AS venta_id,
        v.fecha,
        COALESCE(u.nombre, 'Sistema') AS vendedor,
        COALESCE(c.nombre || ' ' || c.apellido, '') AS cliente,
        COALESCE((SELECT codigo FROM codigos_barras
                  WHERE producto_id = p.id AND es_principal = 1 LIMIT 1), '') AS codigo,
        COALESCE(p.nombre, '(producto eliminado)') AS producto,
        COALESCE(cat.nombre, '') AS categoria,
        vi.cantidad,
        vi.precio_unitario,
        COALESCE(vi.descuento_item, 0) AS descuento_item,
        vi.subtotal,
        vi.costo_unitario
      FROM venta_items vi
      JOIN ventas v ON vi.venta_id = v.id
      LEFT JOIN productos p ON vi.producto_id = p.id
      LEFT JOIN categorias cat ON p.categoria_id = cat.id
      LEFT JOIN usuarios u ON v.usuario_id = u.id
      LEFT JOIN clientes c ON v.cliente_id = c.id
      WHERE v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      ORDER BY v.fecha DESC, v.id, vi.rowid
    `, [sid, desde, hasta]);
  }

  function renderVentasLineas(rows) {
    const tickets = new Set(rows.map(r => r.venta_id));
    const porTicket = new Map();
    rows.forEach(r => porTicket.set(r.venta_id, (porTicket.get(r.venta_id) || 0) + 1));
    const de1 = [...porTicket.values()].filter(n => n === 1).length;
    const total = rows.reduce((s, r) => s + (r.subtotal || 0), 0);
    const visibles = rows.slice(0, LIMITE_FILAS_PANTALLA);
    return `
      ${reportHeader('Ventas por línea de ticket')}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Tickets</div><div class="inf-kpi-value">${fmtNum(tickets.size)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Líneas (productos vendidos)</div><div class="inf-kpi-value">${fmtNum(rows.length)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Productos por ticket</div><div class="inf-kpi-value">${tickets.size ? fmtNum(rows.length / tickets.size, 2) : '—'}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Tickets de un solo producto</div><div class="inf-kpi-value">${tickets.size ? Math.round(de1 * 100 / tickets.size) + '%' : '—'}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Total de líneas</div><div class="inf-kpi-value">${fmtPeso(total)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay ventas en el período seleccionado.</div>` : `
        ${rows.length > LIMITE_FILAS_PANTALLA ? `<div class="inf-q-aviso">Se muestran las primeras ${LIMITE_FILAS_PANTALLA} de ${fmtNum(rows.length)} líneas. El Excel/CSV trae todas.</div>` : ''}
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>N° Venta</th><th>Fecha</th><th>Hora</th><th>Vendedor</th><th>Código</th><th>Producto</th><th>Categoría</th>
              <th class="num">Cant.</th><th class="num">Precio unit.</th><th class="num">Subtotal</th>
            </tr></thead>
            <tbody>
              ${visibles.map(r => {
                const f = new Date(r.fecha);
                return `<tr>
                  <td class="mono">#${esc(r.venta_id.slice(-6))}</td>
                  <td>${f.toLocaleDateString('es-AR')}</td>
                  <td>${f.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}</td>
                  <td>${esc(r.vendedor)}</td>
                  <td class="mono">${esc(r.codigo)}</td>
                  <td>${esc(r.producto)}</td>
                  <td>${esc(r.categoria)}</td>
                  <td class="num">${fmtNum(r.cantidad, Number.isInteger(r.cantidad) ? 0 : 3)}</td>
                  <td class="num">${fmtPeso(r.precio_unitario)}</td>
                  <td class="num bold">${fmtPeso(r.subtotal)}</td>
                </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>
      `}
    `;
  }

  // ── REPORT: Compras a Proveedores (29/12/2026) ──────────────────────────────
  // Cuánto se gastó en mercadería, comprobante por comprobante: fecha, proveedor, neto, impuestos y
  // total — para contrastarlo con el CMV de "Ventas por Producto". compras.total es el importe COMPLETO
  // de la factura (con IVA, internos y percepciones). Solo la Factura A trae el neto y los impuestos
  // discriminados, igual que la cabecera de Compras (IVA 21%, IVA 10,5%, imp. interno, percepción IVA y IIBB):
  // en B, C, ticket y remito valorizado el importe es uno solo, así que sale entero como neto y se marca
  // "sin discriminar". "Otros / dif." = lo que no cierra entre el total y el desglose. Las notas de crédito de proveedor restan (filas en negativo).
  function queryComprasProveedor() {
    const sid = state.sucursalId, desde = state.desde, hasta = state.hasta;
    const db = window.SGA_DB;
    const compras = db.query(`
      SELECT c.id, substr(c.fecha, 1, 10) AS fecha, COALESCE(pr.razon_social, '(sin proveedor)') AS proveedor,
             c.condicion_compra, c.factura_pv, c.numero_factura, COALESCE(c.estado, 'confirmada') AS estado,
             COALESCE(c.total, 0) AS total, COALESCE(c.subtotal_neto, 0) AS subtotal_neto,
             COALESCE(c.iva_105, 0) AS iva_105, COALESCE(c.iva_21, 0) AS iva_21,
             COALESCE(c.imp_interno, 0) AS imp_interno, COALESCE(c.percepcion_iva, 0) AS percepcion_iva,
             COALESCE(c.percepcion_iibb, 0) AS percepcion_iibb
      FROM compras c
      LEFT JOIN proveedores pr ON pr.id = c.proveedor_id
      WHERE c.sucursal_id = ? AND substr(c.fecha, 1, 10) BETWEEN ? AND ?
        AND COALESCE(c.estado, 'confirmada') NOT IN ('anulada', 'borrador')
    `, [sid, desde, hasta]);
    const ncs = db.query(`
      SELECT pp.id, substr(pp.fecha, 1, 10) AS fecha, COALESCE(pr.razon_social, '(sin proveedor)') AS proveedor,
             pp.condicion_nc, pp.numero_comprobante, COALESCE(pp.nc_provisoria, 0) AS provisoria,
             COALESCE((SELECT SUM(m.monto) FROM pagos_proveedores_metodos m
                       WHERE m.pago_id = pp.id AND m.metodo = 'nota_credito'), 0) AS total,
             COALESCE(pp.subtotal_neto, 0) AS subtotal_neto,
             COALESCE(pp.iva_105, 0) AS iva_105, COALESCE(pp.iva_21, 0) AS iva_21,
             COALESCE(pp.imp_interno, 0) AS imp_interno, COALESCE(pp.percepcion_iva, 0) AS percepcion_iva,
             COALESCE(pp.percepcion_iibb, 0) AS percepcion_iibb
      FROM pagos_proveedores pp
      LEFT JOIN proveedores pr ON pr.id = pp.proveedor_id
      WHERE pp.tipo = 'nota_credito' AND (pp.sucursal_id = ? OR pp.sucursal_id IS NULL)
        AND substr(pp.fecha, 1, 10) BETWEEN ? AND ?
    `, [sid, desde, hasta]);
    const remitos = db.query(`
      SELECT COUNT(*) AS n FROM remitos
      WHERE sucursal_id = ? AND estado = 'pendiente' AND substr(fecha, 1, 10) BETWEEN ? AND ?
    `, [sid, desde, hasta])[0]?.n || 0;

    const armar = (r, signo, tipo, comprobante) => {
      const total = signo * (r.total || 0);
      const discriminado = r.subtotal_neto > 0.005;
      const d = k => (discriminado ? signo * (r[k] || 0) : 0);
      const neto = discriminado ? signo * r.subtotal_neto : total;
      const iva105 = d('iva_105'), iva21 = d('iva_21'), interno = d('imp_interno');
      const percIva = d('percepcion_iva'), percIibb = d('percepcion_iibb');
      // Lo que no cierra entre el total y el desglose (redondeos, o un interno ya incluido en el costo de las líneas).
      const dif = Math.round((total - neto - iva105 - iva21 - interno - percIva - percIibb) * 100) / 100;
      return { fecha: r.fecha, proveedor: r.proveedor, tipo, comprobante, neto, iva105, iva21, interno, percIva, percIibb, dif,
               total, discriminado, nc: signo < 0, provisoria: !!r.provisoria };
    };
    const filas = [
      ...compras.map(r => armar(r, 1, r.condicion_compra || 'Compra',
        r.numero_factura ? ((r.factura_pv ? r.factura_pv + '-' : '') + r.numero_factura) : '')),
      ...ncs.filter(r => r.total > 0.005).map(r => armar(r, -1,
        'Nota de crédito' + (r.condicion_nc ? ' ' + r.condicion_nc : '') + (r.provisoria ? ' (provisoria)' : ''),
        r.numero_comprobante || '')),
    ];
    filas.sort((a, b) => b.fecha.localeCompare(a.fecha) || a.proveedor.localeCompare(b.proveedor));
    filas.remitosPendientes = remitos;
    return filas;
  }

  function renderComprasProveedor(rows) {
    const sum = (arr, k) => arr.reduce((s, r) => s + (r[k] || 0), 0);
    const compras = rows.filter(r => !r.nc), ncs = rows.filter(r => r.nc);
    const impuestos = sum(rows, 'iva105') + sum(rows, 'iva21') + sum(rows, 'interno') + sum(rows, 'percIva')
                    + sum(rows, 'percIibb') + sum(rows, 'dif');
    const sinDesglose = compras.filter(r => !r.discriminado).length;
    return `
      ${reportHeader('Compras a Proveedores')}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Comprobantes</div><div class="inf-kpi-value">${fmtNum(compras.length)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Compras (total)</div><div class="inf-kpi-value">${fmtPeso(sum(compras, 'total'))}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Notas de crédito</div><div class="inf-kpi-value">${fmtPeso(sum(ncs, 'total'))}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Neto</div><div class="inf-kpi-value">${fmtPeso(sum(rows, 'neto'))}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Impuestos</div><div class="inf-kpi-value">${fmtPeso(impuestos)}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Total (compras − notas de crédito)</div><div class="inf-kpi-value">${fmtPeso(sum(rows, 'total'))}</div></div>
      </div>
      ${rows.remitosPendientes ? `<div class="inf-q-aviso">Hay ${rows.remitosPendientes} remito(s) sin facturar en el período: la mercadería ya entró al stock pero no tiene importe, así que no figura acá hasta que se cargue su factura.</div>` : ''}
      ${sinDesglose ? `<div class="inf-q-aviso">${sinDesglose} comprobante(s) sin neto/IVA discriminado (Factura B, C, ticket…): figuran enteros como neto, marcados con *.</div>` : ''}
      ${rows.length === 0 ? `<div class="inf-empty">No hay compras en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Fecha</th><th>Proveedor</th><th>Comprobante</th>
              <th class="num">Neto</th><th class="num">IVA 21%</th><th class="num">IVA 10,5%</th><th class="num">Imp. interno</th>
              <th class="num">Perc. IVA</th><th class="num">Perc. IIBB</th>
              <th class="num" title="Lo que no cierra entre el total y el desglose (redondeos, o un impuesto interno ya incluido en el costo de las líneas)">Otros / dif.</th>
              <th class="num">Total</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => `<tr${r.nc ? ' class="text-danger"' : ''}>
                <td>${esc(fmtFechaCorta(r.fecha))}</td>
                <td>${esc(r.proveedor)}</td>
                <td>${esc(r.tipo)}${r.comprobante ? ' · <span class="mono">' + esc(r.comprobante) + '</span>' : ''}</td>
                <td class="num">${fmtPeso(r.neto)}${r.discriminado ? '' : ' *'}</td>
                ${['iva21', 'iva105', 'interno', 'percIva', 'percIibb', 'dif'].map(k => `<td class="num">${fmtPeso(r[k])}</td>`).join('')}
                <td class="num bold">${fmtPeso(r.total)}</td>
              </tr>`).join('')}
            </tbody>
            <tfoot><tr>
                <td colspan="3" class="bold">Total</td>
                <td class="num bold">${fmtPeso(sum(rows, 'neto'))}</td>
                ${['iva21', 'iva105', 'interno', 'percIva', 'percIibb', 'dif'].map(k => `<td class="num bold">${fmtPeso(sum(rows, k))}</td>`).join('')}
                <td class="num bold">${fmtPeso(sum(rows, 'total'))}</td>
            </tr></tfoot>
          </table>
        </div>
      `}
    `;
  }

  // ── REPORT: Cobros por medio e IVA ventas vs compras (29/12/2026) ───────────
  // Pedido del dueño: (1) de toda la plata que se RECIBIÓ, cuánto por cada medio (cobranza de ventas +
  // deuda vieja cobrada + vuelto a favor + otros ingresos; el fiado y el saldo a favor no son plata que
  // entra); (2) lo vendido por alícuota de IVA; (3) lo comprado por alícuota, para contrastar las
  // facturas de venta con las de compra. La alícuota de una venta es la que tiene HOY el producto
  // (productos.iva): las ventas no guardan la alícuota del momento. Sin alícuota cargada = "Sin dato".
  // Los precios de venta incluyen IVA; el descuento del ticket se reparte en sus líneas para que la suma
  // dé lo vendido. Las compras salen de compra_items (subtotal neto, ya con descuento de línea).
  function alicuotaDe(v) {
    const n = parseFloat(String(v == null ? '' : v).replace(',', '.'));
    return n === 21 ? '21' : (n === 10.5 ? '10.5' : 'sd');
  }

  function queryIvaCobros() {
    const desde = toUTC(state.desde), hasta = toUTC(addOneDay(state.hasta));
    const sid = state.sucursalId, db = window.SGA_DB;
    const dia = col => `SUBSTR(DATETIME(${col}, 'localtime'), 1, 10)`;
    void dia;

    // 1) Plata recibida por medio (mismo criterio que el Resumen Diario, pero un renglón por medio).
    const nombres = new Map(db.query('SELECT id, nombre FROM medios_cobro').map(m => [m.id, m.nombre]));
    const medios = new Map();
    const sumar = (medio, monto) => {
      const k = medio || 'efectivo';
      medios.set(k, (medios.get(k) || 0) + (parseFloat(monto) || 0));
    };
    db.query(`
      SELECT vp.medio AS medio, SUM(vp.monto) AS monto FROM ventas v JOIN venta_pagos vp ON vp.venta_id = v.id
      WHERE v.estado = 'completada' AND v.sucursal_id = ? AND v.fecha >= ? AND v.fecha < ?
        AND vp.medio NOT IN ('cuenta_corriente', 'saldo_favor') GROUP BY vp.medio`, [sid, desde, hasta])
      .forEach(r => sumar(r.medio, r.monto));
    const fiado = db.query(`
      SELECT COALESCE(SUM(vp.monto), 0) AS m FROM ventas v JOIN venta_pagos vp ON vp.venta_id = v.id
      WHERE v.estado = 'completada' AND v.sucursal_id = ? AND v.fecha >= ? AND v.fecha < ?
        AND vp.medio = 'cuenta_corriente'`, [sid, desde, hasta])[0]?.m || 0;
    db.query(`
      SELECT COALESCE(i.medio, 'efectivo') AS medio, SUM(i.monto) AS monto FROM ingresos_caja i
      JOIN sesiones_caja sc ON sc.id = i.sesion_caja_id
      WHERE sc.sucursal_id = ? AND i.fecha >= ? AND i.fecha < ? GROUP BY COALESCE(i.medio, 'efectivo')`, [sid, desde, hasta])
      .forEach(r => sumar(r.medio, r.monto));
    const cobros = [...medios.entries()].map(([id, monto]) => ({ id, nombre: nombres.get(id) || id, monto }))
      .filter(m => Math.abs(m.monto) > 0.004).sort((a, b) => b.monto - a.monto);

    // 2) Ventas por alícuota.
    const ventas = { '21': { bruto: 0, costo: 0 }, '10.5': { bruto: 0, costo: 0 }, sd: { bruto: 0, costo: 0 } };
    db.query(`
      SELECT COALESCE(p.iva, '') AS iva,
             SUM(vi.subtotal * CASE WHEN COALESCE(v.subtotal, 0) > 0 THEN v.total / v.subtotal ELSE 1 END) AS bruto,
             SUM(vi.cantidad * COALESCE(vi.costo_unitario, 0)) AS costo
      FROM venta_items vi JOIN ventas v ON vi.venta_id = v.id LEFT JOIN productos p ON p.id = vi.producto_id
      WHERE v.estado = 'completada' AND v.sucursal_id = ? AND v.fecha >= ? AND v.fecha < ?
      GROUP BY COALESCE(p.iva, '')`, [sid, desde, hasta]).forEach(r => {
      const a = ventas[alicuotaDe(r.iva)];
      a.bruto += r.bruto || 0; a.costo += r.costo || 0;
    });
    const totalVentas = db.query(`SELECT COALESCE(SUM(total), 0) AS t FROM ventas
      WHERE estado = 'completada' AND sucursal_id = ? AND fecha >= ? AND fecha < ?`, [sid, desde, hasta])[0]?.t || 0;

    // 3) Compras por alícuota (neto de las líneas) + el IVA que declaran las cabeceras de Factura A.
    const compras = { '21': 0, '10.5': 0, sd: 0 };
    db.query(`
      SELECT COALESCE(ci.iva, '') AS iva, SUM(ci.subtotal) AS neto
      FROM compra_items ci JOIN compras c ON c.id = ci.compra_id
      WHERE c.sucursal_id = ? AND substr(c.fecha, 1, 10) BETWEEN ? AND ?
        AND COALESCE(c.estado, 'confirmada') NOT IN ('anulada', 'borrador')
        AND COALESCE(ci.tipo, 'producto') <> 'muestra'
      GROUP BY COALESCE(ci.iva, '')`, [sid, state.desde, state.hasta]).forEach(r => { compras[alicuotaDe(r.iva)] += r.neto || 0; });
    const cab = queryComprasProveedor();
    const ivaCab = { '21': cab.reduce((s, r) => s + (r.iva21 || 0), 0), '10.5': cab.reduce((s, r) => s + (r.iva105 || 0), 0) };

    return { cobros, fiado, ventas, totalVentas, compras, ivaCab };
  }

  function renderIvaCobros(d) {
    const sumC = d.cobros.reduce((s, m) => s + m.monto, 0);
    const T = [['21', 'IVA 21%', 0.21], ['10.5', 'IVA 10,5%', 0.105], ['sd', 'Sin alícuota cargada', 0]];
    const v = k => d.ventas[k], neto = (k, r) => v(k).bruto / (1 + r);
    const filas = T.map(([k, nombre, r]) => ({
      k, nombre, r, brutoV: v(k).bruto, netoV: neto(k, r), ivaV: v(k).bruto - neto(k, r), costoV: v(k).costo,
      netoC: d.compras[k], ivaC: d.compras[k] * r,
    }));
    const tot = key => filas.reduce((s, f) => s + f[key], 0);
    const pct = (x, t) => t ? fmtNum(x * 100 / t, 1) + '%' : '—';
    const ratio = (a, b) => b > 0.005 ? fmtNum(a / b, 2) + '×' : '—';
    const sd = filas[2];
    return `
      ${reportHeader('Cobros por medio e IVA ventas vs compras')}
      <div class="inf-kpi-row">
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Total recibido</div><div class="inf-kpi-value">${fmtPeso(sumC)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Vendido (con IVA)</div><div class="inf-kpi-value">${fmtPeso(d.totalVentas)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">IVA débito (ventas)</div><div class="inf-kpi-value">${fmtPeso(tot('ivaV'))}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">IVA crédito (compras)</div><div class="inf-kpi-value">${fmtPeso(tot('ivaC'))}</div></div>
      </div>

      <h4 style="margin:16px 0 6px;">1. Plata recibida por medio</h4>
      ${d.cobros.length === 0 ? '<div class="inf-empty">No hay cobros en el período.</div>' : `
      <div class="inf-table-wrap"><table class="inf-table">
        <thead><tr><th>Medio</th><th class="num">Monto</th><th class="num">% del total</th></tr></thead>
        <tbody>${d.cobros.map(m => `<tr><td>${esc(m.nombre)}</td><td class="num">${fmtPeso(m.monto)}</td><td class="num">${pct(m.monto, sumC)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td class="bold">Total recibido</td><td class="num bold">${fmtPeso(sumC)}</td><td class="num bold">100%</td></tr></tfoot>
      </table></div>`}
      <div class="inf-q-aviso">Incluye cobranza de ventas, deuda vieja cobrada, vuelto a favor y otros ingresos. No incluye lo fiado en el período (${fmtPeso(d.fiado)}) ni el saldo a favor usado: no es plata que entra.</div>

      <h4 style="margin:16px 0 6px;">2 y 3. Vendido y comprado por alícuota de IVA</h4>
      <div class="inf-table-wrap"><table class="inf-table">
        <thead><tr><th>Alícuota</th>
          <th class="num">Vendido (con IVA)</th><th class="num">% ventas</th><th class="num">Neto vendido</th><th class="num">IVA débito</th><th class="num" title="Costo de lo vendido, sin IVA">Costo de lo vendido</th>
          <th class="num">Neto comprado</th><th class="num">% compras</th><th class="num">IVA crédito</th><th class="num" title="Neto vendido ÷ neto comprado">Vendido / comprado</th></tr></thead>
        <tbody>${filas.map(f => `<tr><td>${esc(f.nombre)}</td>
          <td class="num">${fmtPeso(f.brutoV)}</td><td class="num">${pct(f.brutoV, tot('brutoV'))}</td><td class="num">${fmtPeso(f.netoV)}</td>
          <td class="num">${f.r ? fmtPeso(f.ivaV) : '—'}</td><td class="num">${fmtPeso(f.costoV)}</td>
          <td class="num">${fmtPeso(f.netoC)}</td><td class="num">${pct(f.netoC, tot('netoC'))}</td>
          <td class="num">${f.r ? fmtPeso(f.ivaC) : '—'}</td><td class="num">${f.r ? ratio(f.netoV, f.netoC) : '—'}</td></tr>`).join('')}</tbody>
        <tfoot><tr><td class="bold">Total</td>
          <td class="num bold">${fmtPeso(tot('brutoV'))}</td><td class="num bold">100%</td><td class="num bold">${fmtPeso(tot('netoV'))}</td>
          <td class="num bold">${fmtPeso(tot('ivaV'))}</td><td class="num bold">${fmtPeso(tot('costoV'))}</td>
          <td class="num bold">${fmtPeso(tot('netoC'))}</td><td class="num bold">100%</td>
          <td class="num bold">${fmtPeso(tot('ivaC'))}</td><td class="num bold">${ratio(tot('netoV'), tot('netoC'))}</td></tr></tfoot>
      </table></div>
      <div class="inf-q-aviso">IVA a pagar estimado (débito − crédito): <b>${fmtPeso(tot('ivaV') - tot('ivaC'))}</b>. Es una estimación para ver razonabilidad, no una declaración.</div>
      <div class="inf-q-aviso">IVA declarado en las cabeceras de las facturas A de compra (notas de crédito restan): 21% ${fmtPeso(d.ivaCab['21'])} · 10,5% ${fmtPeso(d.ivaCab['10.5'])}. Si difiere del IVA crédito de arriba, hay compras sin alícuota cargada en sus líneas o facturas B/C sin discriminar.</div>
      ${sd.brutoV > 0.005 || sd.netoC > 0.005 ? `<div class="inf-q-aviso">Hay ${fmtPeso(sd.brutoV)} vendidos y ${fmtPeso(sd.netoC)} comprados en productos sin alícuota cargada (Editor de Producto → IVA). Se muestran aparte y no generan IVA en este cálculo; los exentos o 0% caen acá.</div>` : ''}
      <div class="inf-q-aviso">La alícuota de las ventas es la que tiene hoy cada producto (el sistema no guarda la del momento de la venta). Lo comprado en el período no es lo mismo que el costo de lo vendido: la diferencia es la variación de stock.</div>
    `;
  }

  function queryVentasTransaccion() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const sid   = state.sucursalId;
    return window.SGA_DB.query(`
      SELECT
        v.id,
        v.fecha,
        COALESCE(u.nombre, 'Sistema') AS vendedor,
        v.subtotal,
        v.descuento,
        v.total,
        COALESCE(c.nombre || ' ' || c.apellido, '') AS cliente,
        v.cliente_id,
        GROUP_CONCAT(vp.medio || ':' || vp.monto, '|') AS pagos_raw
      FROM ventas v
      LEFT JOIN usuarios u ON v.usuario_id = u.id
      LEFT JOIN clientes c ON v.cliente_id = c.id
      LEFT JOIN venta_pagos vp ON vp.venta_id = v.id
      WHERE v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      GROUP BY v.id
      ORDER BY v.fecha DESC
    `, [sid, desde, hasta]);
  }

  // Quiebre = el stock pasa de tener unidades a 0 o menos (definicion del dueño, 27/11/2026). Antes
  // este informe listaba "pedido y no recibido", que no mira el stock. Sale del ledger
  // (stock_movimientos), asi que no hay historia anterior a su primer movimiento.
  // Un grupo de sustitutos es UN renglon y quiebra cuando la SUMA del grupo llega a 0; los
  // negativos NO se toman como 0 (suelen ser una venta sin escanear): se marcan "revisar stock".
  function diaLocal(d) {
    return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  }

  function queryQuiebresStock() {
    const sid = state.sucursalId;
    const q = (sql, p) => window.SGA_DB.query(sql, p);
    const inicioHist = inicioHistorial(sid);
    const desdeUTC = toUTC(state.desde);
    const finUTC   = toUTC(addOneDay(state.hasta));
    const ahora    = new Date().toISOString();
    const ini = inicioHist && inicioHist > desdeUTC ? inicioHist : desdeUTC;
    const fin = finUTC < ahora ? finUTC : ahora;
    state.quiebresInfo = { inicioHist, recortado: !!inicioHist && inicioHist > desdeUTC };
    if (!inicioHist || fin <= ini) return [];

    const productos = new Map(q(`
      SELECT p.id, p.nombre, p.activo, p.stock_minimo, p.fecha_alta,
             p.pausa_reposicion, p.pausa_reposicion_hasta,
             COALESCE((SELECT codigo FROM codigos_barras WHERE producto_id = p.id
                        ORDER BY es_principal DESC LIMIT 1), '') AS codigo,
             COALESCE(pr.razon_social, '') AS proveedor,
             s.cantidad AS stock, s.producto_id IS NOT NULL AS tiene_stock
        FROM productos p
        LEFT JOIN proveedores pr ON p.proveedor_principal_id = pr.id
        LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?`, [sid]).map(p => [p.id, p]));

    const movs = new Map();
    q(`SELECT id, producto_id, delta, ref_id, fecha FROM stock_movimientos
        WHERE sucursal_id = ? ORDER BY fecha, rowid`, [sid]).forEach(m => {
      if (!movs.has(m.producto_id)) movs.set(m.producto_id, []);
      movs.get(m.producto_id).push(leerMovimiento(m, inicioHist));
    });

    // Documentos (no unidades) en los que se pidio / se recibio cada producto.
    const conjuntos = (filas) => {
      const mapa = new Map();
      filas.forEach(f => {
        if (!mapa.has(f.producto_id)) mapa.set(f.producto_id, new Set());
        mapa.get(f.producto_id).add(f.doc);
      });
      return mapa;
    };
    const pedidos = conjuntos(q(`
      SELECT oci.producto_id, oc.id AS doc FROM orden_compra_items oci
        JOIN ordenes_compra oc ON oc.id = oci.orden_id
       WHERE oc.sucursal_id = ? AND oc.estado != 'borrador'
         AND oc.fecha_creacion >= ? AND oc.fecha_creacion < ?`, [sid, desdeUTC, finUTC]));
    // Recepcion = un remito, o una compra con mercaderia que no habia entrado ya por un remito
    // (al facturar un remito la compra repite sus productos: no es otra entrega). Las fechas de
    // compras y remitos son 'AAAA-MM-DD'.
    const recibidos = conjuntos(q(`
      SELECT ri.producto_id, 'r:' || r.id AS doc FROM remito_items ri
        JOIN remitos r ON r.id = ri.remito_id
       WHERE r.sucursal_id = ? AND substr(r.fecha, 1, 10) BETWEEN ? AND ?
      UNION ALL
      SELECT ci.producto_id, 'c:' || c.id AS doc FROM compra_items ci
        JOIN compras c ON c.id = ci.compra_id
       WHERE c.sucursal_id = ? AND COALESCE(c.estado, 'confirmada') != 'anulada'
         AND substr(c.fecha, 1, 10) BETWEEN ? AND ?
         AND NOT EXISTS (SELECT 1 FROM remitos r2 JOIN remito_items ri2 ON ri2.remito_id = r2.id
                          WHERE r2.compra_id = c.id AND ri2.producto_id = ci.producto_id)`,
      [sid, state.desde, state.hasta, sid, state.desde, state.hasta]));

    const cierres = cierresDeDias(ini, fin);
    const analizar = (ids) => {
      const lista = ids.flatMap(id => movs.get(id) || []);
      if (ids.length > 1) lista.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
      const nuevo = ids.every(id => {
        const alta = productos.get(id)?.fecha_alta;
        return !!alta && new Date(alta) > new Date(ini);
      });
      return analizarQuiebres(lista, ini, fin, cierres, nuevo);
    };
    const contar = (mapa, ids) => new Set(ids.flatMap(id => [...(mapa.get(id) || [])])).size;
    const pausado = (p) => !!window.SGA_DB.pausaVigente?.(p);

    const vistos = new Set();
    const rows = [];
    for (const prod of productos.values()) {
      if (vistos.has(prod.id)) continue;
      // La composicion del grupo es la de HOY (el sistema no guarda la historica).
      const grupo = GruposSustitutos.miembrosDe(prod.id).filter(m => productos.has(m.id));
      const enGrupo = grupo.length > 1;
      const ids = enGrupo ? grupo.map(m => m.id) : [prod.id];
      ids.forEach(id => vistos.add(id));
      const refId = enGrupo ? GruposSustitutos.referenciaRealDe(prod.id) : prod.id;
      const ref = productos.get(refId) || prod;

      const miembros = ids.map(id => productos.get(id));
      if (!miembros.some(p => p.activo)) continue;
      if (!miembros.some(p => p.tiene_stock || movs.has(p.id))) continue;   // nunca tuvo stock
      const res = analizar(ids);
      if (!res.huboQuiebre) continue;

      const datos = (p, r, deIds) => ({
        id: p.id, codigo: p.codigo, nombre: p.nombre, proveedor: p.proveedor,
        veces: r.veces, venia: r.venia, dias: r.dias, racha: r.racha,
        stock_actual: deIds.reduce((a, id) => a + (productos.get(id).stock || 0), 0),
        stock_minimo: p.stock_minimo || 0,
        veces_pedido: contar(pedidos, deIds), veces_recibido: contar(recibidos, deIds),
      });
      const fila = datos(ref, res, ids);
      fila.en_grupo = enGrupo;
      fila.pausado = pausado(ref);   // el grupo se pide por su referencia (igual que las ordenes)
      fila.revisar = [...res.negativos].map(id => productos.get(id).nombre);
      fila.miembros = !enGrupo ? [] : miembros.map(p => {
        const r = analizar([p.id]);
        return Object.assign(datos(p, r, [p.id]), {
          es_ref: p.id === ref.id, activo: !!p.activo, pausado: pausado(p), revisar: res.negativos.has(p.id),
        });
      });
      rows.push(fila);
    }
    return rows.sort((a, b) => b.veces - a.veces || b.dias - a.dias || a.nombre.localeCompare(b.nombre, 'es'));
  }

  function queryVentasVendedor() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const sid   = state.sucursalId;

    const ventas = window.SGA_DB.query(`
      SELECT
        u.id,
        u.nombre AS vendedor,
        COUNT(DISTINCT v.id) AS num_ventas,
        SUM(v.subtotal) AS subtotal_bruto,
        SUM(COALESCE(v.descuento, 0)) AS descuentos,
        SUM(v.total) AS total_ventas
      FROM ventas v
      JOIN usuarios u ON v.usuario_id = u.id
      WHERE v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      GROUP BY u.id
      ORDER BY total_ventas DESC
    `, [sid, desde, hasta]);

    const devs = window.SGA_DB.query(`
      SELECT
        v_orig.usuario_id,
        SUM(di.cantidad * di.precio_unitario) AS total_devuelto,
        COUNT(DISTINCT d.id) AS num_devoluciones
      FROM devoluciones d
      JOIN devolucion_items di ON di.devolucion_id = d.id
      JOIN ventas v_orig ON d.venta_id = v_orig.id
      WHERE d.fecha >= ? AND d.fecha < ?
        AND d.sucursal_id = ?
      GROUP BY v_orig.usuario_id
    `, [desde, hasta, sid]);

    const devMap = {};
    devs.forEach(r => { devMap[r.usuario_id] = r; });

    return ventas.map(r => ({
      ...r,
      total_devuelto:    devMap[r.id]?.total_devuelto    || 0,
      num_devoluciones:  devMap[r.id]?.num_devoluciones  || 0,
      total_neto: r.total_ventas - (devMap[r.id]?.total_devuelto || 0),
    }));
  }

  // Saldo = suma de TODOS los movimientos del cliente, igual que la pantalla Clientes y el POS. Antes
  // se filtraba por sucursal_id, pero los cobros hechos desde Clientes y los saldos importados se
  // guardan SIN sucursal: el informe contaba la deuda y no los pagos (25/11/2026, un cliente que
  // debia $62.709 figuraba con $250.615).
  function queryAgingCC() {
    const movs = window.SGA_DB.query(`
      SELECT c.id, c.nombre, c.apellido, COALESCE(c.telefono, '') AS telefono,
             COALESCE(c.tope_deuda, 0) AS tope_deuda,
             cc.tipo, cc.monto, cc.fecha, cc.descripcion, cc.venta_id, v.estado AS venta_estado
        FROM cuenta_corriente cc
        JOIN clientes c ON c.id = cc.cliente_id
        LEFT JOIN ventas v ON v.id = cc.venta_id
       WHERE cc.cliente_id IN (SELECT cliente_id FROM cuenta_corriente GROUP BY cliente_id HAVING SUM(monto) > 0.01)
       ORDER BY cc.cliente_id, cc.fecha, cc.rowid`);

    const porCliente = new Map();
    for (const m of movs) {
      let c = porCliente.get(m.id);
      if (!c) porCliente.set(m.id, c = { id: m.id, nombre: m.nombre, apellido: m.apellido || '',
                                         telefono: m.telefono, tope_deuda: m.tope_deuda, movs: [] });
      c.movs.push(m);
    }
    return [...porCliente.values()].map(c => Object.assign(c, analizarDeuda(c.movs), { movs: undefined }))
      .sort((x, y) => y.balance - x.balance);
  }

  // Deuda IMPAGA mas vieja: los pagos (y creditos) cancelan primero las deudas mas antiguas. Antes los
  // "dias de mora" salian de la primera compra fiada de la historia, aunque estuviera paga: un cliente
  // que paga siempre figuraba con meses de mora.
  function analizarDeuda(movs) {
    const balance = movs.reduce((a, m) => a + (m.monto || 0), 0);

    // Una venta anulada deja su movimiento original y uno de reversion (signo contrario, con el
    // codigo de la venta en la descripcion): se sacan los dos, no son ni deuda ni pago.
    const fuera = new Set();
    movs.forEach((m, i) => {
      if (!m.venta_id || !m.venta_estado || m.venta_estado === 'completada') return;
      const j = movs.findIndex((x, k) => !fuera.has(k) && k !== i && x.tipo === 'ajuste'
        && Math.abs(x.monto + m.monto) < 0.005 && String(x.descripcion || '').includes(m.venta_id.substring(0, 8)));
      if (j >= 0) { fuera.add(i); fuera.add(j); }
    });
    const validos = movs.filter((_, i) => !fuera.has(i));

    let credito = validos.reduce((a, m) => a + (m.monto < 0 ? -m.monto : 0), 0);
    let deudaDesde = null;
    for (const m of validos) {
      if (!(m.monto > 0)) continue;
      if (credito >= m.monto - 0.005) { credito -= m.monto; continue; }   // esta deuda ya esta cubierta
      deudaDesde = m.fecha;
      break;
    }
    const ultima = (tipo) => validos.filter(m => m.tipo === tipo).reduce((f, m) => (!f || m.fecha > f ? m.fecha : f), null);
    return { balance, deuda_desde: deudaDesde, ultima_compra: ultima('venta_fiada'), ultimo_pago: ultima('pago') };
  }

  // Resumen diario de CAJA: todo lo que entro cada dia, con su origen y por medio, para que coincida
  // con las cajas del sistema y con el reporte de cada medio (ej. el de MercadoPago). Tres fuentes:
  //   - venta_pagos: lo que pago cada venta (SIN el fiado ni el saldo a favor que el cliente ya tenia:
  //     no son plata que entra hoy);
  //   - ingresos_caja: cobranza de deuda, vuelto que el cliente dejo a favor y otros ingresos, por
  //     el medio con que se cobraron (antes este reporte los ignoraba y no cerraba contra la caja);
  //   - egresos_caja: lo que salio del cajon.
  function queryResumenDiario() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const sid   = state.sucursalId;
    // El dia es el LOCAL, no el UTC de la fecha guardada: una venta de las 22:00 es de ese dia aunque
    // en UTC ya sea el siguiente. Asi cada dia se compara contra el reporte del medio.
    const dia = col => `SUBSTR(DATETIME(${col}, 'localtime'), 1, 10)`;

    const ventas = window.SGA_DB.query(`
      SELECT ${dia('v.fecha')} AS dia, vp.medio AS medio, SUM(vp.monto) AS monto
      FROM ventas v
      JOIN venta_pagos vp ON vp.venta_id = v.id
      WHERE v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      GROUP BY ${dia('v.fecha')}, vp.medio
    `, [sid, desde, hasta]);

    const nVentas = window.SGA_DB.query(`
      SELECT ${dia('v.fecha')} AS dia, COUNT(*) AS n
      FROM ventas v
      WHERE v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      GROUP BY ${dia('v.fecha')}
    `, [sid, desde, hasta]);

    const ingresos = window.SGA_DB.query(`
      SELECT ${dia('i.fecha')} AS dia, COALESCE(i.medio, 'efectivo') AS medio,
             COALESCE(i.tipo, '') AS tipo, SUM(i.monto) AS monto
      FROM ingresos_caja i
      JOIN sesiones_caja sc ON sc.id = i.sesion_caja_id
      WHERE sc.sucursal_id = ?
        AND i.fecha >= ? AND i.fecha < ?
      GROUP BY ${dia('i.fecha')}, COALESCE(i.medio, 'efectivo'), COALESCE(i.tipo, '')
    `, [sid, desde, hasta]);

    const egresos = window.SGA_DB.query(`
      SELECT ${dia('e.fecha')} AS dia, SUM(e.monto) AS egresos
      FROM egresos_caja e
      JOIN sesiones_caja sc ON e.sesion_caja_id = sc.id
      WHERE sc.sucursal_id = ?
        AND e.fecha >= ? AND e.fecha < ?
      GROUP BY ${dia('e.fecha')}
    `, [sid, desde, hasta]);

    // Ya está incluido dentro de cobranza_ventas/total_recibido (reduce el total
    // cobrado como cualquier otro descuento) — esto es solo para poder verlo
    // aparte y auditar que el tope (5-10%) no se esté usando de más.
    const redondeos = window.SGA_DB.query(`
      SELECT ${dia('v.fecha')} AS dia, SUM(v.descuento_redondeo) AS monto
      FROM ventas v
      WHERE v.estado = 'completada'
        AND v.sucursal_id = ?
        AND v.fecha >= ? AND v.fecha < ?
      GROUP BY ${dia('v.fecha')}
    `, [sid, desde, hasta]);

    const dias = {};
    const fila = d => dias[d] || (dias[d] = {
      dia: d, num_ventas: 0,
      cobranza_ventas: 0, cobranza_deuda: 0, vuelto_favor: 0, otros_ingresos: 0,
      efectivo: 0, mercadopago: 0, tarjeta: 0, transferencia: 0,
      // "Otros": cualquier medio_cobro custom agregado desde Configuración (ej. "Link de Pago")
      // que no sea uno de los 4 fijos. Sin este bucket esa plata sumaría al total pero no
      // aparecería en ninguna columna del desglose.
      otros: 0,
      cuenta_corriente: 0, egresos: 0, descuento_redondeo: 0,
    });
    const FIJOS = ['efectivo', 'mercadopago', 'tarjeta', 'transferencia'];
    const porMedio = (r, medio, monto) => { if (FIJOS.includes(medio)) r[medio] += monto; else r.otros += monto; };

    nVentas.forEach(x => { fila(x.dia).num_ventas = x.n; });
    ventas.forEach(x => {
      const r = fila(x.dia);
      const monto = parseFloat(x.monto) || 0;
      if (x.medio === 'cuenta_corriente') { r.cuenta_corriente += monto; return; }   // fiado: no entra plata
      if (x.medio === 'saldo_favor') return;                                          // credito que ya estaba
      r.cobranza_ventas += monto;
      porMedio(r, x.medio, monto);
    });
    ingresos.forEach(x => {
      const r = fila(x.dia);
      const monto = parseFloat(x.monto) || 0;
      if (x.tipo === 'cobro_cliente')        r.cobranza_deuda += monto;
      else if (x.tipo === 'vuelto_a_favor')  r.vuelto_favor   += monto;
      else                                   r.otros_ingresos += monto;
      porMedio(r, x.medio, monto);
    });
    egresos.forEach(x => { fila(x.dia).egresos += parseFloat(x.egresos) || 0; });
    redondeos.forEach(x => { fila(x.dia).descuento_redondeo += parseFloat(x.monto) || 0; });

    return Object.values(dias)
      .sort((a, b) => a.dia.localeCompare(b.dia))
      .map(r => {
        const total_recibido = r.cobranza_ventas + r.cobranza_deuda + r.vuelto_favor + r.otros_ingresos;
        return {
          ...r,
          total_recibido,
          neto: total_recibido - r.egresos,
          // lo que cambia el cajon en el dia: el efectivo que entro menos lo que salio
          efectivo_neto: r.efectivo - r.egresos,
        };
      });
  }

  function queryStockMuerto() {
    const sid    = state.sucursalId;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - state.diasSinMovimiento);
    const cutoffISO = cutoff.toISOString();

    return window.SGA_DB.query(`
      SELECT
        p.id,
        COALESCE((SELECT codigo FROM codigos_barras
                  WHERE producto_id = p.id AND es_principal = 1 LIMIT 1), '') AS codigo,
        p.nombre,
        COALESCE(cat.nombre, '') AS categoria,
        COALESCE(pr.razon_social, '') AS proveedor,
        COALESCE(s.cantidad, 0) AS stock_actual,
        p.costo,
        COALESCE(s.cantidad, 0) * p.costo AS costo_inmovilizado,
        MAX(v.fecha) AS ultima_venta
      FROM productos p
      LEFT JOIN categorias cat ON p.categoria_id = cat.id
      LEFT JOIN proveedores pr ON p.proveedor_principal_id = pr.id
      LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?
      LEFT JOIN venta_items vi ON vi.producto_id = p.id
      LEFT JOIN ventas v ON vi.venta_id = v.id
        AND v.estado = 'completada'
        AND v.sucursal_id = ?
      WHERE COALESCE(s.cantidad, 0) > 0
      GROUP BY p.id
      HAVING MAX(v.fecha) IS NULL OR MAX(v.fecha) < ?
      ORDER BY costo_inmovilizado DESC, ultima_venta ASC
    `, [sid, sid, cutoffISO]);
  }

  // Días sin modificar precio/costo: mismo dato (ultima_modificacion_precio)
  // que ya se actualiza en Compras, Editor de Producto, Familia y Operaciones
  // de Stock cada vez que cambia costo o precio_venta — no hace falta
  // trackear nada nuevo, solo mostrarlo. diasSinModificarPrecio = 0 muestra
  // TODOS los productos (sin filtrar), para ver el listado completo con sus
  // dos fechas sin importar cuándo fue el último cambio.
  //
  // Revisión de precios (pedido del usuario, 6/11/2026): además de las fechas,
  // cruza stock, unidades vendidas en una ventana de días, y la última compra
  // CONFIRMADA y no anulada (con si cambió el costo en esa compra y si el
  // precio se tocó desde entonces). `todos = true` ignora los filtros de
  // pantalla (días sin modificar y "solo con stock") para exportar el catálogo
  // completo. Orden por defecto = prioridad de revisión: con stock primero,
  // dentro de eso lo que más se vende.
  //
  // "Precio modificado desde esa compra" es una aproximación a propósito:
  // el sistema no guarda qué precio cambió en cada compra, solo la fecha del
  // último cambio de precio del producto (ultima_modificacion_precio).
  function queryPreciosEtiquetas(todos = false) {
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - state.diasSinModificarPrecio);
    const cutoffISO = cutoff.toISOString();
    const sinFiltro = todos || state.diasSinModificarPrecio === 0;
    const soloStock = !todos && state.soloConStockPrecio;
    const desdeVentas = new Date(Date.now() - state.ventasDiasPrecio * 86400000).toISOString();
    const sid = state.sucursalId;

    return window.SGA_DB.query(`
      SELECT
        p.id,
        COALESCE((SELECT codigo FROM codigos_barras
                  WHERE producto_id = p.id AND es_principal = 1 LIMIT 1), '') AS codigo,
        (SELECT GROUP_CONCAT(codigo, ';') FROM (
           SELECT codigo FROM codigos_barras WHERE producto_id = p.id
           ORDER BY es_principal DESC, codigo ASC)) AS todos_codigos,
        p.nombre,
        COALESCE(cat.nombre, '') AS categoria,
        COALESCE(pr.razon_social, '') AS proveedor,
        p.costo,
        p.markup_fijo,
        COALESCE(s.cantidad, 0) AS stock_actual,
        COALESCE(vt.cant, 0) AS cant_vendida,
        lc.fecha AS compra_fecha,
        lci.costo_modificado AS compra_costo_modificado,
        lci.costo_anterior AS compra_costo_anterior,
        lci.costo_unitario AS compra_costo,
        p.precio_venta,
        p.ultima_modificacion_precio,
        p.precio_revisado_en,
        MAX(COALESCE(p.ultima_modificacion_precio, ''), COALESCE(p.precio_revisado_en, '')) AS precio_confirmado,
        p.ultima_impresion_etiqueta,
        -- Misma condición que "Etiquetas sugeridas" (etiquetas.js): el precio
        -- cambió después de la última impresión, o nunca se imprimió. El
        -- REPLACE normaliza las marcas viejas guardadas con espacio en vez
        -- de T (ver CLAUDE.md, "etiquetas: auditoría de impresión...").
        CASE WHEN p.ultima_impresion_etiqueta IS NULL
                  OR p.ultima_modificacion_precio > REPLACE(p.ultima_impresion_etiqueta, ' ', 'T')
             THEN 1 ELSE 0 END AS pendiente_imprimir
      FROM productos p
      LEFT JOIN categorias cat ON p.categoria_id = cat.id
      LEFT JOIN proveedores pr ON p.proveedor_principal_id = pr.id
      LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?
      LEFT JOIN (
        SELECT vi.producto_id, SUM(vi.cantidad) AS cant
        FROM venta_items vi
        JOIN ventas v ON v.id = vi.venta_id
          AND v.estado = 'completada' AND v.sucursal_id = ? AND v.fecha >= ?
        GROUP BY vi.producto_id
      ) vt ON vt.producto_id = p.id
      LEFT JOIN compra_items lci ON lci.id = (
        SELECT ci.id FROM compra_items ci
        JOIN compras c ON c.id = ci.compra_id
        WHERE ci.producto_id = p.id
          AND c.anulada_en IS NULL
          AND COALESCE(c.estado, 'confirmada') = 'confirmada'
          AND COALESCE(ci.tipo, 'producto') = 'producto'
        ORDER BY c.fecha DESC, c.updated_at DESC LIMIT 1)
      LEFT JOIN compras lc ON lc.id = lci.compra_id
      WHERE p.activo = 1
        AND (? OR p.ultima_modificacion_precio IS NULL OR p.ultima_modificacion_precio < ?)
        AND (? = 0 OR COALESCE(s.cantidad, 0) > 0)
      ORDER BY (COALESCE(s.cantidad, 0) > 0) DESC, COALESCE(vt.cant, 0) DESC,
               COALESCE(s.cantidad, 0) DESC, p.nombre
    `, [sid, sid, desdeVentas, sinFiltro ? 1 : 0, cutoffISO, soloStock ? 1 : 0]);
  }

  // ── Precios y Etiquetas: cálculos derivados (los usan la pantalla y el export) ──

  const puedeVerCostos     = () => !!window.SGA_Permisos?.can('can_ver_costos');
  const puedeEditarPrecios = () => !!window.SGA_Permisos?.can('can_editar_productos');

  // true / false / null (null = nunca se compró). Aproximación: ver comentario
  // de queryPreciosEtiquetas().
  function precioTocadoDesdeCompra(r) {
    if (!r.compra_fecha) return null;
    return !!(r.ultima_modificacion_precio &&
              r.ultima_modificacion_precio.slice(0, 10) >= r.compra_fecha.slice(0, 10));
  }

  // Costo cambió en la última compra y el precio no se tocó desde entonces.
  function precioAtrasado(r) {
    return !!r.compra_costo_modificado && precioTocadoDesdeCompra(r) === false;
  }

  function margenPct(costo, precio) {
    const c = parseFloat(costo) || 0, p = parseFloat(precio) || 0;
    if (p <= 0 || c <= 0) return null;
    return (p - c) / p * 100;
  }

  // El resumen por persona y su detalle salen del MISMO filtro (período, sucursal y tipo)
  function filtroSalidas() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const sid   = state.sucursalId;

    const porTipo = !!TIPO_SALIDA_LABEL[state.tipoSalida];
    const raws = state.motivoSalida ? motivosCrudosDe(state.motivoSalida) : [];
    return {
      where: `ci.sucursal_id = ? AND ci.fecha >= ? AND ci.fecha < ?
              ${porTipo ? `AND ${SQL_TIPO_SALIDA} = ?` : ''}
              ${state.motivoSalida ? `AND ci.motivo IN (${raws.map(() => '?').join(',') || "''"})` : ''}`,
      params: [sid, desde, hasta, ...(porTipo ? [state.tipoSalida] : []), ...raws],
    };
  }

  // Motivos tal como los guardan los distintos caminos (más los que haya en la base)
  const MOTIVOS_CONOCIDOS = ['uso_interno', 'Consumo', 'muestra', 'limpieza', 'otro', 'rotura', 'Rotura',
    'vencimiento', 'ajuste', 'ajuste_negativo', 'Ajuste de stock',
    'Devolución — producto defectuoso', 'Devolución — producto vencido'];
  function motivosCrudos() {
    const enBase = (window.SGA_DB.query(`SELECT DISTINCT motivo FROM consumo_interno`) || [])
      .map(r => r.motivo).filter(Boolean);
    return [...new Set([...MOTIVOS_CONOCIDOS, ...enBase])];
  }
  // Varios motivos guardados distinto se muestran con el mismo nombre ('rotura' y 'Rotura'):
  // el filtro se hace por el nombre que ve el usuario.
  function motivosCrudosDe(etiqueta) {
    return motivosCrudos().filter(m => motivoSalida(m) === etiqueta);
  }

  function querySalidasStock() {
    const f = filtroSalidas();
    return window.SGA_DB.query(`
      SELECT
        u.id AS usuario_id,
        u.nombre AS usuario,
        COUNT(*) AS num_movimientos,
        SUM(ci.cantidad) AS cantidad_total,
        SUM(ci.cantidad * ci.costo_unitario) AS costo_total,
        SUM(ci.cantidad * ci.precio_venta_unitario) AS venta_total,
        SUM(CASE WHEN ${SQL_TIPO_SALIDA} = 'consumo' THEN ci.cantidad ELSE 0 END) AS cant_consumo,
        SUM(CASE WHEN ${SQL_TIPO_SALIDA} = 'rotura' THEN ci.cantidad ELSE 0 END) AS cant_rotura,
        SUM(CASE WHEN ${SQL_TIPO_SALIDA} = 'vencimiento' THEN ci.cantidad ELSE 0 END) AS cant_vencimiento,
        SUM(CASE WHEN ${SQL_TIPO_SALIDA} = 'ajuste' THEN ci.cantidad ELSE 0 END) AS cant_ajuste
      FROM consumo_interno ci
      JOIN usuarios u ON u.id = ci.usuario_id
      WHERE ${f.where}
      GROUP BY u.id
      ORDER BY costo_total DESC
    `, f.params);
  }

  function querySalidasDetalle() {
    const f = filtroSalidas();
    return window.SGA_DB.query(`
      SELECT ci.id, ci.fecha, ci.usuario_id, u.nombre AS usuario,
             reg.nombre AS registrado_por, ci.registrado_por_usuario_id,
             COALESCE(p.nombre, '(producto eliminado)') AS producto,
             (SELECT codigo FROM codigos_barras
               WHERE producto_id = ci.producto_id AND es_principal = 1 LIMIT 1) AS codigo,
             ci.motivo, ci.observaciones, ci.cantidad,
             ci.costo_unitario, ci.precio_venta_unitario,
             ci.cantidad * ci.costo_unitario AS costo_total,
             ci.cantidad * ci.precio_venta_unitario AS venta_total
      FROM consumo_interno ci
      JOIN usuarios u ON u.id = ci.usuario_id
      LEFT JOIN usuarios reg ON reg.id = ci.registrado_por_usuario_id
      LEFT JOIN productos p ON p.id = ci.producto_id
      WHERE ${f.where}
      ORDER BY ci.fecha DESC, producto
    `, f.params);
  }

  const motivoSalida = (m) => MOTIVO_SALIDA_LABEL[m] || m || '—';

  // Quién lo cargó, solo cuando no es la misma persona a la que se le atribuye
  const cargadoPorOtro = (d) =>
    d.registrado_por && d.registrado_por_usuario_id !== d.usuario_id ? d.registrado_por : '';

  // El detalle que se está viendo: todo, o el de la persona elegida en el resumen
  const salidasVisibles = () => (state.salidasDetalle || [])
    .filter(d => !state.salidasPersona || d.usuario_id === state.salidasPersona);

  function renderSalidasDetalle() {
    const filas = salidasVisibles();
    if (!filas.length) return '';
    const persona = state.salidasPersona ? filas[0].usuario : '';
    const suma = (campo) => filas.reduce((s, d) => s + (d[campo] || 0), 0);
    return `
      <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:4px 20px 10px">
        <strong>Detalle — ${persona ? esc(persona) : 'todas las personas'} (${filas.length})</strong>
        ${persona ? '<button class="btn btn-sm" id="inf-sal-todas">Ver todas las personas</button>'
          : '<span class="text-muted" style="font-size:12px">Clic en una persona de arriba para ver solo lo suyo</span>'}
      </div>
      <div class="inf-table-wrap">
        <table class="inf-table" id="inf-sal-tabla">
          <thead><tr>
            <th>Fecha</th><th>Producto</th><th>Motivo</th><th class="num">Cantidad</th>
            <th class="num">Costo unitario</th><th class="num">Valor a costo</th>
            <th class="num">Valor a precio de venta</th><th>Persona</th><th>Observaciones</th>
          </tr></thead>
          <tbody>
            ${filas.map(d => `
              <tr>
                <td style="white-space:nowrap">${esc(fmtFechaHora(d.fecha))}</td>
                <td><strong>${esc(d.producto)}</strong>
                  ${d.codigo ? `<div class="text-muted mono" style="font-size:11px">${esc(d.codigo)}</div>` : ''}</td>
                <td>${esc(motivoSalida(d.motivo))}</td>
                <td class="num bold">${fmtNum(d.cantidad, Number.isInteger(d.cantidad) ? 0 : 2)}</td>
                <td class="num">${fmtPeso(d.costo_unitario)}</td>
                <td class="num">${fmtPeso(d.costo_total)}</td>
                <td class="num">${fmtPeso(d.venta_total)}</td>
                <td>${esc(d.usuario)}${cargadoPorOtro(d)
                  ? `<div class="text-muted" style="font-size:11px">cargó ${esc(cargadoPorOtro(d))}</div>` : ''}</td>
                <td>${esc(d.observaciones || '')}</td>
              </tr>`).join('')}
          </tbody>
          <tfoot><tr>
            <td colspan="3">TOTAL</td>
            <td class="num">${fmtNum(suma('cantidad'), 2)}</td>
            <td></td>
            <td class="num bold">${fmtPeso(suma('costo_total'))}</td>
            <td class="num">${fmtPeso(suma('venta_total'))}</td>
            <td colspan="2"></td>
          </tr></tfoot>
        </table>
      </div>`;
  }

  function attachSalidasListeners() {
    const detalle = ge('inf-sal-detalle');
    if (!detalle) return;
    const elegir = (id) => {
      state.salidasPersona = id;
      detalle.innerHTML = renderSalidasDetalle();
      document.querySelectorAll('.inf-sal-persona').forEach(tr => {
        const activa = tr.dataset.id === id;
        tr.style.background = activa ? 'var(--color-primary-light)' : '';
        tr.querySelector('button').setAttribute('aria-pressed', activa);
      });
      ge('inf-sal-todas')?.addEventListener('click', () => elegir(null));
    };
    document.querySelectorAll('.inf-sal-persona').forEach(tr => tr.addEventListener('click', () => {
      elegir(state.salidasPersona === tr.dataset.id ? null : tr.dataset.id);
      if (state.salidasPersona) detalle.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }));
  }

  // ── INIT ──────────────────────────────────────────────────────────────────────

  function init() {
    state.user       = window.SGA_Auth.getCurrentUser();
    state.sucursalId = state.user?.sucursal_id || 1;
    state.desde      = defaultDesde();
    state.hasta      = defaultHasta();

    // state.reporte puede venir de una sesión anterior (otro usuario, u otro
    // permiso) — si no está entre los habilitados para ESTE usuario, se cae
    // al primero que sí lo esté (o queda sin reporte si no tiene ninguno).
    const permitidos = reportesPermitidos();
    if (!permitidos.some(r => r.id === state.reporte)) {
      state.reporte = permitidos[0]?.id || null;
    }
    // El bloque mobile (Admin-POS en celular) es el informe "Ventas por Vendedor": solo se arma
    // si el usuario tiene ESE permiso (antes aparecia con cualquier informe habilitado).
    const mobileVendedor = permitidos.some(r => r.id === 'ventas_vendedor');

    const root = ge('inf-root');
    if (!root) return;

    root.innerHTML = renderShell();
    attachListeners();

    // Admin-POS mobile — ver renderShell() .inf-mobile-only. Se calcula
    // siempre (no solo si la pantalla es angosta): es CSS quien decide qué
    // bloque se ve, así que no hace falta detectar el ancho acá ni
    // recalcular en un resize.
    if (mobileVendedor) {
      state.mobilePeriod = 'mes';
      setMobilePeriod('mes');
      attachMobileListeners();
    }
  }

  // ── ADMIN-POS MOBILE: VENTAS POR VENDEDOR SIMPLIFICADO ──────────────────────

  function setMobilePeriod(period) {
    const now = new Date();
    if (period === 'hoy') {
      state.desde = defaultHasta();
      state.hasta = defaultHasta();
    } else if (period === 'semana') {
      const mon = new Date(now);
      mon.setDate(now.getDate() - now.getDay() + (now.getDay() === 0 ? -6 : 1));
      state.desde = mon.toISOString().slice(0, 10);
      state.hasta = defaultHasta();
    } else if (period === 'mes') {
      state.desde = defaultDesde();
      state.hasta = defaultHasta();
    }
    state.mobilePeriod = period;
    const mesInput = ge('inf-m-mes-input');
    if (mesInput) mesInput.style.display = 'none';
    renderMobileVentasVendedor();
    syncMobileChips();
  }

  function syncMobileChips() {
    document.querySelectorAll('.inf-m-chip').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.mperiod === state.mobilePeriod);
    });
  }

  function attachMobileListeners() {
    document.querySelectorAll('.inf-m-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.dataset.mperiod === 'elegir-mes') {
          const input = ge('inf-m-mes-input');
          if (!input) return;
          const now = new Date();
          input.max = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
          if (!input.value) input.value = input.max;
          input.style.display = 'block';
          input.focus();
          return; // el período se fija recién con el 'change' del mes elegido
        }
        setMobilePeriod(btn.dataset.mperiod);
      });
    });

    ge('inf-m-mes-input')?.addEventListener('change', (e) => {
      if (!e.target.value) return;
      const [y, m] = e.target.value.split('-').map(Number);
      const first   = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastStr = new Date(y, m, 0).toISOString().slice(0, 10); // día 0 del mes siguiente = último día de este
      const todayStr = defaultHasta();
      state.desde = first;
      state.hasta = lastStr > todayStr ? todayStr : lastStr; // nunca pedir fechas futuras
      state.mobilePeriod = 'elegir-mes';
      renderMobileVentasVendedor();
      syncMobileChips();
    });

    syncMobileChips();
  }

  function renderMobileVentasVendedor() {
    const kpisEl = ge('inf-m-kpis');
    const vendEl = ge('inf-m-vendedores');
    if (!kpisEl || !vendEl) return;

    // queryVentasVendedor() lee state.desde/state.hasta/state.sucursalId —
    // misma función y misma fórmula que el reporte de escritorio, nada
    // nuevo que calcular acá.
    const rows = queryVentasVendedor();
    const totNeto = rows.reduce((s, r) => s + (r.total_neto || 0), 0);
    const totTxns = rows.reduce((s, r) => s + (r.num_ventas || 0), 0);
    const ticketProm = totTxns ? totNeto / totTxns : 0;

    kpisEl.innerHTML = `
      <div class="inf-m-kpi inf-m-kpi-wide"><div class="l">Total neto</div><div class="v">${fmtPeso(totNeto)}</div></div>
      <div class="inf-m-kpi"><div class="l">Transacciones</div><div class="v">${fmtNum(totTxns)}</div></div>
      <div class="inf-m-kpi"><div class="l">Ticket prom.</div><div class="v">${fmtPeso(ticketProm)}</div></div>
    `;

    if (!rows.length) {
      vendEl.innerHTML = `
        <div class="inf-empty-state">
          <div class="inf-empty-icon">📊</div>
          <p>Sin ventas en este período.</p>
        </div>`;
      return;
    }

    vendEl.innerHTML = rows.map(r => {
      const ticket = r.num_ventas ? r.total_neto / r.num_ventas : 0;
      return `
        <div class="inf-m-vend-card">
          <div>
            <div class="nombre">${esc(r.vendedor)}</div>
            <div class="tx">${fmtNum(r.num_ventas)} venta${r.num_ventas !== 1 ? 's' : ''}</div>
          </div>
          <div class="amt">
            <div class="neto">${fmtPeso(r.total_neto)}</div>
            <div class="tick">tkt ${fmtPeso(ticket)}</div>
          </div>
        </div>`;
    }).join('');
  }

  function renderShell() {
    const permitidos = reportesPermitidos();
    if (!permitidos.length) {
      return `
        <div class="inf-toolbar">
          <h2 class="inf-title">📊 Informes</h2>
        </div>
        <div id="inf-results" class="inf-results-area">
          <div class="inf-empty-state">
            <div class="inf-empty-icon">📊</div>
            <p>No tenés ningún informe habilitado. Pedile al administrador que te habilite alguno desde Usuarios.</p>
          </div>
        </div>
      `;
    }

    return `
      <div class="inf-toolbar">
        <h2 class="inf-title">📊 Informes</h2>
        <div class="inf-toolbar-controls">
          <div class="inf-control-group">
            <label>Reporte</label>
            <select id="inf-sel-reporte" class="inf-select">
              ${permitidos.map(r => `<option value="${r.id}"${r.id === state.reporte ? ' selected' : ''}>${r.label}</option>`).join('')}
            </select>
          </div>
          <div class="inf-control-group">
            <label>Desde</label>
            <input type="date" id="inf-desde" class="inf-date" value="${state.desde}">
          </div>
          <div class="inf-control-group">
            <label>Hasta</label>
            <input type="date" id="inf-hasta" class="inf-date" value="${state.hasta}">
          </div>
          <div class="inf-quick-btns">
            <button class="btn btn-xs" data-period="week">Sem.</button>
            <button class="btn btn-xs" data-period="month">Este mes</button>
            <button class="btn btn-xs" data-period="prev-month">Mes ant.</button>
            <button class="btn btn-xs" data-period="year">Este año</button>
          </div>
          <button id="inf-btn-generar" class="btn btn-primary">Generar</button>
        </div>
      </div>
      <div id="inf-extra-bar"></div>
      <div id="inf-results" class="inf-results-area">
        <div class="inf-empty-state">
          <div class="inf-empty-icon">📊</div>
          <p>Seleccioná un reporte y período, luego presioná <strong>Generar</strong>.</p>
        </div>
      </div>

      <!-- Admin-POS mobile: un solo reporte, sin selector — ver CSS
           .inf-mobile-only (BACKLOG.md, "Admin-POS responsive"). Solo se dibuja con el
           permiso de ESE informe (can_informes_ventas_vendedor). -->
      ${permitidos.some(r => r.id === 'ventas_vendedor') ? `<div class="inf-mobile-only">
        <div class="inf-m-header"><h2>📊 Ventas por Vendedor</h2></div>
        <div class="inf-m-periods">
          <button class="inf-m-chip" data-mperiod="hoy">Hoy</button>
          <button class="inf-m-chip" data-mperiod="semana">Esta semana</button>
          <button class="inf-m-chip" data-mperiod="mes">Este mes</button>
          <button class="inf-m-chip" data-mperiod="elegir-mes">Elegir mes</button>
        </div>
        <input type="month" id="inf-m-mes-input" class="inf-m-mes-input">
        <div id="inf-m-kpis" class="inf-m-kpis"></div>
        <div id="inf-m-vendedores" class="inf-m-vendedores"></div>
      </div>` : ''}
    `;
  }

  function updateExtraBar() {
    const bar = ge('inf-extra-bar');
    if (!bar) return;
    if (state.reporte === 'stock_muerto') {
      bar.innerHTML = `
        <div class="inf-extra-bar-inner">
          <label>Días sin movimiento</label>
          <select id="inf-dias-sin-mov" class="inf-select" style="min-width:120px">
            ${[30,60,90,180,365].map(d =>
              `<option value="${d}"${d === state.diasSinMovimiento ? ' selected' : ''}>${d} días</option>`
            ).join('')}
          </select>
        </div>
      `;
      ge('inf-dias-sin-mov')?.addEventListener('change', e => {
        state.diasSinMovimiento = Number(e.target.value);
      });
    } else if (state.reporte === 'precios_etiquetas') {
      bar.innerHTML = `
        <div class="inf-extra-bar-inner">
          <label>Sin cambios de precio</label>
          <select id="inf-dias-sin-precio" class="inf-select" style="min-width:180px">
            <option value="0"${state.diasSinModificarPrecio === 0 ? ' selected' : ''}>Todos los productos</option>
            ${[30,60,90,180,365].map(d =>
              `<option value="${d}"${d === state.diasSinModificarPrecio ? ' selected' : ''}>Hace ${d}+ días</option>`
            ).join('')}
          </select>
          <label style="margin-left:16px">Ventas de los últimos</label>
          <select id="inf-dias-ventas-precio" class="inf-select" style="min-width:110px">
            ${[30,60,90,180,365].map(d =>
              `<option value="${d}"${d === state.ventasDiasPrecio ? ' selected' : ''}>${d} días</option>`
            ).join('')}
          </select>
          <label style="margin-left:16px;display:inline-flex;align-items:center;gap:6px">
            <input type="checkbox" id="inf-solo-stock-precio"${state.soloConStockPrecio ? ' checked' : ''}>
            Solo con stock
          </label>
        </div>
      `;
      ge('inf-dias-sin-precio')?.addEventListener('change', e => {
        state.diasSinModificarPrecio = Number(e.target.value);
      });
      ge('inf-dias-ventas-precio')?.addEventListener('change', e => {
        state.ventasDiasPrecio = Number(e.target.value);
      });
      ge('inf-solo-stock-precio')?.addEventListener('change', e => {
        state.soloConStockPrecio = e.target.checked;
      });
    } else if (state.reporte === 'codigos_proveedor') {
      CodigosProveedor.barraFiltros(bar);
    } else if (state.reporte === 'salidas_stock') {
      bar.innerHTML = `
        <div class="inf-extra-bar-inner">
          <label>Tipo de salida</label>
          <select id="inf-tipo-salida" class="inf-select" style="min-width:160px">
            <option value="todos"${state.tipoSalida === 'todos' ? ' selected' : ''}>Todos</option>
            <option value="consumo"${state.tipoSalida === 'consumo' ? ' selected' : ''}>Consumo Interno</option>
            <option value="rotura"${state.tipoSalida === 'rotura' ? ' selected' : ''}>Rotura</option>
            <option value="vencimiento"${state.tipoSalida === 'vencimiento' ? ' selected' : ''}>Vencimiento</option>
            <option value="ajuste"${state.tipoSalida === 'ajuste' ? ' selected' : ''}>Ajuste de stock</option>
          </select>
          <label style="margin-left:16px">Motivo</label>
          <select id="inf-motivo-salida" class="inf-select" style="min-width:200px">
            <option value="">Todos</option>
            ${[...new Set(motivosCrudos().map(motivoSalida))].sort((a, b) => a.localeCompare(b, 'es'))
              .map(l => `<option value="${esc(l)}"${state.motivoSalida === l ? ' selected' : ''}>${esc(l)}</option>`).join('')}
          </select>
        </div>
      `;
      ge('inf-tipo-salida')?.addEventListener('change', e => {
        state.tipoSalida = e.target.value;
      });
      ge('inf-motivo-salida')?.addEventListener('change', e => {
        state.motivoSalida = e.target.value;
      });
    } else if (state.reporte === 'aging_cc') {
      bar.innerHTML = `
        <div class="inf-extra-bar-inner" style="font-size:13px;color:var(--color-text-secondary)">
          Este reporte no usa filtro de período — muestra el estado actual de todas las cuentas corrientes con saldo deudor.
        </div>
      `;
    } else {
      bar.innerHTML = '';
    }
  }

  function attachListeners() {
    ge('inf-btn-generar')?.addEventListener('click', generar);
    ge('inf-sel-reporte')?.addEventListener('change', e => {
      state.reporte = e.target.value;
      updateExtraBar();
    });
    ge('inf-desde')?.addEventListener('change', e => { state.desde = e.target.value; });
    ge('inf-hasta')?.addEventListener('change', e => { state.hasta = e.target.value; });
    document.querySelectorAll('[data-period]').forEach(btn => {
      btn.addEventListener('click', () => setQuickPeriod(btn.dataset.period));
    });
  }

  function setQuickPeriod(period) {
    const now = new Date();
    if (period === 'week') {
      const mon = new Date(now);
      mon.setDate(now.getDate() - now.getDay() + (now.getDay() === 0 ? -6 : 1));
      state.desde = mon.toISOString().slice(0, 10);
      state.hasta = now.toISOString().slice(0, 10);
    } else if (period === 'month') {
      state.desde = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
      state.hasta = defaultHasta();
    } else if (period === 'prev-month') {
      const pm     = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const pmLast = new Date(now.getFullYear(), now.getMonth(), 0);
      state.desde  = pm.toISOString().slice(0, 10);
      state.hasta  = pmLast.toISOString().slice(0, 10);
    } else if (period === 'year') {
      state.desde = `${now.getFullYear()}-01-01`;
      state.hasta = defaultHasta();
    }
    if (ge('inf-desde')) ge('inf-desde').value = state.desde;
    if (ge('inf-hasta')) ge('inf-hasta').value = state.hasta;
    generar();
  }

  function generar() {
    const resultsEl = ge('inf-results');
    if (!resultsEl) return;

    state.reporte = ge('inf-sel-reporte')?.value || state.reporte;
    state.desde   = ge('inf-desde')?.value       || state.desde;
    state.hasta   = ge('inf-hasta')?.value        || state.hasta;

    const needsPeriod = !['aging_cc', 'stock_muerto', 'sustitutos_grupos', 'precios_etiquetas'].includes(state.reporte);
    if (needsPeriod && (!state.desde || !state.hasta)) {
      resultsEl.innerHTML = `<div class="inf-error">Seleccioná el período completo.</div>`;
      return;
    }
    if (needsPeriod && state.desde > state.hasta) {
      resultsEl.innerHTML = `<div class="inf-error">La fecha de inicio debe ser anterior o igual a la fecha de fin.</div>`;
      return;
    }

    resultsEl.innerHTML = `<div class="inf-loading">Generando reporte...</div>`;

    setTimeout(() => {
      try {
        switch (state.reporte) {
          case 'ventas_producto':
            state.data = queryVentasProducto();
            resultsEl.innerHTML = renderVentasProducto(state.data);
            break;
          case 'analitica_producto':
            state.data = queryVentasProducto();
            resultsEl.innerHTML = renderAnaliticaProductos(state.data);
            break;
          case 'ventas_transaccion':
            state.data = queryVentasTransaccion();
            resultsEl.innerHTML = renderVentasTransaccion(state.data);
            break;
          case 'ventas_lineas':
            state.data = queryVentasLineas();
            resultsEl.innerHTML = renderVentasLineas(state.data);
            break;
          case 'iva_cobros':
            state.data = queryIvaCobros();
            resultsEl.innerHTML = renderIvaCobros(state.data);
            break;
          case 'compras_proveedor':
            state.data = queryComprasProveedor();
            resultsEl.innerHTML = renderComprasProveedor(state.data);
            break;
          case 'quiebres_stock':
            state.data = queryQuiebresStock();
            resultsEl.innerHTML = renderQuiebresStock(state.data);
            break;
          case 'control_stock':
            state.data = queryControlStock();
            resultsEl.innerHTML = renderControlStock(state.data);
            break;
          case 'ventas_vendedor':
            state.data = queryVentasVendedor();
            resultsEl.innerHTML = renderVentasVendedor(state.data);
            break;
          case 'aging_cc':
            state.data = queryAgingCC();
            resultsEl.innerHTML = renderAgingCC(state.data);
            break;
          case 'resumen_diario':
            state.data = queryResumenDiario();
            resultsEl.innerHTML = renderResumenDiario(state.data);
            break;
          case 'stock_muerto':
            state.data = queryStockMuerto();
            resultsEl.innerHTML = renderStockMuerto(state.data);
            break;
          case 'salidas_stock':
            state.data = querySalidasStock();
            state.salidasDetalle = querySalidasDetalle();
            state.salidasPersona = null;
            resultsEl.innerHTML = renderSalidasStock(state.data);
            break;
          case 'sustitutos_grupos':
            state.data = queryGruposSustitutos();
            resultsEl.innerHTML = renderGruposSustitutos(state.data);
            break;
          case 'precios_etiquetas':
            state.data = queryPreciosEtiquetas();
            // Al volver a generar se conservan los filtros puestos; la lista se recalcula.
            state.pe.vista = null;
            resultsEl.innerHTML = renderPreciosEtiquetas(state.data);
            break;
          case 'bajas_precio':
            state.data = queryBajasPrecio();
            resultsEl.innerHTML = renderBajasPrecio(state.data);
            break;
          case 'codigos_proveedor':
            CodigosProveedor.montar(resultsEl, { sucursalId: state.sucursalId });
            break;
          case 'accesos_usuarios':
            state.data = queryAccesosUsuarios();
            resultsEl.innerHTML = renderAccesosUsuarios(state.data);
            break;
          default:
            resultsEl.innerHTML = `<div class="inf-error">Reporte no reconocido.</div>`;
        }
        attachExportListeners();
        attachControlStockListeners();
        attachBajasListeners();
        attachQuiebresListeners();
        attachSalidasListeners();
      } catch (e) {
        console.error('[Informes]', e);
        resultsEl.innerHTML = `<div class="inf-error">Error al generar el reporte: ${esc(e.message)}</div>`;
      }
    }, 0);
  }

  // ── SHARED COMPONENTS ─────────────────────────────────────────────────────────

  function reportHeader(titulo, sinExport = false) {
    const exportBtns = sinExport ? '' : `
      <div class="inf-export-btns">
        <button id="inf-btn-excel" class="btn btn-sm inf-btn-excel">↓ Excel</button>
        <button id="inf-btn-csv"   class="btn btn-sm">↓ CSV</button>
      </div>
    `;
    return `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>${esc(titulo)}</h3>
          <span class="inf-periodo">Período: ${esc(fmtPeriodo())}</span>
        </div>
        ${exportBtns}
      </div>
    `;
  }

  // ── REPORT: Accesos de Usuarios ───────────────────────────────────────────────
  // Una fila por SESIÓN: quién inició, cuándo, en qué superficie/equipo, y quién y cómo la cerró.
  // Sale de accesos_usuarios (eventos login / logout / logout_auto, ver auth.js). Los eventos se
  // emparejan por equipo+superficie: un login sin logout antes del siguiente login del mismo equipo
  // = se cerró sin pasar por "Salir" (cerrar la pestaña / apagar la compu no deja evento).
  const COMO_CIERRE = {
    logout:      'Salir (manual)',
    logout_auto: 'Automático (cambio de jornada)',
    sin_cierre:  'Sin cierre registrado',
    abierta:     'Sin cierre registrado (sigue abierta o se cerró sin Salir)',
  };

  function queryAccesosUsuarios() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    // Se leen eventos desde el inicio del período hasta HOY (no solo hasta `hasta`): el cierre de
    // una sesión iniciada dentro del período puede ocurrir después.
    const ev = window.SGA_DB.query(`
      SELECT a.id, a.evento, a.fecha, a.superficie, a.dispositivo_id, a.motivo, a.usuario_id,
             COALESCE(u.nombre, CASE WHEN a.usuario_id IS NULL THEN '' ELSE '(usuario borrado)' END) AS usuario
        FROM accesos_usuarios a LEFT JOIN usuarios u ON u.id = a.usuario_id
       WHERE a.fecha >= ?
       ORDER BY a.fecha, a.rowid`, [desde]);

    const abiertas = {};  // equipo|superficie -> sesión abierta
    const sesiones = [];
    const clave = (e) => (e.dispositivo_id || '?') + '|' + (e.superficie || '?');
    for (const e of ev) {
      const k = clave(e);
      if (e.evento === 'login') {
        if (abiertas[k]) {                       // el anterior nunca se cerró: se cerró sin Salir
          abiertas[k].como = 'sin_cierre';
          abiertas[k].siguiente = e;
          sesiones.push(abiertas[k]);
        }
        abiertas[k] = { inicio: e, cierre: null, como: 'abierta', siguiente: null };
      } else {                                   // logout / logout_auto
        if (abiertas[k]) {
          abiertas[k].cierre = e; abiertas[k].como = e.evento;
          sesiones.push(abiertas[k]); delete abiertas[k];
        } else {                                 // el login fue antes del período
          sesiones.push({ inicio: null, cierre: e, como: e.evento, siguiente: null });
        }
      }
    }
    Object.values(abiertas).forEach(sn => sesiones.push(sn));

    return sesiones
      .filter(sn => {
        const f = (sn.inicio || sn.cierre).fecha;
        return f >= desde && f < hasta;
      })
      .map(sn => {
        const ref = sn.inicio || sn.cierre;
        const dur = (sn.inicio && sn.cierre)
          ? Math.max(0, Math.round((new Date(sn.cierre.fecha) - new Date(sn.inicio.fecha)) / 60000)) : null;
        return {
          usuario:     sn.inicio ? sn.inicio.usuario : '—',
          cerro:       sn.cierre ? sn.cierre.usuario : '',
          superficie:  ref.superficie === 'admin-pos' ? 'Admin-POS' : ref.superficie === 'pos' ? 'POS' : (ref.superficie || ''),
          equipo:      (ref.dispositivo_id || '').slice(0, 6),
          inicio:      sn.inicio ? sn.inicio.fecha : null,
          cierre:      sn.cierre ? sn.cierre.fecha : null,
          duracion_min: dur,
          como:        sn.como,
          siguiente:   sn.siguiente ? `${sn.siguiente.usuario} (${new Date(sn.siguiente.fecha).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' })})` : '',
        };
      })
      .sort((a, b) => ((b.inicio || b.cierre) || '').localeCompare((a.inicio || a.cierre) || ''));
  }

  const fmtFechaHora = (iso) => iso
    ? new Date(iso).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' }) : '—';
  const fmtDuracion = (min) => {
    if (min == null) return '—';
    const h = Math.floor(min / 60), m = min % 60;
    return h ? `${h} h ${String(m).padStart(2, '0')} min` : `${m} min`;
  };

  function renderAccesosUsuarios(rows) {
    const usuarios = new Set(rows.map(r => r.usuario).filter(u => u && u !== '—'));
    const nSalir   = rows.filter(r => r.como === 'logout').length;
    const nAuto    = rows.filter(r => r.como === 'logout_auto').length;
    const nSin     = rows.filter(r => r.como === 'sin_cierre' || r.como === 'abierta').length;
    return `
      ${reportHeader('Accesos de Usuarios')}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Sesiones</div><div class="inf-kpi-value">${fmtNum(rows.length)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Usuarios distintos</div><div class="inf-kpi-value">${fmtNum(usuarios.size)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Cerradas con Salir</div><div class="inf-kpi-value">${fmtNum(nSalir)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Cierre automático (jornada)</div><div class="inf-kpi-value">${fmtNum(nAuto)}</div></div>
        <div class="inf-kpi ${nSin ? 'highlight' : ''}"><div class="inf-kpi-label">Sin cierre registrado</div><div class="inf-kpi-value">${fmtNum(nSin)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay inicios de sesión registrados en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Usuario</th><th>Superficie</th><th>Equipo</th>
              <th>Inicio</th><th>Cierre</th><th class="num">Duración</th>
              <th>Cerró</th><th>Cómo se cerró</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => `
                <tr>
                  <td><strong>${esc(r.usuario)}</strong></td>
                  <td>${esc(r.superficie)}</td>
                  <td title="Código del navegador/equipo que generó el evento">${esc(r.equipo)}</td>
                  <td>${r.inicio ? esc(fmtFechaHora(r.inicio)) : '<span class="text-muted">antes del período</span>'}</td>
                  <td>${r.cierre ? esc(fmtFechaHora(r.cierre)) : '—'}</td>
                  <td class="num">${esc(fmtDuracion(r.duracion_min))}</td>
                  <td>${esc(r.cerro)}</td>
                  <td>${esc(COMO_CIERRE[r.como] || r.como)}${r.siguiente ? `<br><small class="text-muted">siguiente ingreso en ese equipo: ${esc(r.siguiente)}</small>` : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <p class="text-muted" style="padding:0 20px 16px;font-size:12px">
          El sistema no puede detectar que se cerró la pestaña o se apagó la compu: una sesión "sin cierre registrado"
          es una que no pasó por <em>Salir</em> ni venció por cambio de jornada (7 am). El registro empezó el día en que se
          activó esta función: no hay datos de accesos anteriores.
        </p>`}
    `;
  }

  // ── REPORT: Controles de Stock (cálculo y PDF en control_stock_informe.js) ────
  function queryControlStock() {
    return ControlStockInforme.analizar({
      sucursalId: state.sucursalId || state.user?.sucursal_id || '1',
      desde: toUTC(state.desde), hasta: toUTC(addOneDay(state.hasta)), tandaId: state.controlTanda,
    });
  }

  function renderControlStock(d) {
    return `
      ${reportHeader('Controles de Stock')}
      <div style="display:flex;gap:10px;align-items:center;padding:8px 20px;flex-wrap:wrap;">
        <select id="inf-control-tanda" style="width:auto;" aria-label="Tanda">
          <option value="">Todas las tandas del período</option>
          ${d.tandas.map(t => `<option value="${esc(t.id)}" ${t.id === d.tandaId ? 'selected' : ''}>Tanda del ${esc(fmtFechaHora(t.inicio))}</option>`).join('')}
        </select>
        <button id="inf-btn-pdf" class="btn btn-sm btn-primary">↓ PDF</button>
      </div>
      <div style="padding:0 20px 16px;">${ControlStockInforme.cuerpoHTML(d)}</div>`;
  }

  function attachControlStockListeners() {
    ge('inf-control-tanda')?.addEventListener('change', e => { state.controlTanda = e.target.value; generar(); });
    // La impresión del navegador permite "Guardar como PDF". Se llama por window para que un test la espíe.
    ge('inf-btn-pdf')?.addEventListener('click', () =>
      (window.SGA_Impresion || Impresion).imprimirHTML(ControlStockInforme.documento(state.data, `Período: ${fmtPeriodo()}`)));
  }

  // ── REPORT: Bajas de Precio (etiquetas de oferta) ─────────────────────────────
  // Productos cuyo precio de venta BAJÓ en el período, para elegir cuáles etiquetas imprimir, en
  // formato Promoción (precio anterior tachado + % de descuento) o normal. Sale de precios_historial
  // (registra cada cambio desde el 9/11/2026). "Antes" = el precio que tenía al empezar el período;
  // entra solo si quedó más barato al final del período Y sigue más barato hoy (la etiqueta muestra
  // el precio de hoy).
  function queryBajasPrecio() {
    const desde = toUTC(state.desde);
    const hasta = toUTC(addOneDay(state.hasta));
    const filas = window.SGA_DB.query(`
      SELECT producto_id, fecha, precio_anterior, precio_nuevo
        FROM precios_historial
       WHERE fecha >= ? AND fecha < ?
         AND precio_anterior IS NOT NULL
         AND ABS(COALESCE(precio_anterior, 0) - COALESCE(precio_nuevo, 0)) > 0.001
       ORDER BY fecha, rowid`, [desde, hasta]);

    const porProd = new Map();
    for (const f of filas) {
      let x = porProd.get(f.producto_id);
      if (!x) porProd.set(f.producto_id, x = { antes: f.precio_anterior, despues: f.precio_nuevo, fechaBaja: null });
      x.despues = f.precio_nuevo;
      if (f.precio_nuevo < f.precio_anterior) x.fechaBaja = f.fecha;
    }

    const ids = [...porProd.keys()].filter(id => porProd.get(id).despues < porProd.get(id).antes - 0.001);
    const out = [];
    for (const id of ids) {
      const x = porProd.get(id);
      const p = window.SGA_DB.query(`
        SELECT p.nombre, p.precio_venta, p.activo, p.ultima_impresion_etiqueta, p.ultima_modificacion_precio,
               COALESCE((SELECT codigo FROM codigos_barras WHERE producto_id = p.id
                          ORDER BY es_principal DESC, codigo LIMIT 1), '') AS codigo,
               COALESCE((SELECT SUM(cantidad) FROM stock WHERE producto_id = p.id AND sucursal_id = ?), 0) AS stock_actual
          FROM productos p WHERE p.id = ?`, [state.sucursalId, id])[0];
      if (!p || !p.activo) continue;
      const actual = parseFloat(p.precio_venta) || 0;
      if (actual <= 0 || actual >= x.antes - 0.001) continue;
      out.push({
        id, nombre: p.nombre, codigo: p.codigo, precio_antes: x.antes, precio_actual: actual,
        baja_pct: (1 - actual / x.antes) * 100, fecha_baja: x.fechaBaja,
        stock_actual: p.stock_actual, ultima_impresion: p.ultima_impresion_etiqueta,
        // true = ya se imprimió una etiqueta después del último cambio de precio
        etiqueta_al_dia: !!p.ultima_impresion_etiqueta &&
          !((p.ultima_modificacion_precio || '') > String(p.ultima_impresion_etiqueta).replace(' ', 'T')),
      });
    }
    return out.sort((a, b) => b.baja_pct - a.baja_pct || a.nombre.localeCompare(b.nombre));
  }

  const puedeImprimirEtiquetas = () => !!window.SGA_Permisos?.can('can_etiquetas');

  function renderBajasPrecio(rows) {
    const conStock = rows.filter(r => r.stock_actual > 0).length;
    const imprime = puedeImprimirEtiquetas();
    return `
      ${reportHeader('Bajas de Precio')}
      <div class="inf-kpi-row">
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Productos que bajaron</div><div class="inf-kpi-value">${fmtNum(rows.length)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Con stock</div><div class="inf-kpi-value">${fmtNum(conStock)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Etiqueta sin actualizar</div><div class="inf-kpi-value">${fmtNum(rows.filter(r => !r.etiqueta_al_dia).length)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">Ningún producto bajó de precio en el período seleccionado. El historial de precios se registra desde el 9/11/2026.</div>` : `
        <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;padding:10px 20px;">
          ${imprime ? `
            <strong style="font-size:13px">Formato de etiqueta:</strong>
            <label style="font-size:13px"><input type="radio" name="inf-bajas-formato" value="promo"${state.bajasFormato === 'promo' ? ' checked' : ''}> 🏷️ Promoción (oferta)</label>
            <label style="font-size:13px"><input type="radio" name="inf-bajas-formato" value="normal"${state.bajasFormato === 'normal' ? ' checked' : ''}> Normal</label>
            <button id="inf-bajas-imprimir" class="btn btn-primary" disabled>🖨️ Imprimir etiquetas</button>
          ` : `<span style="font-size:13px;color:var(--color-text-secondary)">Para imprimir etiquetas hace falta el permiso “Imprimir etiquetas”.</span>`}
          <label style="font-size:13px;margin-left:auto"><input type="checkbox" id="inf-bajas-solo-stock"${state.bajasSoloStock ? ' checked' : ''}> Solo con stock</label>
        </div>
        <div id="inf-bajas-aviso"></div>
        <div class="inf-table-wrap">
          <table class="inf-table" id="inf-bajas-tabla">
            <thead><tr>
              ${imprime ? '<th style="width:34px"><input type="checkbox" id="inf-bajas-todos" title="Seleccionar todos los visibles" aria-label="Seleccionar todos"></th>' : ''}
              <th>Producto</th><th>Código</th>
              <th class="num">Antes</th><th class="num">Ahora</th><th class="num">Baja</th>
              <th>Fecha de la baja</th><th class="num">Stock</th><th>Etiqueta</th>
              ${imprime ? '<th class="num">Cant. etiquetas</th>' : ''}
            </tr></thead>
            <tbody>
              ${rows.map(r => `
                <tr data-baja="${esc(r.id)}" data-stock="${r.stock_actual > 0 ? 1 : 0}" style="cursor:${imprime ? 'pointer' : 'default'};${state.bajasSoloStock && !(r.stock_actual > 0) ? 'display:none' : ''}">
                  ${imprime ? `<td><input type="checkbox" class="inf-bajas-chk" aria-label="Seleccionar ${esc(r.nombre)}"></td>` : ''}
                  <td><strong>${esc(r.nombre)}</strong></td>
                  <td>${esc(r.codigo)}</td>
                  <td class="num inf-bajas-antes" style="color:var(--color-text-secondary)">${fmtPeso(r.precio_antes)}</td>
                  <td class="num"><strong>${fmtPeso(r.precio_actual)}</strong></td>
                  <td class="num text-success">-${r.baja_pct.toFixed(1)}%</td>
                  <td>${r.fecha_baja ? esc(new Date(r.fecha_baja).toLocaleDateString('es-AR')) : '—'}</td>
                  <td class="num">${fmtNum(r.stock_actual, Number.isInteger(r.stock_actual) ? 0 : 3)}</td>
                  <td>${r.etiqueta_al_dia ? '<span class="text-success">Impresa</span>' : '<span class="text-warning">Sin actualizar</span>'}</td>
                  ${imprime ? `<td class="num"><input type="number" class="inf-bajas-cant" value="1" min="1" max="99" step="1" style="width:64px;text-align:right"></td>` : ''}
                </tr>`).join('')}
            </tbody>
          </table>
        </div>`}
    `;
  }

  function attachBajasListeners() {
    if (state.reporte !== 'bajas_precio') return;
    const tabla = ge('inf-bajas-tabla');
    if (!tabla) return;
    const filas = () => [...tabla.querySelectorAll('tbody tr[data-baja]')];
    const elegidas = () => filas().filter(tr => tr.style.display !== 'none' && tr.querySelector('.inf-bajas-chk')?.checked);
    const refrescar = () => {
      const btn = ge('inf-bajas-imprimir');
      if (!btn) return;
      const n = elegidas().reduce((s, tr) => s + (parseInt(tr.querySelector('.inf-bajas-cant').value, 10) || 0), 0);
      btn.disabled = n === 0;
      btn.textContent = n ? `🖨️ Imprimir etiquetas (${n})` : '🖨️ Imprimir etiquetas';
    };

    ge('inf-bajas-solo-stock')?.addEventListener('change', e => {
      state.bajasSoloStock = e.target.checked;
      filas().forEach(tr => {
        const ocultar = state.bajasSoloStock && tr.dataset.stock !== '1';
        tr.style.display = ocultar ? 'none' : '';
        // lo que no se ve no se imprime
        if (ocultar && tr.querySelector('.inf-bajas-chk')) tr.querySelector('.inf-bajas-chk').checked = false;
      });
      refrescar();
    });
    ge('inf-bajas-todos')?.addEventListener('change', e => {
      filas().filter(tr => tr.style.display !== 'none')
        .forEach(tr => { tr.querySelector('.inf-bajas-chk').checked = e.target.checked; });
      refrescar();
    });
    document.querySelectorAll('input[name="inf-bajas-formato"]').forEach(r =>
      r.addEventListener('change', () => { state.bajasFormato = r.value; }));
    filas().forEach(tr => tr.addEventListener('click', e => {
      const chk = tr.querySelector('.inf-bajas-chk');
      if (!chk) return;
      if (e.target.tagName !== 'INPUT') chk.checked = !chk.checked;   // clic en la fila = marcar
      refrescar();
    }));
    tabla.addEventListener('input', refrescar);

    ge('inf-bajas-imprimir')?.addEventListener('click', () => {
      const items = elegidas().map(tr => {
        const r = (state.data || []).find(x => x.id === tr.dataset.baja);
        const cantidad = Math.min(99, Math.max(1, parseInt(tr.querySelector('.inf-bajas-cant').value, 10) || 1));
        return { id: r.id, nombre: r.nombre, precio_venta: r.precio_actual, precioAnterior: r.precio_antes, codigo: r.codigo, cantidad };
      });
      if (!items.length) return;
      const res = Etiquetas.imprimirEtiquetas(items, { formato: state.bajasFormato });
      const aviso = ge('inf-bajas-aviso');
      aviso.innerHTML = `
        <div style="margin:0 20px 10px;padding:10px 14px;background:#f1f8e9;border:1px solid #dcedc8;border-radius:8px;font-size:13px;color:#33691e;display:flex;gap:12px;align-items:center;flex-wrap:wrap">
          <span>Se mandaron a imprimir <strong>${res.etiquetas}</strong> ${res.etiquetas === 1 ? 'etiqueta' : 'etiquetas'}.</span>
          <button id="inf-bajas-deshacer" class="btn btn-sm">¿Salió mal? Dejarlas como sin imprimir</button>
        </div>`;
      items.forEach(it => {
        const tr = tabla.querySelector(`tr[data-baja="${CSS.escape(it.id)}"]`);
        if (tr) tr.cells[8].innerHTML = '<span class="text-success">Impresa</span>';
      });
      ge('inf-bajas-deshacer').addEventListener('click', () => {
        Etiquetas.restaurarMarcas(res.marcasPrevias);
        window.SGA_Utils.showNotification('Listo: vuelven a figurar como estaban antes de imprimir', 'success');
        generar();
      });
    });
    refrescar();
  }

  // ── REPORT 1: Ventas por Producto ─────────────────────────────────────────────

  function renderVentasProducto(rows) {
    const tot = rows.reduce((acc, r) => ({
      cant:     acc.cant     + (r.cant_vendida || 0),
      costo:    acc.costo    + (r.costo_total  || 0),
      venta:    acc.venta    + (r.venta_total  || 0),
      utilidad: acc.utilidad + (r.utilidad     || 0),
    }), { cant: 0, costo: 0, venta: 0, utilidad: 0 });
    const margenTotal = tot.venta > 0 ? (tot.utilidad / tot.venta * 100).toFixed(1) : '0.0';
    return `
      ${reportHeader('Ventas por Producto')}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Productos</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Unidades vendidas</div><div class="inf-kpi-value">${fmtNum(tot.cant)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Costo total</div><div class="inf-kpi-value">${fmtPeso(tot.costo)}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Venta total</div><div class="inf-kpi-value">${fmtPeso(tot.venta)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Utilidad bruta</div><div class="inf-kpi-value ${tot.utilidad >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(tot.utilidad)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Margen promedio</div><div class="inf-kpi-value">${margenTotal}%</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay ventas en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Código</th><th>Nombre</th><th>Categoría</th><th>Proveedor</th>
              <th class="num">Costo act.</th><th class="num">Precio act.</th>
              <th class="num">Stock act.</th><th class="num">Cant. vend.</th>
              <th class="num">Costo total</th><th class="num">Venta total</th>
              <th class="num">Utilidad</th><th class="num">Margen %</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => `
                <tr>
                  <td class="mono">${esc(r.codigo)}</td>
                  <td>${esc(r.nombre)}</td>
                  <td>${esc(r.categoria)}</td>
                  <td>${esc(r.proveedor)}</td>
                  <td class="num">${fmtPeso(r.costo_actual)}</td>
                  <td class="num">${fmtPeso(r.precio_actual)}</td>
                  <td class="num ${r.stock_actual <= 0 ? 'text-danger' : r.stock_actual <= r.stock_minimo ? 'text-warning' : ''}">${fmtNum(r.stock_actual)}</td>
                  <td class="num">${fmtNum(r.cant_vendida)}</td>
                  <td class="num">${fmtPeso(r.costo_total)}</td>
                  <td class="num bold">${fmtPeso(r.venta_total)}</td>
                  <td class="num ${r.utilidad >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(r.utilidad)}</td>
                  <td class="num">${r.margen_pct}%</td>
                </tr>
              `).join('')}
            </tbody>
            <tfoot><tr>
              <td colspan="7">TOTAL</td>
              <td class="num">${fmtNum(tot.cant)}</td>
              <td class="num">${fmtPeso(tot.costo)}</td>
              <td class="num">${fmtPeso(tot.venta)}</td>
              <td class="num ${tot.utilidad >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(tot.utilidad)}</td>
              <td class="num">${margenTotal}%</td>
            </tr></tfoot>
          </table>
        </div>
      `}
    `;
  }

  // ── REPORT 2: Análisis de Productos ──────────────────────────────────────────

  function renderAnaliticaProductos(rows) {
    if (!rows.length) {
      return reportHeader('Análisis de Productos') +
        `<div class="inf-empty">No hay ventas en el período seleccionado.</div>`;
    }
    const totalVentas   = rows.reduce((s, r) => s + (r.venta_total || 0), 0);
    const totalCosto    = rows.reduce((s, r) => s + (r.costo_total || 0), 0);
    const utilidad      = totalVentas - totalCosto;
    const margenPct     = totalVentas > 0 ? (utilidad / totalVentas * 100).toFixed(1) : '0.0';
    const totalUnidades = rows.reduce((s, r) => s + (r.cant_vendida || 0), 0);
    const topVentas     = [...rows].sort((a, b) => b.venta_total  - a.venta_total).slice(0, 10);
    const topCantidad   = [...rows].sort((a, b) => b.cant_vendida - a.cant_vendida).slice(0, 10);
    const topMargen     = [...rows].sort((a, b) => b.margen_pct   - a.margen_pct).slice(0, 10);
    const lowMargen     = [...rows].filter(r => r.cant_vendida > 0).sort((a, b) => a.margen_pct - b.margen_pct).slice(0, 10);

    const miniTable = (data, cols) => `
      <table class="inf-table inf-table-compact">
        <thead><tr>${cols.map(c => `<th class="${c.cls || ''}">${c.label}</th>`).join('')}</tr></thead>
        <tbody>
          ${data.map((r, i) => `
            <tr>
              <td class="num text-muted">${i + 1}</td>
              <td>${esc(r.nombre)}</td>
              ${cols.slice(2).map(c => `<td class="num">${c.fmt(r)}</td>`).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    return `
      ${reportHeader('Análisis de Productos')}
      <div class="inf-kpi-row">
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Venta total</div><div class="inf-kpi-value">${fmtPeso(totalVentas)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Costo total</div><div class="inf-kpi-value">${fmtPeso(totalCosto)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Utilidad bruta</div><div class="inf-kpi-value ${utilidad >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(utilidad)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Margen</div><div class="inf-kpi-value">${margenPct}%</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Unidades vendidas</div><div class="inf-kpi-value">${fmtNum(totalUnidades)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Productos distintos</div><div class="inf-kpi-value">${rows.length}</div></div>
      </div>
      <div class="inf-analytics-grid">
        <div class="inf-analytics-panel">
          <h4>🏆 Mayor facturación (top 10)</h4>
          ${miniTable(topVentas, [
            { label: '#', cls: 'num' }, { label: 'Producto' },
            { label: 'Unid.', cls: 'num', fmt: r => fmtNum(r.cant_vendida) },
            { label: 'Venta total', cls: 'num', fmt: r => fmtPeso(r.venta_total) },
            { label: 'Margen', cls: 'num', fmt: r => r.margen_pct + '%' },
          ])}
        </div>
        <div class="inf-analytics-panel">
          <h4>📦 Más vendidos por cantidad (top 10)</h4>
          ${miniTable(topCantidad, [
            { label: '#', cls: 'num' }, { label: 'Producto' },
            { label: 'Unidades', cls: 'num', fmt: r => fmtNum(r.cant_vendida) },
            { label: 'Venta total', cls: 'num', fmt: r => fmtPeso(r.venta_total) },
            { label: 'Margen', cls: 'num', fmt: r => r.margen_pct + '%' },
          ])}
        </div>
        <div class="inf-analytics-panel">
          <h4>💚 Mayor rentabilidad (top 10)</h4>
          ${miniTable(topMargen, [
            { label: '#', cls: 'num' }, { label: 'Producto' },
            { label: 'Margen', cls: 'num', fmt: r => r.margen_pct + '%' },
            { label: 'Utilidad', cls: 'num', fmt: r => fmtPeso(r.utilidad) },
            { label: 'Venta total', cls: 'num', fmt: r => fmtPeso(r.venta_total) },
          ])}
        </div>
        <div class="inf-analytics-panel">
          <h4>🔴 Menor rentabilidad (top 10)</h4>
          ${miniTable(lowMargen, [
            { label: '#', cls: 'num' }, { label: 'Producto' },
            { label: 'Margen', cls: 'num', fmt: r => r.margen_pct + '%' },
            { label: 'Utilidad', cls: 'num', fmt: r => fmtPeso(r.utilidad) },
            { label: 'Venta total', cls: 'num', fmt: r => fmtPeso(r.venta_total) },
          ])}
        </div>
      </div>
    `;
  }

  // ── REPORT 3: Ventas por Transacción ─────────────────────────────────────────

  function parsePagos(pagosRaw) {
    if (!pagosRaw) return [];
    return pagosRaw.split('|').map(p => {
      const [medio, monto] = p.split(':');
      return { medio, monto: parseFloat(monto) || 0 };
    });
  }

  function renderVentasTransaccion(rows) {
    const totSubtotal = rows.reduce((s, r) => s + (r.subtotal || 0), 0);
    const totDesc     = rows.reduce((s, r) => s + (r.descuento || 0), 0);
    const totTotal    = rows.reduce((s, r) => s + (r.total || 0), 0);
    return `
      ${reportHeader('Ventas por Transacción')}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">N° de ventas</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Subtotal bruto</div><div class="inf-kpi-value">${fmtPeso(totSubtotal)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Descuentos</div><div class="inf-kpi-value text-danger">${totDesc > 0 ? '- ' + fmtPeso(totDesc) : fmtPeso(0)}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Total cobrado</div><div class="inf-kpi-value">${fmtPeso(totTotal)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Ticket promedio</div><div class="inf-kpi-value">${rows.length ? fmtPeso(totTotal / rows.length) : '—'}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay ventas en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>N° Venta</th><th>Fecha</th><th>Hora</th><th>Vendedor</th>
              <th class="num">Subtotal</th><th class="num">Descuento</th>
              <th class="num">Total</th><th>Forma de pago</th><th>Cliente</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => {
                const fecha     = new Date(r.fecha);
                const pagosTags = parsePagos(r.pagos_raw).map(p => {
                  const cls = `mtag-${p.medio.replace(/_/g, '-')}`;
                  return `<span class="inf-medio-tag ${cls}">${esc(MEDIO_LABEL[p.medio] || p.medio)} ${fmtPeso(p.monto)}</span>`;
                }).join('');
                return `
                  <tr>
                    <td class="mono">#${esc(r.id.slice(-6))}</td>
                    <td>${fecha.toLocaleDateString('es-AR')}</td>
                    <td>${fecha.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' })}</td>
                    <td>${esc(r.vendedor)}</td>
                    <td class="num">${fmtPeso(r.subtotal)}</td>
                    <td class="num ${r.descuento > 0 ? 'text-danger' : ''}">${r.descuento > 0 ? '- ' + fmtPeso(r.descuento) : '—'}</td>
                    <td class="num bold">${fmtPeso(r.total)}</td>
                    <td>${pagosTags || '—'}</td>
                    <td>${r.cliente ? esc(r.cliente.trim()) : '<span class="text-muted">Consumidor final</span>'}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot><tr>
              <td colspan="4">TOTAL (${rows.length} venta${rows.length !== 1 ? 's' : ''})</td>
              <td class="num">${fmtPeso(totSubtotal)}</td>
              <td class="num text-danger">${totDesc > 0 ? '- ' + fmtPeso(totDesc) : '—'}</td>
              <td class="num">${fmtPeso(totTotal)}</td>
              <td colspan="2"></td>
            </tr></tfoot>
          </table>
        </div>
      `}
    `;
  }

  // ── REPORT 4: Quiebres de Stock ───────────────────────────────────────────────

  const filasQuiebresVisibles = (rows) =>
    state.quiebresOcultarPausados ? rows.filter(r => !r.pausado) : rows;

  const tagQ = (clase, texto, titulo = '') =>
    `<span class="inf-q-tag ${clase}"${titulo ? ` title="${esc(titulo)}"` : ''}>${texto}</span>`;

  function tagsQuiebre(r, revisarTitulo) {
    return (r.venia ? tagQ('venia', 'Venía sin stock', 'Ya estaba sin stock al empezar el período') : '') +
      (r.pausado ? tagQ('pausado', 'PAUSADO', 'Reposición pausada') : '') +
      (revisarTitulo ? tagQ('revisar', '⚠ Revisar stock', revisarTitulo) : '');
  }

  function renderQuiebresStock(todas) {
    const rows = filasQuiebresVisibles(todas);
    const info = state.quiebresInfo || {};
    const pausados = todas.filter(r => r.pausado).length;
    const suma = (f) => rows.filter(f).length;
    const num = (r, campo, extra = '') => {
      const v = fmtNum(r[campo], Number.isInteger(r[campo]) ? 0 : 2);
      return `<td class="num ${extra}" data-col="${campo}">${r.en_grupo
        ? `<button class="inf-q-btn" data-q-detalle="${esc(r.id)}" data-q-col="${campo}" title="Ver el detalle por producto del grupo">${v}</button>`
        : v}</td>`;
    };
    const cuerpo = rows.map(r => `
      <tr data-q-fila="${esc(r.id)}" class="${r.stock_actual <= 0 ? 'row-danger' : ''} ${r.en_grupo ? 'inf-q-grupo' : ''}">
        <td class="mono">${esc(r.codigo)}</td>
        <td>${esc(r.nombre)} ${tagsQuiebre(r, r.revisar.length ? 'Stock negativo en el período: ' + r.revisar.join(', ') : '')}</td>
        <td>${esc(r.proveedor)}</td>
        ${num(r, 'veces')}
        ${num(r, 'dias')}
        ${num(r, 'racha')}
        ${num(r, 'stock_actual', r.stock_actual <= 0 ? 'text-danger bold' : r.stock_actual <= r.stock_minimo ? 'text-warning' : '')}
        <td class="num">${fmtNum(r.stock_minimo)}</td>
        ${num(r, 'veces_pedido')}
        ${num(r, 'veces_recibido')}
      </tr>
    `).join('');
    return `
      ${reportHeader('Quiebres de Stock')}
      ${info.recortado ? `<div class="inf-q-aviso">El registro de movimientos de stock empieza el
        <strong>${esc(fmtFechaCorta(diaLocal(new Date(info.inicioHist))))}</strong>: lo anterior a esa fecha no se cuenta.</div>` : ''}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Productos / grupos</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Quiebres en el período</div><div class="inf-kpi-value">${fmtNum(rows.reduce((s, r) => s + r.veces, 0))}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Venían sin stock</div><div class="inf-kpi-value">${suma(r => r.venia)}</div></div>
        <div class="inf-kpi danger"><div class="inf-kpi-label">Sin stock hoy</div><div class="inf-kpi-value text-danger">${suma(r => r.stock_actual <= 0)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">A revisar stock</div><div class="inf-kpi-value">${suma(r => r.revisar.length > 0)}</div></div>
      </div>
      <div class="inf-q-barra">
        <label><input type="checkbox" id="inf-q-pausados" ${state.quiebresOcultarPausados ? 'checked' : ''}> Ocultar pausados (${pausados})</label>
        <span class="text-muted">Quiebre: el stock llega a 0. Días: cuántos terminaron sin stock. Pedido / recibido: cantidad de órdenes y de entregas. En negrita: grupo de sustitutos (clic en un número para ver cada producto).</span>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No se encontraron quiebres en el período.</div>` : `
        <div class="inf-table-wrap"><table class="inf-table" id="inf-q-tabla">
          <thead><tr>
            <th>Código</th><th>Producto</th><th>Proveedor</th>
            <th class="num">Veces que quebró</th><th class="num">Días sin stock</th><th class="num">Racha más larga</th>
            <th class="num">Stock actual</th><th class="num">Stock mín.</th>
            <th class="num">Veces pedido</th><th class="num">Veces recibido</th>
          </tr></thead>
          <tbody>${cuerpo}</tbody>
        </table></div>
      `}
    `;
  }

  function attachQuiebresListeners() {
    if (state.reporte !== 'quiebres_stock') return;
    ge('inf-q-pausados')?.addEventListener('change', (e) => {
      state.quiebresOcultarPausados = e.target.checked;
      ge('inf-results').innerHTML = renderQuiebresStock(state.data);
      attachExportListeners();
      attachQuiebresListeners();
    });
    document.querySelectorAll('[data-q-detalle]').forEach(btn =>
      btn.addEventListener('click', () => abrirDetalleQuiebre(btn.dataset.qDetalle, btn.dataset.qCol)));
  }

  function abrirDetalleQuiebre(refId, columna) {
    const r = (state.data || []).find(x => x.id === refId);
    if (!r) return;
    const cols = [['veces', 'Veces que quebró'], ['dias', 'Días sin stock'], ['racha', 'Racha más larga'],
      ['stock_actual', 'Stock actual'], ['veces_pedido', 'Veces pedido'], ['veces_recibido', 'Veces recibido']];
    const celdas = (x) => cols.map(([c]) =>
      `<td class="num ${c === columna ? 'inf-q-col' : ''} ${c === 'stock_actual' && x[c] < 0 ? 'text-danger bold' : ''}">${fmtNum(x[c], Number.isInteger(x[c]) ? 0 : 2)}</td>`).join('');
    const overlay = document.createElement('div');
    overlay.id = 'inf-q-overlay';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
    overlay.innerHTML = `
      <div role="dialog" aria-label="Detalle del grupo" class="inf-q-modal">
        <div class="inf-q-modal-titulo">Detalle del grupo — ${esc(r.nombre)}</div>
        <div class="inf-q-modal-cuerpo">
          <table class="inf-table">
            <thead><tr><th>Producto</th>${cols.map(([c, t]) => `<th class="num ${c === columna ? 'inf-q-col' : ''}">${t}</th>`).join('')}</tr></thead>
            <tbody>${r.miembros.map(m => `
              <tr>
                <td>${esc(m.nombre)} ${m.es_ref ? tagQ('ref', 'Referencia') : ''} ${m.activo ? '' : tagQ('pausado', 'Inactivo')}
                  ${tagsQuiebre(m, m.revisar ? 'Tuvo stock negativo en el período' : '')}
                  <div class="text-muted" style="font-size:11px">${esc(m.proveedor)}</div></td>
                ${celdas(m)}
              </tr>`).join('')}</tbody>
            <tfoot><tr><td><strong>Grupo</strong></td>${celdas(r)}</tr></tfoot>
          </table>
          <p class="text-muted" style="font-size:12px">El grupo quiebra cuando la <strong>suma</strong> de sus productos llega a 0: sus quiebres y días no son la suma de los de cada uno.</p>
        </div>
        <div class="inf-q-modal-pie"><button class="btn btn-sm" id="inf-q-cerrar">Cerrar</button></div>
      </div>`;
    document.body.appendChild(overlay);
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); } };
    const cerrar = () => { document.removeEventListener('keydown', onKey, true); overlay.remove(); };
    document.addEventListener('keydown', onKey, true);
    overlay.querySelector('#inf-q-cerrar').addEventListener('click', cerrar);
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) cerrar(); });
    overlay.querySelector('#inf-q-cerrar').focus();
  }

  // ── REPORT 5: Ventas por Vendedor ─────────────────────────────────────────────

  function renderVentasVendedor(rows) {
    const totVentas = rows.reduce((s, r) => s + (r.total_ventas || 0), 0);
    const totDevs   = rows.reduce((s, r) => s + (r.total_devuelto || 0), 0);
    const totNeto   = rows.reduce((s, r) => s + (r.total_neto || 0), 0);
    const totTxns   = rows.reduce((s, r) => s + (r.num_ventas || 0), 0);
    return `
      ${reportHeader('Ventas por Vendedor', true)}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Vendedores</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Transacciones</div><div class="inf-kpi-value">${fmtNum(totTxns)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Total bruto</div><div class="inf-kpi-value">${fmtPeso(totVentas)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Devoluciones</div><div class="inf-kpi-value text-danger">${totDevs > 0 ? '- ' + fmtPeso(totDevs) : fmtPeso(0)}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Neto</div><div class="inf-kpi-value">${fmtPeso(totNeto)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay ventas en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Vendedor</th>
              <th class="num">Transacciones</th>
              <th class="num">Subtotal bruto</th>
              <th class="num">Descuentos</th>
              <th class="num">Total bruto</th>
              <th class="num">Devoluciones</th>
              <th class="num">Total neto</th>
              <th class="num">Ticket promedio</th>
              <th class="num">% del total</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => {
                const ticket = r.num_ventas ? r.total_neto / r.num_ventas : 0;
                const pct    = totNeto > 0 ? (r.total_neto / totNeto * 100).toFixed(1) : '0.0';
                return `
                  <tr>
                    <td><strong>${esc(r.vendedor)}</strong></td>
                    <td class="num">${r.num_ventas}</td>
                    <td class="num">${fmtPeso(r.subtotal_bruto)}</td>
                    <td class="num ${r.descuentos > 0 ? 'text-danger' : ''}">${r.descuentos > 0 ? '- ' + fmtPeso(r.descuentos) : '—'}</td>
                    <td class="num">${fmtPeso(r.total_ventas)}</td>
                    <td class="num ${r.total_devuelto > 0 ? 'text-danger' : 'text-muted'}">${r.total_devuelto > 0 ? '- ' + fmtPeso(r.total_devuelto) : '—'}</td>
                    <td class="num bold">${fmtPeso(r.total_neto)}</td>
                    <td class="num">${fmtPeso(ticket)}</td>
                    <td class="num">${pct}%</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot><tr>
              <td>TOTAL</td>
              <td class="num">${fmtNum(totTxns)}</td>
              <td colspan="2"></td>
              <td class="num">${fmtPeso(totVentas)}</td>
              <td class="num text-danger">${totDevs > 0 ? '- ' + fmtPeso(totDevs) : '—'}</td>
              <td class="num bold">${fmtPeso(totNeto)}</td>
              <td colspan="2"></td>
            </tr></tfoot>
          </table>
        </div>
        <p class="inf-nota">* Las comisiones individuales requieren configurar el % general y por producto en el módulo de Configuración (pendiente).</p>
      `}
    `;
  }

  // ── REPORT 6: Aging Cuenta Corriente ─────────────────────────────────────────

  function agingClass(dias) {
    if (dias === null) return '';
    if (dias <= 30)  return 'aging-ok';
    if (dias <= 60)  return 'aging-warn';
    if (dias <= 90)  return 'aging-high';
    return 'aging-crit';
  }

  function agingLabel(dias) {
    if (dias === null) return '—';
    if (dias <= 30)  return `${dias}d`;
    if (dias <= 60)  return `${dias}d`;
    if (dias <= 90)  return `${dias}d`;
    return `${dias}d`;
  }

  function renderAgingCC(rows) {
    const totBalance = rows.reduce((s, r) => s + (r.balance || 0), 0);
    const criticos   = rows.filter(r => daysSince(r.deuda_desde) > 90).length;
    const hoy        = new Date().toLocaleDateString('es-AR');
    return `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>Aging Cuenta Corriente</h3>
          <span class="inf-periodo">Estado al ${hoy}</span>
        </div>
        <div class="inf-export-btns">
          <button id="inf-btn-excel" class="btn btn-sm inf-btn-excel">↓ Excel</button>
          <button id="inf-btn-csv"   class="btn btn-sm">↓ CSV</button>
        </div>
      </div>
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Clientes con deuda</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Deuda total</div><div class="inf-kpi-value">${fmtPeso(totBalance)}</div></div>
        <div class="inf-kpi danger"><div class="inf-kpi-label">Deuda crítica (+90 días)</div><div class="inf-kpi-value text-danger">${criticos}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay clientes con saldo deudor.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Cliente</th><th>Teléfono</th>
              <th class="num">Saldo deudor</th><th class="num">Tope</th>
              <th class="num">% del tope</th>
              <th title="Fecha de la compra más vieja que todavía no está pagada">Impaga desde</th><th>Última compra</th><th>Último pago</th>
              <th class="num">Días de mora</th><th>Categoría</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => {
                const dias = daysSince(r.deuda_desde);
                const pctTope = r.tope_deuda > 0 ? (r.balance / r.tope_deuda * 100).toFixed(0) : '—';
                const sobreTope = r.tope_deuda > 0 && r.balance > r.tope_deuda;
                const cats = ['Reciente','Normal','Alta','Crítica'];
                const catIdx = dias === null ? 0 : dias <= 30 ? 0 : dias <= 60 ? 1 : dias <= 90 ? 2 : 3;
                return `
                  <tr>
                    <td><strong>${esc(r.nombre)} ${esc(r.apellido)}</strong></td>
                    <td>${esc(r.telefono) || '—'}</td>
                    <td class="num bold ${sobreTope ? 'text-danger' : ''}">${fmtPeso(r.balance)}</td>
                    <td class="num text-muted">${r.tope_deuda > 0 ? fmtPeso(r.tope_deuda) : '—'}</td>
                    <td class="num ${sobreTope ? 'text-danger bold' : ''}">${pctTope}${pctTope !== '—' ? '%' : ''}</td>
                    <td>${fmtFechaCorta(r.deuda_desde)}</td>
                    <td>${fmtFechaCorta(r.ultima_compra)}</td>
                    <td>${fmtFechaCorta(r.ultimo_pago)}</td>
                    <td class="num"><span class="aging-badge ${agingClass(dias)}">${agingLabel(dias)}</span></td>
                    <td><span class="aging-badge ${agingClass(dias)}">${cats[catIdx]}</span></td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot><tr>
              <td colspan="2">TOTAL</td>
              <td class="num bold">${fmtPeso(totBalance)}</td>
              <td colspan="7"></td>
            </tr></tfoot>
          </table>
        </div>
      `}
    `;
  }

  // ── REPORT 7: Resumen Diario de Caja ─────────────────────────────────────────

  function renderResumenDiario(rows) {
    const CAMPOS = ['num_ventas', 'cobranza_ventas', 'cobranza_deuda', 'vuelto_favor', 'otros_ingresos',
      'total_recibido', 'efectivo', 'mercadopago', 'tarjeta', 'transferencia', 'otros',
      'cuenta_corriente', 'egresos', 'neto', 'efectivo_neto', 'descuento_redondeo'];
    const tot = {};
    CAMPOS.forEach(k => { tot[k] = rows.reduce((a, r) => a + (r[k] || 0), 0); });
    const celda = v => `<td class="num">${v > 0.005 ? fmtPeso(v) : '—'}</td>`;

    // Venta promedio diaria: lo vendido (cobrado + fiado) sobre los días CORRIDOS del
    // período filtrado (no solo los días con movimiento). Si el rango llega a una fecha
    // futura se corta en hoy, para no diluir el promedio con días que todavía no pasaron.
    const msDia = 86400000;
    const aMs = s => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d); };
    const hoyMs = aMs(diaLocalISO(new Date()));
    const finMs = Math.min(aMs(state.hasta), hoyMs);
    const diasPeriodo = Math.max(1, Math.round((finMs - aMs(state.desde)) / msDia) + 1);
    const ventaTotal = tot.cobranza_ventas + tot.cuenta_corriente;
    const ventaPromedio = ventaTotal / diasPeriodo;

    return `
      ${reportHeader('Resumen Diario de Caja')}
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Ventas totales</div><div class="inf-kpi-value">${fmtNum(tot.num_ventas)}</div></div>
        <div class="inf-kpi" id="inf-kpi-venta-promedio" title="Ventas del período (cobradas + fiadas) divididas por los ${diasPeriodo} días corridos del período"><div class="inf-kpi-label">Venta promedio diaria</div><div class="inf-kpi-value">${fmtPeso(ventaPromedio)}</div><div class="text-muted" style="font-size:11px;margin-top:2px">${fmtPeso(ventaTotal)} en ${diasPeriodo} día${diasPeriodo === 1 ? '' : 's'}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Total recibido</div><div class="inf-kpi-value">${fmtPeso(tot.total_recibido)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Cobranza de ventas</div><div class="inf-kpi-value">${fmtPeso(tot.cobranza_ventas)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Cobranza de deuda</div><div class="inf-kpi-value">${fmtPeso(tot.cobranza_deuda)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Vuelto dejado a favor</div><div class="inf-kpi-value">${fmtPeso(tot.vuelto_favor)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Egresos</div><div class="inf-kpi-value text-danger">${fmtPeso(tot.egresos)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Neto de caja</div><div class="inf-kpi-value ${tot.neto >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(tot.neto)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Efectivo neto (recibido − egresos)</div><div class="inf-kpi-value ${tot.efectivo_neto >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(tot.efectivo_neto)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Descuento por redondeo de vuelto</div><div class="inf-kpi-value">${fmtPeso(tot.descuento_redondeo)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay movimientos en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table" id="inf-resumen-diario">
            <thead>
              <tr>
                <th rowspan="2">Fecha</th><th class="num" rowspan="2">N.º ventas</th>
                <th class="num" colspan="4" style="text-align:center">Origen de lo recibido</th>
                <th class="num" rowspan="2">Total recibido</th>
                <th class="num" colspan="5" style="text-align:center">Recibido por medio</th>
                <th class="num" rowspan="2">Fiado</th>
                <th class="num" rowspan="2">Egresos</th><th class="num" rowspan="2">Neto</th>
              </tr>
              <tr>
                <th class="num">Ventas</th><th class="num">Deuda</th>
                <th class="num">Vuelto a favor</th><th class="num">Otros</th>
                <th class="num">Efectivo</th><th class="num">Mercado Pago</th>
                <th class="num">Tarjeta</th><th class="num">Transf.</th>
                <th class="num">Otros</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map(r => `
                <tr>
                  <td>${fmtFechaCorta(r.dia)}</td>
                  <td class="num">${r.num_ventas}</td>
                  ${celda(r.cobranza_ventas)}${celda(r.cobranza_deuda)}${celda(r.vuelto_favor)}${celda(r.otros_ingresos)}
                  <td class="num bold">${fmtPeso(r.total_recibido)}</td>
                  ${celda(r.efectivo)}${celda(r.mercadopago)}${celda(r.tarjeta)}${celda(r.transferencia)}${celda(r.otros)}
                  <td class="num text-muted">${r.cuenta_corriente > 0 ? fmtPeso(r.cuenta_corriente) : '—'}</td>
                  <td class="num text-danger">${r.egresos > 0 ? '- ' + fmtPeso(r.egresos) : '—'}</td>
                  <td class="num bold ${r.neto >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(r.neto)}</td>
                </tr>
              `).join('')}
            </tbody>
            <tfoot><tr>
              <td>TOTAL</td>
              <td class="num">${fmtNum(tot.num_ventas)}</td>
              <td class="num">${fmtPeso(tot.cobranza_ventas)}</td>
              <td class="num">${fmtPeso(tot.cobranza_deuda)}</td>
              <td class="num">${fmtPeso(tot.vuelto_favor)}</td>
              <td class="num">${fmtPeso(tot.otros_ingresos)}</td>
              <td class="num bold">${fmtPeso(tot.total_recibido)}</td>
              <td class="num">${fmtPeso(tot.efectivo)}</td>
              <td class="num">${fmtPeso(tot.mercadopago)}</td>
              <td class="num">${fmtPeso(tot.tarjeta)}</td>
              <td class="num">${fmtPeso(tot.transferencia)}</td>
              <td class="num">${fmtPeso(tot.otros)}</td>
              <td class="num text-muted">${fmtPeso(tot.cuenta_corriente)}</td>
              <td class="num text-danger">- ${fmtPeso(tot.egresos)}</td>
              <td class="num bold ${tot.neto >= 0 ? 'text-success' : 'text-danger'}">${fmtPeso(tot.neto)}</td>
            </tr></tfoot>
          </table>
        </div>
        <p class="inf-nota" style="font-size:12px;color:var(--color-text-secondary);margin:10px 2px 0">
          Total recibido = cobranza de ventas + cobranza de deuda + vuelto dejado a favor + otros ingresos, y es la
          suma de los medios: cada columna de medio es lo que tiene que coincidir con el reporte de ese medio
          (ej. Mercado Pago) y con su caja. "Fiado" (cuenta corriente) y el saldo a favor que el cliente ya tenía
          no son plata que entra ese día, así que no suman al total. Egresos = lo que salió del cajón en efectivo.
        </p>
      `}
    `;
  }

  // ── REPORT 8: Stock sin Movimiento ────────────────────────────────────────────

  function renderStockMuerto(rows) {
    const totStock    = rows.reduce((s, r) => s + (r.stock_actual || 0), 0);
    const totInmovil  = rows.reduce((s, r) => s + (r.costo_inmovilizado || 0), 0);
    const sinVenta    = rows.filter(r => !r.ultima_venta).length;
    return `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>Stock sin Movimiento</h3>
          <span class="inf-periodo">Sin ventas en los últimos <strong>${state.diasSinMovimiento} días</strong></span>
        </div>
        <div class="inf-export-btns">
          <button id="inf-btn-excel" class="btn btn-sm inf-btn-excel">↓ Excel</button>
          <button id="inf-btn-csv"   class="btn btn-sm">↓ CSV</button>
        </div>
      </div>
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Productos estancados</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi danger"><div class="inf-kpi-label">Nunca vendidos</div><div class="inf-kpi-value text-danger">${sinVenta}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Unidades inmovilizadas</div><div class="inf-kpi-value">${fmtNum(totStock)}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Costo inmovilizado</div><div class="inf-kpi-value">${fmtPeso(totInmovil)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay productos estancados en el umbral seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Código</th><th>Nombre</th><th>Categoría</th><th>Proveedor</th>
              <th class="num">Stock</th><th class="num">Costo unit.</th>
              <th class="num">Costo inmov.</th><th>Última venta</th><th class="num">Días sin venta</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => {
                const dias     = daysSince(r.ultima_venta);
                const diasStr  = dias === null ? '<span class="text-danger bold">Nunca</span>' : `<span class="${dias > 180 ? 'text-danger' : dias > 90 ? 'text-warning' : ''}">${dias}d</span>`;
                return `
                  <tr>
                    <td class="mono">${esc(r.codigo)}</td>
                    <td>${esc(r.nombre)}</td>
                    <td>${esc(r.categoria)}</td>
                    <td>${esc(r.proveedor)}</td>
                    <td class="num">${fmtNum(r.stock_actual)}</td>
                    <td class="num">${fmtPeso(r.costo)}</td>
                    <td class="num bold">${fmtPeso(r.costo_inmovilizado)}</td>
                    <td>${r.ultima_venta ? fmtFechaCorta(r.ultima_venta.slice(0,10)) : '<span class="text-danger">Nunca</span>'}</td>
                    <td class="num">${diasStr}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
            <tfoot><tr>
              <td colspan="4">TOTAL</td>
              <td class="num">${fmtNum(totStock)}</td>
              <td></td>
              <td class="num bold">${fmtPeso(totInmovil)}</td>
              <td colspan="2"></td>
            </tr></tfoot>
          </table>
        </div>
      `}
    `;
  }

  // ── REPORT: Precios y Etiquetas ─────────────────────────────────────────────

  // ── Precios y Etiquetas: filtros por columna y desde los KPI ────────────────
  // La lista visible (state.pe.vista) se calcula al cambiar un filtro u orden y queda fija al
  // editar un precio o dar el OK: la fila no salta de lugar ni desaparece mientras se trabaja.

  const peEstadoInicial = () => ({ filtros: {}, orden: null, rapido: { atrasados: false, nunca: false }, vista: null });

  // Precios de Disco ya consultados en este equipo (por id de producto).
  const refDe = r => PreciosRef.leer()[r.id] || null;
  const hayPreciosRef = rows => { const g = PreciosRef.leer(); return rows.some(r => g[r.id]); };

  function peColumnas() {
    const refs = PreciosRef.leer();
    const texto = (key, label, campo) => ({ key, label, tipo: 'texto', val: r => r[campo] || null, txt: r => r[campo] || '(vacío)' });
    const num = (key, label, val, txt) => ({ key, label, tipo: 'num', val, txt: r => val(r) === null ? '—' : txt(val(r)) });
    const fecha = (key, label, campo) => ({ key, label, tipo: 'fecha',
      val: r => r[campo] ? r[campo].slice(0, 10) : null, txt: r => r[campo] ? fmtFechaCorta(r[campo].slice(0, 10)) : 'Nunca' });
    const siNo = (key, label, val) => ({ key, label, tipo: 'texto', val, txt: r => val(r) || '—' });
    const n = v => v === null || v === undefined ? null : Number(v);
    return [
      texto('codigo', 'Código', 'codigo'),
      texto('nombre', 'Nombre', 'nombre'),
      texto('categoria', 'Categoría', 'categoria'),
      texto('proveedor', 'Proveedor', 'proveedor'),
      num('stock', 'Stock', r => Number(r.stock_actual || 0), v => fmtNum(v)),
      num('vendidas', `Vendidas (${state.ventasDiasPrecio}d)`, r => Number(r.cant_vendida || 0), v => fmtNum(v)),
      ...(puedeVerCostos() ? [
        num('costo', 'Costo', r => r.costo ? n(r.costo) : null, v => fmtPeso(v)),
        num('margen', 'Margen %', r => margenPct(r.costo, r.precio_venta), v => v.toFixed(1) + '%'),
      ] : []),
      fecha('compra', 'Última compra', 'compra_fecha'),
      siNo('costo_cambio', '¿Costo cambió?', r => r.compra_fecha ? (r.compra_costo_modificado ? 'Sí' : 'No') : null),
      siNo('tocado', '¿Precio tocado desde la compra?', r => { const t = precioTocadoDesdeCompra(r); return t === null ? null : (t ? 'Sí' : 'No'); }),
      num('precio', 'Precio actual', r => Number(r.precio_venta || 0), v => fmtPeso(v)),
      num('disco', 'Precio Disco', r => refs[r.id]?.precio ?? null, v => fmtPeso(v)),
      num('vs_disco', 'vs Disco', r => PreciosRef.diferencia(refs[r.id], r.precio_venta), v => `${v > 0 ? '+' : ''}${v.toFixed(0)}%`),
      num('zona', 'Típico zona', r => refs[r.id]?.zona?.precio ?? null, v => fmtPeso(v)),
      num('vs_zona', 'vs Zona', r => PreciosRef.diferenciaZona(refs[r.id], r.precio_venta), v => `${v > 0 ? '+' : ''}${v.toFixed(0)}%`),
      fecha('modif', 'Última modif. precio', 'ultima_modificacion_precio'),
      fecha('confirmado', 'Precio confirmado', 'precio_confirmado'),
      { ...num('dias', 'Días sin modificar', r => daysSince(r.ultima_modificacion_precio), v => `${v}d`),
        txt: r => { const d = daysSince(r.ultima_modificacion_precio); return d === null ? 'Nunca' : `${d}d`; } },
      fecha('impresion', 'Última impresión etiqueta', 'ultima_impresion_etiqueta'),
      siNo('etiqueta', '¿Etiqueta al día?', r => r.pendiente_imprimir ? 'Desactualizada' : 'Al día'),
    ];
  }

  function peVisibles() {
    const rows = state.data || [];
    const pe = state.pe;
    if (!pe.vista) {
      const base = rows.filter(r => (!pe.rapido.atrasados || precioAtrasado(r)) && (!pe.rapido.nunca || !r.ultima_modificacion_precio));
      pe.vista = TablaFiltros.aplicar(base, peColumnas(), pe).map(r => r.id);
    }
    const porId = new Map(rows.map(r => [r.id, r]));
    return pe.vista.map(id => porId.get(id)).filter(Boolean);
  }

  const peHayFiltros = () => Object.keys(state.pe.filtros).length > 0 || state.pe.rapido.atrasados || state.pe.rapido.nunca;

  function peTh(key, extra = '') {
    const col = peColumnas().find(c => c.key === key);
    const filtrada = !!state.pe.filtros[key];
    const orden = state.pe.orden?.key === key ? (state.pe.orden.dir === 1 ? '↑' : '↓') : '';
    return `<th${col.tipo === 'num' ? ' class="num"' : ''}${extra}>${esc(col.label)}
      <button type="button" class="inf-col-filtro" data-col="${key}" aria-label="Filtrar u ordenar ${esc(col.label)}"
        aria-pressed="${filtrada}" title="Filtrar u ordenar"
        style="margin-left:4px;border:1px solid ${filtrada || orden ? '#1565c0' : '#c5ced9'};border-radius:4px;cursor:pointer;padding:0 4px;font-size:11px;line-height:16px;background:${filtrada ? '#1565c0' : '#fff'};color:${filtrada ? '#fff' : '#1a2e4a'}">${filtrada ? '▼' : '▾'}${orden}</button></th>`;
  }

  function peKpiFiltro(id, activo, clase, etiqueta, valor, claseValor = '') {
    return `<button type="button" class="inf-kpi ${clase}" data-pe-kpi="${id}" aria-pressed="${activo}"
      title="${activo ? 'Quitar este filtro' : 'Ver solo estos productos'}"
      style="cursor:pointer;text-align:left;font:inherit;${activo ? 'outline:3px solid #1565c0;outline-offset:-1px' : ''}">
      <div class="inf-kpi-label">${etiqueta}</div><div class="inf-kpi-value ${claseValor}">${valor}</div></button>`;
  }

  function renderPreciosEtiquetas(rows) {
    const verCostos  = puedeVerCostos();
    const editable   = puedeEditarPrecios();
    const nuncaPrecio   = rows.filter(r => !r.ultima_modificacion_precio).length;
    const atrasados     = rows.filter(precioAtrasado).length;
    const pendientes    = rows.filter(r => r.pendiente_imprimir).length;
    const conStock      = rows.filter(r => (r.stock_actual || 0) > 0).length;
    const filtroLabel   = (state.diasSinModificarPrecio === 0
      ? 'Todos los productos'
      : `Sin cambios de precio hace ${state.diasSinModificarPrecio}+ días`)
      + ` · Ventas: últimos ${state.ventasDiasPrecio} días`
      + (state.soloConStockPrecio ? ' · Solo con stock' : '');
    const revisados = revisadosHoy();
    const visibles = revisadosPrimero(peVisibles());
    const nRevisados = visibles.filter(r => revisados[r.id]).length;
    const conRef = hayPreciosRef(rows);
    return `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>Precios y Etiquetas</h3>
          <span class="inf-periodo">${esc(filtroLabel)}</span>
        </div>
        <div class="inf-export-btns">
          <button type="button" id="inf-btn-pantalla" class="btn btn-sm" title="Ver la tabla a pantalla completa (Esc para volver)">${pePantallaCompleta() ? '← Volver' : '⛶ Pantalla completa'}</button>
          <details class="inf-pe-cols"><summary class="btn btn-sm">Columnas ▾</summary><div id="inf-pe-cols-lista"></div></details>
          <button id="inf-btn-excel" class="btn btn-sm inf-btn-excel">↓ Excel</button>
          <button id="inf-btn-excel-todos" class="btn btn-sm" title="Descarga todos los productos activos, sin los filtros de arriba">↓ Excel (todos)</button>
          <button id="inf-btn-csv"   class="btn btn-sm">↓ CSV</button>
          ${window.ADMIN_MODE ? '<button id="inf-btn-disco" class="btn btn-sm" title="Trae el precio de Disco Tortuguitas y el típico de zona norte de los productos que se ven en la tabla">Comparar precios</button>' : ''}
          ${editable ? '<button id="inf-btn-revision-excel" class="btn btn-sm" title="Subir el Excel con la columna Nuevo precio completa (número = cambia el precio, ok = precio revisado)">↑ Revisión por Excel</button>' : ''}
        </div>
      </div>
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Productos</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Con stock</div><div class="inf-kpi-value">${conStock}</div></div>
        ${peKpiFiltro('atrasados', state.pe.rapido.atrasados, 'danger', 'Costo subió y precio no', atrasados, 'text-danger')}
        ${peKpiFiltro('nunca', state.pe.rapido.nunca, '', 'Nunca modificaron precio', nuncaPrecio)}
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Etiqueta desactualizada</div><div class="inf-kpi-value">${pendientes}</div></div>
      </div>
      ${editable ? `<div class="inf-hint" style="font-size:12px;color:var(--color-text-secondary);margin:4px 0 8px">
        Escribí el precio nuevo en la columna <b>Nuevo precio</b> y apretá Enter (o salí del campo) para guardarlo.
        Si el producto es de una familia, te pregunta si querés sincronizar al resto.</div>` : ''}
      ${rows.length && (peHayFiltros() || state.pe.orden) ? `<div id="inf-pe-estado" style="font-size:13px;margin:4px 0 8px">
        Mostrando <b>${visibles.length}</b> de ${rows.length} productos ·
        <button type="button" id="inf-pe-limpiar" class="btn btn-sm">Quitar filtros y orden</button></div>` : ''}
      ${nRevisados ? `<div id="inf-pe-revisados" style="font-size:13px;margin:4px 0 8px">
        <b>${nRevisados}</b> revisado${nRevisados === 1 ? '' : 's'} hoy (arriba, en gris) · quedan <b>${visibles.length - nRevisados}</b></div>` : ''}
      ${rows.length === 0 ? `<div class="inf-empty">No hay productos en el filtro seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table inf-pe-tabla">
            <thead><tr>
              ${peTh('codigo')}${peTh('nombre')}${peTh('categoria')}${peTh('proveedor')}
              ${peTh('stock')}${peTh('vendidas')}
              ${verCostos ? peTh('costo') + peTh('margen') : ''}
              ${peTh('compra')}${peTh('costo_cambio')}${peTh('tocado')}
              ${peTh('precio')}
              ${conRef ? peTh('disco') + peTh('vs_disco') + peTh('zona') + peTh('vs_zona') : ''}
              ${editable ? '<th class="num" data-col="nuevo">Nuevo precio</th>' : ''}
              ${peTh('modif')}${peTh('confirmado', ' title="La fecha más nueva entre el último cambio de precio y la última vez que le diste el OK"')}${editable ? '<th data-col="ok"></th>' : ''}${peTh('dias')}
              ${peTh('impresion')}${peTh('etiqueta')}
            </tr></thead>
            <tbody>
              ${visibles.length ? '' : '<tr><td colspan="20">Ningún producto coincide con los filtros.</td></tr>'}
              ${visibles.map(r => {
                const diasPrecio   = daysSince(r.ultima_modificacion_precio);
                const diasPrecioStr = diasPrecio === null
                  ? '<span class="text-danger bold">Nunca</span>'
                  : `<span class="${diasPrecio > 180 ? 'text-danger' : diasPrecio > 90 ? 'text-warning' : ''}">${diasPrecio}d</span>`;
                const tocado = precioTocadoDesdeCompra(r);
                const mg = margenPct(r.costo, r.precio_venta);
                const revisado = !!revisados[r.id];
                return `
                  <tr data-pid="${esc(r.id)}"${revisado ? ' class="inf-pe-revisado"' : (precioAtrasado(r) ? ' style="background:#fff8e1"' : '')}>
                    <td class="mono">${esc(r.codigo)}</td>
                    <td>${esc(r.nombre)}${revisado && editable ? `
                      <button type="button" class="btn btn-sm inf-pe-editar" data-id="${esc(r.id)}" title="Desbloquear para volver a modificarlo">Editar</button>` : ''}</td>
                    <td>${esc(r.categoria)}</td>
                    <td>${esc(r.proveedor)}</td>
                    <td class="num ${r.stock_actual <= 0 ? 'text-danger' : ''}">${fmtNum(r.stock_actual)}</td>
                    <td class="num">${fmtNum(r.cant_vendida)}</td>
                    ${verCostos ? `
                      <td class="num">${r.costo ? fmtPeso(r.costo) : '—'}</td>
                      <td class="num inf-pe-margen ${mg !== null && mg < 15 ? 'text-danger' : ''}">${mg === null ? '—' : mg.toFixed(1) + '%'}</td>` : ''}
                    <td>${r.compra_fecha ? fmtFechaCorta(r.compra_fecha.slice(0,10)) : '<span class="text-warning">Nunca</span>'}</td>
                    <td>${r.compra_fecha ? (r.compra_costo_modificado ? '<span class="text-danger bold">Sí</span>' : 'No') : '—'}</td>
                    <td>${tocado === null ? '—' : (tocado ? 'Sí' : (r.compra_costo_modificado ? '<span class="text-danger bold">No</span>' : 'No'))}</td>
                    <td class="num inf-pe-precio">${fmtPeso(r.precio_venta)}</td>
                    ${conRef ? celdasDisco(r) : ''}
                    ${editable ? `<td class="num">
                      <input type="number" class="inf-pe-nuevo" data-id="${esc(r.id)}" min="0" step="10"
                             data-costo="${r.costo || 0}" data-actual="${r.precio_venta || 0}"${revisado ? ' disabled' : ''}
                             style="width:90px;text-align:right" aria-label="Nuevo precio de ${esc(r.nombre)}">
                      <div class="inf-pe-prev" style="font-size:11px;color:#8090a0;min-height:14px"></div>
                    </td>` : ''}
                    <td>${r.ultima_modificacion_precio ? fmtFechaCorta(r.ultima_modificacion_precio.slice(0,10)) : '<span class="text-danger">Nunca</span>'}</td>
                    <td>${r.precio_confirmado ? fmtFechaCorta(r.precio_confirmado.slice(0,10)) : '<span class="text-danger">Nunca</span>'}</td>
                    ${editable ? `<td>${revisado ? '<span title="Revisado hoy">✓</span>' : `<button class="btn btn-sm inf-pe-ok" data-id="${esc(r.id)}" title="El precio está bien: marcar como revisado hoy">OK</button>`}</td>` : ''}
                    <td class="num">${diasPrecioStr}</td>
                    <td>${r.ultima_impresion_etiqueta ? fmtFechaCorta(r.ultima_impresion_etiqueta.slice(0,10)) : '<span class="text-warning">Nunca</span>'}</td>
                    <td>${r.pendiente_imprimir ? '<span class="text-danger bold">Desactualizada</span>' : '<span class="text-success">Al día</span>'}</td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>
        ${conRef ? '<div style="font-size:11px;color:#8090a0;margin-top:4px">Precios de referencia: Precios Claros (SEPA), Secretaría de Comercio, CC BY 4.0, y web de Disco. Precios de lista, sin promociones.</div>' : ''}
      `}
    `;
  }

  // Color y texto de una diferencia porcentual contra un precio de referencia.
  const celdaDif = (clase, dif) => `<td class="num ${clase} ${dif > 10 ? 'text-danger' : dif < -10 ? 'text-warning' : ''}">${dif === null ? '—' : `${dif > 0 ? '+' : ''}${dif.toFixed(0)}%`}</td>`;

  function celdasDisco(r) {
    const ref = refDe(r);
    if (!ref) return '<td class="num">—</td>'.repeat(4);
    const fechaDato = ref.fechaDato || ref.fecha.slice(0, 10);
    const dias = daysSince(fechaDato);
    const nota = ref.estado === 'ok' ? '' : PreciosRef.ESTADOS[ref.estado];
    const detalle = [ref.nombre, `${ref.fuente === 'sepa' ? 'Precios Claros' : 'Web de Disco'} del ${fmtFechaCorta(fechaDato)}`].filter(Boolean).join(' · ');
    const z = ref.zona;
    const detalleZona = z ? `${z.cadenas} cadena(s), de ${fmtPeso(z.min)} a ${fmtPeso(z.max)} · Precios Claros del ${fmtFechaCorta(z.fecha)}` : '';
    const link = /^https:\/\/www\.disco\.com\.ar\//.test(ref.link || '') ? ref.link : '';
    const precio = ref.precio > 0 ? fmtPeso(ref.precio) : '—';
    const dif = PreciosRef.diferencia(ref, r.precio_venta);
    return `<td class="num inf-pe-disco" title="${esc(detalle)}">
        ${link ? `<a href="${esc(link)}" target="_blank" rel="noopener">${precio}</a>` : precio}
        ${nota ? `<div style="font-size:11px;color:#8090a0">${esc(nota)}</div>` : ''}
        ${dias > 7 ? `<div class="text-warning" style="font-size:11px">hace ${dias}d</div>` : ''}</td>
      ${celdaDif('inf-pe-vsdisco', dif)}
      <td class="num inf-pe-zona" title="${esc(detalleZona)}">${z ? fmtPeso(z.precio) : '—'}
        ${z ? `<div style="font-size:11px;color:#8090a0">${z.cadenas} cadena${z.cadenas === 1 ? '' : 's'}</div>` : ''}</td>
      ${celdaDif('inf-pe-vszona', PreciosRef.diferenciaZona(ref, r.precio_venta))}`;
  }

  async function compararConDisco() {
    const filas = peVisibles();
    if (!filas.length) return;
    const boton = () => ge('inf-btn-disco');
    boton().disabled = true;
    boton().textContent = 'Conectando…';
    try {
      const programa = await PreciosRef.estado();
      if (programa?.sepa === 'preparando') {
        alert('El buscador todavía está bajando Precios Claros. Tarda unos minutos la primera vez: mirá la ventana negra y volvé a apretar el botón cuando diga "listo".');
        return;
      }
      if (programa?.sepa === 'sin_datos' && !confirm('No se pudo bajar Precios Claros. ¿Buscar solo en la web de Disco?')) return;
      if (!programa) {
        alert('El buscador de precios no está abierto.\n\nAbrí "Iniciar precios.bat" (carpeta precios_referencia del sistema) en esta compu y volvé a apretar el botón.\n\nSi el navegador pregunta si permitís acceder a otras apps de este equipo, elegí Permitir.');
        return;
      }
      await PreciosRef.consultar(filas, (n, total) => { if (boton()) { boton().disabled = true; boton().textContent = `Buscando ${n}/${total}…`; } });
    } catch (e) {
      alert('Se cortó la búsqueda de precios: ' + e.message);
    } finally {
      // Si mientras tanto se cambió de informe, no redibujar encima.
      if (state.reporte === 'precios_etiquetas' && boton()) { state.pe.vista = null; rerenderPreciosEtiquetas(); }
    }
  }

  // ── Precios y Etiquetas: lo ya revisado hoy ─────────────────────────────────
  // Marca de trabajo de ESTE equipo (no sincroniza): qué filas se confirmaron o
  // cambiaron hoy desde esta pantalla. El dato del negocio ya queda en el producto.

  const CLAVE_REVISADOS = 'sga_precios_revisados';
  const hoyLocal = () => new Date().toLocaleDateString('sv-SE');

  function revisadosHoy() {
    try {
      const g = JSON.parse(localStorage.getItem(CLAVE_REVISADOS));
      return g?.dia === hoyLocal() ? g.ids : {};
    } catch { return {}; }
  }

  function marcarRevisado(id, si = true) {
    const ids = revisadosHoy();
    if (si) ids[id] = Date.now(); else delete ids[id];
    localStorage.setItem(CLAVE_REVISADOS, JSON.stringify({ dia: hoyLocal(), ids }));
  }

  // Lo revisado va arriba (lo último primero); el resto queda en su orden.
  function revisadosPrimero(filas) {
    const ids = revisadosHoy();
    return [...filas.filter(r => ids[r.id]).sort((a, b) => ids[b.id] - ids[a.id]), ...filas.filter(r => !ids[r.id])];
  }

  // ── Precios y Etiquetas: pantalla completa y columnas visibles ──────────────

  const CLAVE_COLS = 'sga_precios_columnas_ocultas';   // por equipo, no sincroniza
  const CLASE_FULL = 'inf-pe-full';
  const pePantallaCompleta = () => document.body.classList.contains(CLASE_FULL);

  function colsOcultas() {
    try { return new Set(JSON.parse(localStorage.getItem(CLAVE_COLS)) || []); } catch { return new Set(); }
  }

  function escPantalla(e) {
    if (e.key !== 'Escape') return;
    // Con un menú o una ventana encima, Escape es de ellos.
    const arriba = document.elementFromPoint(2, 2);
    if (document.getElementById('sga-filtro-menu') || !ge('inf-results')?.contains(arriba)) return;
    e.preventDefault();
    ponerPantallaCompleta(false);
  }

  function ponerPantallaCompleta(si) {
    document.body.classList.toggle(CLASE_FULL, si);
    if (si) window.addEventListener('keydown', escPantalla, true);
    else window.removeEventListener('keydown', escPantalla, true);
    const boton = ge('inf-btn-pantalla');
    if (boton) boton.textContent = si ? '← Volver' : '⛶ Pantalla completa';
  }

  const claveCol = th => th.dataset.col || th.querySelector('.inf-col-filtro')?.dataset.col || '';

  function aplicarColumnas() {
    const tabla = document.querySelector('.inf-pe-tabla');
    if (!tabla) return;
    const ocultas = colsOcultas();
    [...tabla.querySelectorAll('thead th')].forEach((th, i) => {
      const ocultar = ocultas.has(claveCol(th));
      tabla.querySelectorAll(`tr > :nth-child(${i + 1}):not([colspan])`).forEach(c => { c.style.display = ocultar ? 'none' : ''; });
    });
  }

  // La lista sale del encabezado de la tabla, así nunca queda desfasada de las columnas reales.
  function armarMenuColumnas() {
    const lista = ge('inf-pe-cols-lista');
    if (!lista) return;
    const ocultas = colsOcultas();
    const nombres = { nuevo: 'Nuevo precio', ok: 'Botón OK' };
    const columnas = peColumnas();
    const claves = [...document.querySelectorAll('.inf-pe-tabla thead th')].map(claveCol).filter(k => k && k !== 'nombre');
    lista.innerHTML = claves.map(k => `<label><input type="checkbox" value="${k}"${ocultas.has(k) ? '' : ' checked'}>
      ${esc(nombres[k] || columnas.find(c => c.key === k)?.label || k)}</label>`).join('')
      + '<button type="button" class="btn btn-sm" id="inf-pe-cols-todas">Mostrar todas</button>';
    const guardar = s => { localStorage.setItem(CLAVE_COLS, JSON.stringify([...s])); aplicarColumnas(); };
    lista.querySelectorAll('input').forEach(chk => chk.addEventListener('change', () => {
      const s = colsOcultas();
      if (chk.checked) s.delete(chk.value); else s.add(chk.value);
      guardar(s);
    }));
    ge('inf-pe-cols-todas').addEventListener('click', () => {
      lista.querySelectorAll('input').forEach(chk => { chk.checked = true; });
      guardar(new Set());
    });
  }

  // ── Precios y Etiquetas: edición de precio en la misma pantalla ─────────────

  function attachPreciosListeners() {
    if (state.reporte !== 'precios_etiquetas') return;
    const refrescar = () => { state.pe.vista = null; rerenderPreciosEtiquetas(); };
    document.querySelectorAll('.inf-col-filtro').forEach(btn => btn.addEventListener('click', () => {
      const columnas = peColumnas();
      const rapido = state.pe.rapido;
      TablaFiltros.abrirMenu({
        ancla: btn, columna: columnas.find(c => c.key === btn.dataset.col), columnas,
        filas: (state.data || []).filter(r => (!rapido.atrasados || precioAtrasado(r)) && (!rapido.nunca || !r.ultima_modificacion_precio)),
        estado: state.pe, alCambiar: refrescar,
      });
    }));
    document.querySelectorAll('[data-pe-kpi]').forEach(btn => btn.addEventListener('click', () => {
      state.pe.rapido[btn.dataset.peKpi] = !state.pe.rapido[btn.dataset.peKpi];
      refrescar();
    }));
    ge('inf-pe-limpiar')?.addEventListener('click', () => { state.pe = peEstadoInicial(); refrescar(); });
    document.querySelectorAll('.inf-pe-editar').forEach(btn => btn.addEventListener('click', () => {
      marcarRevisado(btn.dataset.id, false);
      rerenderPreciosEtiquetas();
      const campo = document.querySelector(`.inf-pe-nuevo[data-id="${btn.dataset.id}"]`);
      campo?.scrollIntoView({ block: 'center' });
      campo?.focus();
    }));
    const inputs = [...document.querySelectorAll('.inf-pe-nuevo:not(:disabled)')];
    inputs.forEach((inp, i) => {
      inp.addEventListener('input', () => mostrarPrevisualizacion(inp));
      inp.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        const nextId = inputs[i + 1]?.dataset.id || null;
        guardarPrecioInline(inp, nextId);
      });
      inp.addEventListener('blur', () => guardarPrecioInline(inp, null));
    });
  }

  // Antes/después del margen mientras se escribe -- el cambio todavía no se guardó.
  function mostrarPrevisualizacion(inp) {
    const prev = inp.parentElement.querySelector('.inf-pe-prev');
    if (!prev) return;
    const nuevo = parseFloat(inp.value);
    if (!(nuevo > 0) || !puedeVerCostos()) { prev.textContent = ''; return; }
    const costo = parseFloat(inp.dataset.costo) || 0;
    const mg = margenPct(costo, nuevo);
    prev.textContent = mg === null ? '' : `margen ${mg.toFixed(1)}%`;
    prev.style.color = mg !== null && mg < 0 ? '#c62828' : '#8090a0';
  }

  let guardandoPrecio = false;

  function guardarPrecioInline(inp, focoSiguienteId) {
    if (guardandoPrecio) return;          // Enter dispara blur al re-renderizar: no guardar dos veces
    const id    = inp.dataset.id;
    const nuevo = window.SGA_Utils.roundMoney(parseFloat(inp.value));
    const actual = parseFloat(inp.dataset.actual) || 0;
    if (!(nuevo > 0) || Math.abs(nuevo - actual) < 0.005) {
      if (focoSiguienteId) document.querySelector(`.inf-pe-nuevo[data-id="${focoSiguienteId}"]`)?.focus();
      return;
    }
    if (!puedeEditarPrecios()) { alert('No tenés permiso para modificar precios.'); return; }
    const row = (state.data || []).find(r => r.id === id);
    if (!row) return;

    const costo = parseFloat(row.costo) || 0;
    if (costo > 0 && nuevo < costo) {
      if (!confirm(`${row.nombre}: el precio nuevo (${fmtPeso(nuevo)}) es MENOR que el costo (${fmtPeso(costo)}). ¿Guardar igual?`)) {
        inp.value = '';
        mostrarPrevisualizacion(inp);
        return;
      }
    }

    // El bloqueo dura hasta que termine TODO el flujo (incluido el wizard de familia):
    // al abrirse el wizard el input pierde el foco y su blur volveria a guardar el mismo
    // precio y abriria un segundo wizard.
    guardandoPrecio = true;
    inp.dataset.actual = String(nuevo);
    try {
      // Mismo UPDATE que Compras/Editor/Operaciones de Stock: sync_status='pending'
      // para que viaje al otro dispositivo, y ultima_modificacion_precio para que
      // las etiquetas sugeridas detecten que hay que reimprimir.
      const ts = window.SGA_Utils.formatISODate(new Date());
      window.SGA_DB.conOrigenCambio({ origen: 'informe_precios', detalle: 'Informes → Precios y Etiquetas' }, () =>
        window.SGA_DB.run(
          `UPDATE productos SET precio_venta=?, ultima_modificacion_precio=?, sync_status='pending', updated_at=? WHERE id=?`,
          [nuevo, ts, ts, id]
        ));
      aplicarPrecioEnFila(row, nuevo, null, ts);
      marcarRevisado(id);
      window.SGA_Utils.showNotification('Precio actualizado', 'success', 1500);
    } catch (e) {
      guardandoPrecio = false;
      alert('No se pudo guardar el precio: ' + e.message);
      return;
    }

    const terminar = () => {
      guardandoPrecio = false;
      rerenderPreciosEtiquetas();
      if (focoSiguienteId) document.querySelector(`.inf-pe-nuevo[data-id="${focoSiguienteId}"]`)?.focus();
    };

    // Familia: mismo wizard que al cambiar un precio en el Editor, en Compras o en
    // Operaciones de Stock. Lo que se sincroniza ahí se refleja en las filas de ESTE
    // reporte (si esos productos están en la lista) sin tener que volver a generarlo.
    if (Familia.tieneFamilia(id)) {
      Familia.showHerenciaModal({
        prodId: id,
        prodNombre: row.nombre,
        nuevoCosto: costo,
        nuevoPrecio: nuevo,
        onSync: s => {
          const hermano = (state.data || []).find(r => r.id === s.id);
          if (s.hp) marcarRevisado(s.id);
          if (hermano) aplicarPrecioEnFila(hermano, s.hp ? s.pvNvo : null, s.hc ? s.costoNvo : null,
                                           window.SGA_Utils.formatISODate(new Date()));
        },
        onDone: terminar,
      });
    } else {
      terminar();
    }
  }

  // Refleja en la fila en memoria lo que ya se escribió en la base.
  function aplicarPrecioEnFila(row, precio, costo, ts) {
    if (precio != null) {
      row.precio_venta = precio;
      row.ultima_modificacion_precio = ts;
      row.pendiente_imprimir = 1;   // el precio cambió después de la última impresión
    }
    if (costo != null) row.costo = costo;
  }

  // Redibuja SIN volver a consultar (no mueve el orden ni pierde el scroll).
  function rerenderPreciosEtiquetas() {
    const resultsEl = ge('inf-results');
    if (!resultsEl || !state.data) return;
    const scroll = resultsEl.scrollTop;
    const wrap = resultsEl.querySelector('.inf-table-wrap');
    const scrollWrap = wrap ? wrap.scrollTop : 0;
    resultsEl.innerHTML = renderPreciosEtiquetas(state.data);
    resultsEl.scrollTop = scroll;
    const wrapNuevo = resultsEl.querySelector('.inf-table-wrap');
    if (wrapNuevo) wrapNuevo.scrollTop = scrollWrap;
    attachExportListeners();
  }

  // ── REPORT 9: Salidas de Stock (no venta) ─────────────────────────────────────

  function renderSalidasStock(rows) {
    const totCant   = rows.reduce((s, r) => s + (r.cantidad_total || 0), 0);
    const totCosto  = rows.reduce((s, r) => s + (r.costo_total || 0), 0);
    const totVenta  = rows.reduce((s, r) => s + (r.venta_total || 0), 0);
    const totMovs   = rows.reduce((s, r) => s + (r.num_movimientos || 0), 0);
    const filtroLabel = (TIPO_SALIDA_LABEL[state.tipoSalida] || 'Todos los tipos')
      + (state.motivoSalida ? ` · Motivo: ${state.motivoSalida}` : '');
    return `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>Salidas de Stock (no venta)</h3>
          <span class="inf-periodo">Período: ${esc(fmtPeriodo())} · ${esc(filtroLabel)}</span>
        </div>
        <div class="inf-export-btns">
          <button id="inf-btn-excel" class="btn btn-sm inf-btn-excel">↓ Excel</button>
          <button id="inf-btn-csv"   class="btn btn-sm">↓ CSV</button>
        </div>
      </div>
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Personas</div><div class="inf-kpi-value">${rows.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Movimientos</div><div class="inf-kpi-value">${fmtNum(totMovs)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Unidades</div><div class="inf-kpi-value">${fmtNum(totCant)}</div></div>
        <div class="inf-kpi highlight"><div class="inf-kpi-label">Valor a costo</div><div class="inf-kpi-value">${fmtPeso(totCosto)}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Valor a precio de venta</div><div class="inf-kpi-value">${fmtPeso(totVenta)}</div></div>
      </div>
      ${rows.length === 0 ? `<div class="inf-empty">No hay salidas de stock (no venta) en el período seleccionado.</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Persona</th>
              <th class="num">Movimientos</th>
              <th class="num">Unidades</th>
              <th class="num">Consumo</th>
              <th class="num">Rotura</th>
              <th class="num">Vencimiento</th>
              <th class="num">Ajuste de stock</th>
              <th class="num">Valor a costo</th>
              <th class="num">Valor a precio de venta</th>
            </tr></thead>
            <tbody>
              ${rows.map(r => `
                <tr class="inf-sal-persona" data-id="${esc(r.usuario_id)}" style="cursor:pointer"
                    title="Ver el detalle de ${esc(r.usuario)}">
                  <td><button type="button" aria-pressed="false"
                        style="background:none;border:0;padding:0;font:inherit;font-weight:700;color:var(--color-primary);cursor:pointer;text-decoration:underline">${esc(r.usuario)}</button></td>
                  <td class="num">${fmtNum(r.num_movimientos)}</td>
                  <td class="num">${fmtNum(r.cantidad_total, 2)}</td>
                  <td class="num">${r.cant_consumo > 0 ? fmtNum(r.cant_consumo, 2) : '—'}</td>
                  <td class="num ${r.cant_rotura > 0 ? 'text-danger' : ''}">${r.cant_rotura > 0 ? fmtNum(r.cant_rotura, 2) : '—'}</td>
                  <td class="num ${r.cant_vencimiento > 0 ? 'text-danger' : ''}">${r.cant_vencimiento > 0 ? fmtNum(r.cant_vencimiento, 2) : '—'}</td>
                  <td class="num">${r.cant_ajuste > 0 ? fmtNum(r.cant_ajuste, 2) : '—'}</td>
                  <td class="num bold">${fmtPeso(r.costo_total)}</td>
                  <td class="num">${fmtPeso(r.venta_total)}</td>
                </tr>
              `).join('')}
            </tbody>
            <tfoot><tr>
              <td>TOTAL</td>
              <td class="num">${fmtNum(totMovs)}</td>
              <td class="num">${fmtNum(totCant, 2)}</td>
              <td colspan="4"></td>
              <td class="num bold">${fmtPeso(totCosto)}</td>
              <td class="num">${fmtPeso(totVenta)}</td>
            </tr></tfoot>
          </table>
        </div>
        <div id="inf-sal-detalle">${renderSalidasDetalle()}</div>
      `}
    `;
  }

  // ── REPORT 10: Grupos de Sustitutos ─────────────────────────────────────────────
  //
  // Auditoria del modelo producto_sustitutos (producto_id, referencia_id): no hay
  // tabla de "grupo" con ID propio, asi que una referencia_id puede terminar
  // apuntando a un producto que, a su vez, tiene su propia fila con OTRA
  // referencia_id (cadena de dos niveles) — el sistema no la resuelve en ningun
  // lado, asi que el stock/reposicion de esos seguidores queda huerfano. Este
  // reporte detecta esos casos para poder corregirlos a mano.

  function queryGruposSustitutos() {
    const sid = state.sucursalId;
    const rows = window.SGA_DB.query(`
      SELECT
        ps.referencia_id AS ref_id,
        ref_p.nombre     AS ref_nombre,
        ref_p.activo     AS ref_activo,
        ref_cb.codigo    AS ref_codigo,
        ps.producto_id   AS miembro_id,
        m.nombre         AS miembro_nombre,
        mcb.codigo       AS miembro_codigo,
        m.activo         AS miembro_activo,
        COALESCE(st.cantidad, 0) AS miembro_stock,
        (SELECT ps2.referencia_id FROM producto_sustitutos ps2
          WHERE ps2.producto_id = ps.referencia_id
            AND ps2.referencia_id IS NOT NULL
            AND ps2.referencia_id != ps.referencia_id
          LIMIT 1) AS ref_real_id
      FROM producto_sustitutos ps
      JOIN productos m      ON m.id = ps.producto_id
      JOIN productos ref_p  ON ref_p.id = ps.referencia_id
      LEFT JOIN codigos_barras ref_cb ON ref_cb.producto_id = ps.referencia_id AND ref_cb.es_principal = 1
      LEFT JOIN codigos_barras mcb    ON mcb.producto_id    = ps.producto_id  AND mcb.es_principal = 1
      LEFT JOIN stock st ON st.producto_id = ps.producto_id AND st.sucursal_id = ?
      WHERE ps.referencia_id IS NOT NULL
      ORDER BY ref_p.nombre COLLATE NOCASE, m.nombre COLLATE NOCASE
    `, [sid]);

    const refRealIds = [...new Set(rows.map(r => r.ref_real_id).filter(Boolean))];
    const refRealMap = {};
    if (refRealIds.length) {
      window.SGA_DB.query(`
        SELECT p.id, p.nombre, cb.codigo
        FROM productos p
        LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
        WHERE p.id IN (${refRealIds.map(() => '?').join(',')})
      `, refRealIds).forEach(r => { refRealMap[r.id] = r; });
    }

    const grupos = new Map();
    rows.forEach(r => {
      if (!grupos.has(r.ref_id)) {
        grupos.set(r.ref_id, {
          ref_id: r.ref_id, ref_nombre: r.ref_nombre, ref_codigo: r.ref_codigo,
          miembros: [], stock_total: 0, anomalia: false, ref_inactiva: r.ref_activo === 0,
          ref_real_nombre: null, ref_real_codigo: null, ref_real_id: null,
        });
      }
      const g = grupos.get(r.ref_id);
      g.miembros.push({ id: r.miembro_id, nombre: r.miembro_nombre, codigo: r.miembro_codigo, stock: r.miembro_stock, activo: r.miembro_activo });
      g.stock_total += (r.miembro_stock || 0);
      // La orden de compra le pide a la referencia y descarta el grupo si esta inactiva.
      if (g.ref_inactiva) g.anomalia = true;
      if (r.ref_real_id && refRealMap[r.ref_real_id]) {
        g.anomalia = true;
        g.ref_real_id = r.ref_real_id;
        g.ref_real_nombre = refRealMap[r.ref_real_id].nombre;
        g.ref_real_codigo = refRealMap[r.ref_real_id].codigo;
      }
    });

    return [...grupos.values()];
  }

  // Productos activos que ni son referencia de nadie ni tienen a nadie apuntándoles —
  // candidatos a sumar a un grupo existente. Filtro aparte del informe principal
  // (pedido del usuario, 4/11/2026): no tiene sentido mezclarlos en la misma tabla,
  // que es por grupo, pero sirve poder verlos para decidir si agruparlos.
  function queryProductosSinGrupo() {
    return window.SGA_DB.query(`
      SELECT p.id, p.nombre, cb.codigo, COALESCE(st.cantidad, 0) AS stock
      FROM productos p
      LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
      LEFT JOIN stock st ON st.producto_id = p.id AND st.sucursal_id = ?
      WHERE p.activo = 1
        AND p.id NOT IN (SELECT producto_id FROM producto_sustitutos)
      ORDER BY p.nombre COLLATE NOCASE
    `, [state.sucursalId]);
  }

  function renderProductosSinGrupo(rows) {
    if (!rows.length) return `<div class="inf-empty" style="margin-top:10px">No hay productos activos sin grupo de sustitutos.</div>`;
    return `
      <div class="inf-table-wrap" style="margin-top:10px">
        <div style="font-weight:700;margin:4px 2px 8px">Productos sin grupo (${rows.length})</div>
        <table class="inf-table">
          <thead><tr><th>Nombre</th><th>Código</th><th class="num">Stock</th><th></th></tr></thead>
          <tbody>
            ${rows.map(r => `
              <tr>
                <td>${esc(r.nombre)}</td>
                <td class="mono">${esc(r.codigo || '—')}</td>
                <td class="num">${fmtNum(r.stock)}</td>
                <td><button class="btn btn-sm inf-btn-asignar-grupo" data-id="${esc(r.id)}" data-nombre="${esc(r.nombre)}">+ Agregar a un grupo</button></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  // Coincide si el texto aparece en el nombre/código de la referencia o de CUALQUIER
  // miembro — buscar "arroz" tiene que encontrar el grupo aunque "arroz" solo esté en
  // el nombre de un miembro, no en el de la referencia.
  const grupoCoincide = (g, ids) => ids.has(g.ref_id) || g.miembros.some(m => ids.has(m.id));

  function renderGruposSustitutos(grupos) {
    const needle = (state.sustFiltroTexto || '').trim();
    // Motor único: null = sin filtro
    const ids = needle ? Buscador.idsQueCoinciden(needle, { incluirInactivos: true }) : null;
    const gruposFiltrados = ids ? grupos.filter(g => grupoCoincide(g, ids)) : grupos;
    const totMiembros = gruposFiltrados.reduce((s, g) => s + g.miembros.length, 0);
    const conProblema = gruposFiltrados.filter(g => g.anomalia).length;
    let sinGrupo = state.sustMostrarSinGrupo ? queryProductosSinGrupo() : null;
    if (sinGrupo && ids) sinGrupo = sinGrupo.filter(r => ids.has(r.id));
    return `
      <div class="inf-report-header">
        <div class="inf-report-title">
          <h3>Grupos de Sustitutos</h3>
          <span class="inf-periodo">Estado actual — no depende de un período</span>
        </div>
        <div class="inf-export-btns">
          <button id="inf-btn-auditar" class="btn btn-sm" title="Revisa duplicados, ciclos, cadenas y referencias inexistentes en TODOS los grupos">🔎 Auditar integridad</button>
          <button id="inf-btn-excel" class="btn btn-sm inf-btn-excel">↓ Excel</button>
          <button id="inf-btn-csv"   class="btn btn-sm">↓ CSV</button>
        </div>
      </div>
      <input type="text" id="inf-sust-filtro" class="input-full" placeholder="Filtrar por nombre o código (referencia o cualquier miembro)…"
             value="${esc(state.sustFiltroTexto || '')}" autocomplete="off" style="margin:4px 2px 14px">
      <div class="inf-kpi-row">
        <div class="inf-kpi"><div class="inf-kpi-label">Grupos</div><div class="inf-kpi-value">${gruposFiltrados.length}</div></div>
        <div class="inf-kpi"><div class="inf-kpi-label">Productos agrupados</div><div class="inf-kpi-value">${totMiembros}</div></div>
        <div class="inf-kpi ${conProblema > 0 ? 'danger' : ''}"><div class="inf-kpi-label">Con problema</div><div class="inf-kpi-value ${conProblema > 0 ? 'text-danger' : ''}">${conProblema}</div></div>
      </div>
      ${gruposFiltrados.length === 0 ? `<div class="inf-empty">${needle ? `No hay grupos que coincidan con "${esc(state.sustFiltroTexto.trim())}".` : 'No hay grupos de sustitutos armados.'}</div>` : `
        <div class="inf-table-wrap">
          <table class="inf-table">
            <thead><tr>
              <th>Referencia</th><th>Código</th><th>Miembros</th>
              <th class="num">Stock total</th><th>¿Problema?</th><th></th>
            </tr></thead>
            <tbody>
              ${gruposFiltrados.map(g => `
                <tr class="${g.anomalia ? 'row-danger' : ''}">
                  <td><strong>${esc(g.ref_nombre)}</strong></td>
                  <td class="mono">${esc(g.ref_codigo || '—')}</td>
                  <td>${g.miembros.map(m => `${esc(m.nombre)}${m.activo ? '' : ' (inactivo)'}`).join('<br>')}</td>
                  <td class="num">${fmtNum(g.stock_total)}</td>
                  <td>${g.anomalia
                    ? [
                        g.ref_real_nombre
                          ? `<span class="text-danger bold">Sí</span> — "${esc(g.ref_nombre)}" ya no es la referencia real: a su vez apunta a "${esc(g.ref_real_nombre)}". Correspondería que estos miembros formen parte del grupo de "${esc(g.ref_real_nombre)}".`
                          : '',
                        g.ref_inactiva
                          ? `<span class="text-danger bold">Sí</span> — La referencia "${esc(g.ref_nombre)}" está <strong>inactiva</strong>: la orden de compra descarta este grupo. Conviene migrar la referencia a otro miembro.`
                          : '',
                      ].filter(Boolean).join('<br>')
                    : '<span class="text-success">No</span>'}</td>
                  <td>
                    <div style="display:flex;flex-direction:column;gap:6px;min-width:150px">
                      ${g.ref_real_nombre ? `<button class="btn btn-sm btn-primary inf-btn-aceptar-sug" data-ref-id="${esc(g.ref_id)}" title="Pasa estos miembros al grupo de &quot;${esc(g.ref_real_nombre)}&quot;">✔ Aceptar sugerencia</button>` : ''}
                      <button class="btn btn-sm inf-btn-editar-grupo" data-ref-id="${esc(g.ref_id)}" title="Elegir qué productos quedan en el grupo, cuál es la referencia, o sumar uno nuevo">✎ Editar grupo…</button>
                    </div>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `}
      <label style="display:flex;align-items:center;gap:6px;font-size:13px;color:var(--color-text-secondary);cursor:pointer;margin:14px 2px 0">
        <input type="checkbox" id="inf-chk-sin-grupo" ${state.sustMostrarSinGrupo ? 'checked' : ''}>
        Mostrar también productos activos sin grupo de sustitutos
      </label>
      ${sinGrupo ? renderProductosSinGrupo(sinGrupo) : ''}
    `;
  }

  // ── EXPORT ────────────────────────────────────────────────────────────────────

  function attachExportListeners() {
    ge('inf-btn-excel')?.addEventListener('click', () => exportExcel());
    ge('inf-btn-csv')?.addEventListener('click',   () => exportCSV());
    // "Precios y Etiquetas": catálogo completo, ignorando los filtros de pantalla.
    ge('inf-btn-excel-todos')?.addEventListener('click', () => exportExcel(queryPreciosEtiquetas(true), true));
    attachPreciosListeners();
    if (state.reporte !== 'precios_etiquetas') ponerPantallaCompleta(false);
    ge('inf-btn-pantalla')?.addEventListener('click', () => ponerPantallaCompleta(!pePantallaCompleta()));
    armarMenuColumnas();
    aplicarColumnas();
    ge('inf-btn-disco')?.addEventListener('click', compararConDisco);
    ge('inf-btn-revision-excel')?.addEventListener('click', () => RevisionPrecios.abrir({ alTerminar: () => ge('inf-btn-generar')?.click() }));
    document.querySelectorAll('.inf-pe-ok').forEach(btn => btn.addEventListener('click', () => {
      const ts = RevisionPrecios.marcarOk(btn.dataset.id);
      const row = (state.data || []).find(r => r.id === btn.dataset.id);
      if (row) { row.precio_revisado_en = ts; row.precio_confirmado = ts; }
      marcarRevisado(btn.dataset.id);
      rerenderPreciosEtiquetas();
    }));
    ge('inf-chk-sin-grupo')?.addEventListener('change', e => {
      state.sustMostrarSinGrupo = e.target.checked;
      rerenderVistaSustitutos();
    });
    const filtroEl = ge('inf-sust-filtro');
    filtroEl?.addEventListener('input', () => {
      state.sustFiltroTexto = filtroEl.value;
      const cursor = filtroEl.selectionStart;
      rerenderVistaSustitutos();
      // El re-render reemplaza el input entero (innerHTML) — sin esto, cada tecla
      // le hace perder el foco y escribir se vuelve imposible.
      const nuevoFiltro = ge('inf-sust-filtro');
      if (nuevoFiltro) { nuevoFiltro.focus(); nuevoFiltro.setSelectionRange(cursor, cursor); }
    });
    document.querySelectorAll('.inf-btn-asignar-grupo').forEach(btn =>
      btn.addEventListener('click', () => abrirAsignarGrupoSustituto(btn.dataset.id, btn.dataset.nombre)));
    document.querySelectorAll('.inf-btn-aceptar-sug').forEach(btn =>
      btn.addEventListener('click', () => aceptarSugerenciaSustitutos(btn.dataset.refId)));
    document.querySelectorAll('.inf-btn-editar-grupo').forEach(btn =>
      btn.addEventListener('click', () => abrirEditorGrupoSustitutos(btn.dataset.refId)));
    ge('inf-btn-auditar')?.addEventListener('click', abrirAuditoriaSustitutos);
  }

  function refrescarReporteSustitutos() {
    const resultsEl = ge('inf-results');
    const scroll = resultsEl ? resultsEl.scrollTop : 0;
    state.data = queryGruposSustitutos();
    if (resultsEl) {
      resultsEl.innerHTML = renderGruposSustitutos(state.data);
      resultsEl.scrollTop = scroll;
    }
    attachExportListeners();
  }

  // Igual que refrescarReporteSustitutos() pero SIN volver a consultar la base — para el
  // filtro de texto y el checkbox "sin grupo", que no cambian ningún dato, solo qué parte
  // de lo que ya está en memoria (state.data) se muestra. Evita pegarle a SQLite en cada
  // tecla tipeada.
  function rerenderVistaSustitutos() {
    const resultsEl = ge('inf-results');
    if (!resultsEl || !state.data) return;
    const scroll = resultsEl.scrollTop;
    resultsEl.innerHTML = renderGruposSustitutos(state.data);
    resultsEl.scrollTop = scroll;
    attachExportListeners();
  }

  // Asignar un producto SIN grupo a uno existente (o bootstrear uno nuevo con el elegido como
  // referencia). El producto de origen no tiene grupo, así que no puede ser a su vez referencia
  // de nadie (seguidoresDe siempre vacío) — GruposSustitutos.moverMiembro toma siempre el camino
  // simple, sin arrastrar a nadie.
  function abrirAsignarGrupoSustituto(prodId, prodNombre) {
    if (!window.SGA_Permisos?.can('can_editar_productos')) {
      alert('No tenés permiso para modificar grupos de sustitutos.');
      return;
    }
    const overlay = document.createElement('div');
    overlay.id = 'inf-sust-asignar';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
    overlay.innerHTML = `
      <div role="dialog" aria-label="Agregar a un grupo de sustitutos" style="background:#fff;border-radius:12px;max-width:480px;width:100%;box-shadow:0 10px 40px rgba(0,0,0,.3)">
        <div style="padding:16px 20px;border-bottom:1px solid #eee">
          <div style="font-weight:700;font-size:1.05em">Agregar "${esc(prodNombre)}" a un grupo</div>
          <div style="font-size:.85em;color:#667;margin-top:4px">Buscá el producto que ya es (o va a pasar a ser) la referencia del grupo.</div>
        </div>
        <div style="padding:16px 20px">
          <input type="text" id="sa-buscar" class="input-full" placeholder="Buscar por nombre o código…" autocomplete="off">
          <div id="sa-dd" style="display:none;max-height:220px;overflow-y:auto;background:#fff;border:1px solid #ddd;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.15);margin-top:4px"></div>
        </div>
        <div style="padding:12px 20px;border-top:1px solid #eee;display:flex;justify-content:flex-end">
          <button class="btn btn-sm" id="sa-cancelar">Cancelar</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); } };
    const cerrar = () => { document.removeEventListener('keydown', onKey, true); overlay.remove(); };
    document.addEventListener('keydown', onKey, true);
    overlay.querySelector('#sa-cancelar').addEventListener('click', cerrar);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) cerrar(); });

    const buscar = ge('sa-buscar');
    const dd = ge('sa-dd');
    const nav = Buscador.attachDropdownKeyboard(buscar, {
      getItems: () => dd.querySelectorAll('.sri'),
      highlightClass: 'sust-hl',
    });
    buscar.addEventListener('input', () => {
      nav.reset();
      const q = buscar.value.trim();
      if (q.length < 2) { dd.style.display = 'none'; return; }
      const resultados = Buscador.porTexto(q, { sucursalId: state.sucursalId, limite: 12 }).filter(p => p.id !== prodId);
      Buscador.pintarDropdown(dd, resultados, (p) => {
        GruposSustitutos.moverMiembro(prodId, p.id);
        window.SGA_Sync?.pushPending?.();
        cerrar();
        refrescarReporteSustitutos();
      }, { esReferencia: p => GruposSustitutos.referenciaRealDe(p.id) === p.id });
    });
    buscar.focus();
  }

  // "Editar grupo…": mismo concepto que el paso de confirmación de Compras (tildar qué productos
  // quedan en el grupo y elegir cuál es la referencia), pero partiendo de los miembros actuales:
  // lo destildado SALE del grupo. Todo se aplica junto con GruposSustitutos.definirGrupo.
  function abrirEditorGrupoSustitutos(refId) {
    if (!window.SGA_Permisos?.can('can_editar_productos')) {
      alert('No tenés permiso para modificar grupos de sustitutos.');
      return;
    }
    const ids = GruposSustitutos.involucradosDe(refId);
    if (!ids.length) return;
    const rows = window.SGA_DB.query(`
      SELECT p.id, p.nombre, p.activo, cb.codigo, COALESCE(st.cantidad, 0) AS stock
      FROM productos p
      LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
      LEFT JOIN stock st ON st.producto_id = p.id AND st.sucursal_id = ?
      WHERE p.id IN (${ids.map(() => '?').join(',')})
      ORDER BY p.nombre COLLATE NOCASE
    `, [state.sucursalId, ...ids]);
    const nombreDe = id => rows.find(r => r.id === id)?.nombre || '—';
    // Referencia sugerida: la raiz de la cadena; si esa esta inactiva, el activo con mas stock.
    let sugerida = GruposSustitutos.raizDe(refId);
    if (rows.find(r => r.id === sugerida)?.activo === 0) {
      const activos = rows.filter(r => r.activo !== 0).sort((a, b) => b.stock - a.stock);
      if (activos.length) sugerida = activos[0].id;
    }

    // Fila de un miembro (tilde + nombre/código/stock + radio de referencia). Reusada
    // tanto en el render inicial como al sumar un producto nuevo por el buscador.
    const filaMiembro = (r) => {
      const hoy = GruposSustitutos.referenciaRealDe(r.id);
      const nota = hoy && hoy !== r.id ? `hoy apunta a "${esc(nombreDe(hoy))}"` : (hoy === r.id ? 'hoy es referencia' : '');
      return `<label style="display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid #f3f3f3;cursor:pointer">
        <input type="checkbox" class="sg-miembro" value="${esc(r.id)}" checked>
        <span style="flex:1;min-width:0">
          <span style="font-weight:600">${esc(r.nombre)}${r.activo === 0 ? ' <span style="color:#c62828;font-weight:500">(inactivo)</span>' : ''}</span>
          <span style="display:block;font-size:.78em;color:#889">${esc(r.codigo || 'sin código')} · stock ${fmtNum(r.stock)}${nota ? ' · ' + nota : ''}</span>
        </span>
        <span style="display:flex;align-items:center;gap:4px;font-size:.82em;color:#445;white-space:nowrap">
          <input type="radio" name="sg-ref" class="sg-ref" value="${esc(r.id)}" ${r.id === sugerida ? 'checked' : ''}> Referencia
        </span>
      </label>`;
    };

    const overlay = document.createElement('div');
    overlay.id = 'inf-sust-editor';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
    overlay.innerHTML = `
      <div role="dialog" aria-label="Editar grupo de sustitutos" style="background:#fff;border-radius:12px;max-width:640px;width:100%;max-height:90vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.3)">
        <div style="padding:16px 20px;border-bottom:1px solid #eee">
          <div style="font-weight:700;font-size:1.05em">Editar grupo de sustitutos</div>
          <div style="font-size:.85em;color:#667;margin-top:4px">Tildá los productos que forman el grupo y marcá cuál es la <strong>referencia</strong> (el que se pide al proveedor). Los destildados salen del grupo.</div>
        </div>
        <div style="padding:12px 20px 0;border-bottom:1px solid #eee;position:relative">
          <input type="text" id="sg-buscar" class="input-full" placeholder="Sumar un producto al grupo por nombre o código…" autocomplete="off" style="margin-bottom:6px">
          <div id="sg-dd" style="position:absolute;left:20px;right:20px;top:44px;z-index:10;display:none;max-height:220px;overflow-y:auto;background:#fff;border:1px solid #ddd;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.15)"></div>
          <div id="sg-nota-extra" style="font-size:.78em;color:#e65100;margin-bottom:10px"></div>
        </div>
        <div id="sg-lista" style="padding:8px 20px;overflow-y:auto;flex:1">
          ${rows.map(filaMiembro).join('')}
        </div>
        <div style="padding:12px 20px;border-top:1px solid #eee">
          <div id="sg-aviso" style="font-size:.82em;color:#556;margin-bottom:10px"></div>
          <div style="display:flex;gap:8px;justify-content:flex-end">
            <button class="btn btn-sm" id="sg-cancelar">Cancelar</button>
            <button class="btn btn-sm btn-primary" id="sg-confirmar">Confirmar</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    // El modal captura su propio teclado: Escape cierra solo esto, nunca la pantalla de atrás.
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); }
    };
    const cerrar = () => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
    };
    document.addEventListener('keydown', onKey, true);

    const chks = () => [...overlay.querySelectorAll('.sg-miembro')];
    const refSel = () => overlay.querySelector('.sg-ref:checked')?.value;
    const pintar = () => {
      const ref = refSel();
      chks().forEach(c => { if (c.value === ref) { c.checked = true; c.disabled = true; } else c.disabled = false; });
      const quedan = chks().filter(c => c.checked);
      const salen = chks().filter(c => !c.checked);
      overlay.querySelector('#sg-aviso').innerHTML =
        `Quedan <strong>${quedan.length}</strong> en el grupo, referencia: <strong>${esc(nombreDe(ref))}</strong>.` +
        (salen.length ? ` Salen del grupo: ${salen.map(c => esc(nombreDe(c.value))).join(', ')}.` : '') +
        (quedan.length < 2 ? ' <span style="color:#c62828">Con un solo producto el grupo se disuelve.</span>' : '');
    };
    overlay.addEventListener('change', pintar);
    pintar();

    // Buscador para sumar un producto nuevo al grupo (motor único, SGA_Buscador). Si lo
    // elegido es a su vez referencia de otros (seguidoresDe), hay que sumar también a esos
    // seguidores — dejarlo afuera crearía una cadena rota (ver diagnosticar/invariante #2).
    const buscar = ge('sg-buscar');
    const dd = ge('sg-dd');
    const nav = Buscador.attachDropdownKeyboard(buscar, {
      getItems: () => dd.querySelectorAll('.sri'),
      highlightClass: 'sust-hl',
    });
    buscar.addEventListener('input', () => {
      nav.reset();
      const q = buscar.value.trim();
      if (q.length < 2) { dd.style.display = 'none'; return; }
      const resultados = Buscador.porTexto(q, { sucursalId: state.sucursalId, limite: 12 })
        .filter(p => !ids.includes(p.id));
      Buscador.pintarDropdown(dd, resultados, (p) => {
        buscar.value = '';
        dd.style.display = 'none';
        const nuevosIds = [p.id, ...GruposSustitutos.seguidoresDe(p.id).map(f => f.id)]
          .filter(id => !ids.includes(id));
        if (!nuevosIds.length) return;
        const nuevasRows = window.SGA_DB.query(`
          SELECT p.id, p.nombre, p.activo, cb.codigo, COALESCE(st.cantidad, 0) AS stock
          FROM productos p
          LEFT JOIN codigos_barras cb ON cb.producto_id = p.id AND cb.es_principal = 1
          LEFT JOIN stock st ON st.producto_id = p.id AND st.sucursal_id = ?
          WHERE p.id IN (${nuevosIds.map(() => '?').join(',')})
        `, [state.sucursalId, ...nuevosIds]);
        ids.push(...nuevosIds);
        rows.push(...nuevasRows);
        ge('sg-lista').insertAdjacentHTML('beforeend', nuevasRows.map(filaMiembro).join(''));
        overlay.querySelector('#sg-nota-extra').innerHTML = nuevosIds.length > 1
          ? `Se sumaron también sus seguidores (si no los movés, quedarían apuntando a una referencia que a su vez apunta a otra): ` +
            `${esc(nuevasRows.filter(r => r.id !== p.id).map(r => r.nombre).join(', '))}.`
          : '';
        pintar();
      });
    });
    overlay.addEventListener('mousedown', e => { if (e.target.closest('#sg-dd') || e.target === buscar) return; dd.style.display = 'none'; });

    overlay.querySelector('#sg-cancelar').addEventListener('click', cerrar);
    overlay.addEventListener('mousedown', e => { if (e.target === overlay) cerrar(); });
    overlay.querySelector('#sg-confirmar').addEventListener('click', () => {
      const referenciaId = refSel();
      const miembros = chks().filter(c => c.checked).map(c => c.value);
      if (miembros.length < 2 && !confirm('Quedaría un solo producto: el grupo se disuelve y todos quedan sueltos. ¿Seguir?')) return;
      try {
        GruposSustitutos.definirGrupo({ miembros, referenciaId, involucrados: ids });
      } catch (e) {
        alert('No se pudo aplicar el cambio: ' + e.message);
        return;
      }
      cerrar();
      window.SGA_Sync?.pushPending?.();
      refrescarReporteSustitutos();
    });
    overlay.querySelector('.sg-ref:checked')?.focus();
  }

  // "Auditar integridad": revisa TODOS los grupos con GruposSustitutos.diagnosticar() y deja
  // reparar cada problema (duplicados, referencias inexistentes, cadenas, ciclos, referencias sin
  // fila propia). Cada reparacion pasa por el motor y marca los productos para sincronizar.
  function abrirAuditoriaSustitutos() {
    if (!window.SGA_Permisos?.can('can_editar_productos')) {
      alert('No tenés permiso para modificar grupos de sustitutos.');
      return;
    }
    const G = GruposSustitutos;
    const nom = (id) => window.SGA_DB.query('SELECT nombre FROM productos WHERE id = ?', [id])[0]?.nombre
      || '(producto eliminado)';

    const overlay = document.createElement('div');
    overlay.id = 'inf-sust-auditoria';
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
    document.body.appendChild(overlay);

    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cerrar(); } };
    const cerrar = () => { document.removeEventListener('keydown', onKey, true); overlay.remove(); refrescarReporteSustitutos(); };
    document.addEventListener('keydown', onKey, true);

    const seccion = (titulo, cuerpo) => `<div style="margin:0 0 14px"><div style="font-weight:700;margin-bottom:6px">${titulo}</div>${cuerpo}</div>`;
    const fila = (html, boton) => `<div style="display:flex;gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid #f3f3f3"><div style="flex:1;min-width:0">${html}</div>${boton || ''}</div>`;

    const pintar = () => {
      const d = G.diagnosticar();
      const bloques = [];

      const sinProducto = d.inexistentes.filter(x => x.falta === 'producto').length;
      if (sinProducto || d.sinFilaPropia.length) {
        bloques.push(seccion('Reparación automática (segura)', fila(
          `${d.sinFilaPropia.length} referencia(s) sin fila propia (su stock no suma al del grupo) y ` +
          `${sinProducto} fila(s) de productos que ya no existen.`,
          '<button class="btn btn-sm btn-primary" data-aud="auto">Reparar</button>')));
      }

      const fantasmas = {};
      d.inexistentes.filter(x => x.falta === 'referencia').forEach(x => {
        (fantasmas[x.referencia_id] = fantasmas[x.referencia_id] || []).push(x.producto_id);
      });
      const idsFantasma = Object.keys(fantasmas);
      if (idsFantasma.length) {
        bloques.push(seccion('Referencia que ya no existe', idsFantasma.map(fid => fila(
          `Estos productos apuntan a una referencia eliminada: <strong>${esc(fantasmas[fid].map(nom).join(', '))}</strong>.<br>
           Nueva referencia: <select data-aud-nueva="${esc(fid)}" class="input-full" style="max-width:300px">
             ${fantasmas[fid].map(id => `<option value="${esc(id)}">${esc(nom(id))}</option>`).join('')}</select>`,
          `<button class="btn btn-sm btn-primary" data-aud="fantasma" data-id="${esc(fid)}">Reparar</button>`)).join('')));
      }

      if (d.duplicados.length) {
        bloques.push(seccion('Productos con más de una referencia', d.duplicados.map(x => fila(
          `<strong>${esc(nom(x.producto_id))}</strong> tiene ${x.referencias.length} referencias. Dejar solo:<br>
           <select data-aud-dup="${esc(x.producto_id)}" class="input-full" style="max-width:300px">
             ${[...new Set(x.referencias)].map(r => `<option value="${esc(r)}">${esc(nom(r))}</option>`).join('')}</select>`,
          `<button class="btn btn-sm btn-primary" data-aud="dup" data-id="${esc(x.producto_id)}">Dejar solo esta</button>`)).join('')));
      }

      if (d.cadenas.length) {
        const refs = [...new Set(d.cadenas.map(c => c.referencia_id))];
        bloques.push(seccion('Cadenas (una referencia que apunta a otra)', refs.map(r => fila(
          `<strong>${esc(nom(r))}</strong> es referencia de ${esc(d.cadenas.filter(c => c.referencia_id === r).map(c => nom(c.producto_id)).join(', '))}
           pero a su vez apunta a otra referencia.`,
          `<button class="btn btn-sm btn-primary" data-aud="cadena" data-id="${esc(r)}">Corregir</button>
           <button class="btn btn-sm" data-aud="editar" data-id="${esc(r)}">Editar grupo…</button>`)).join('')));
      }

      if (d.ciclos.length) {
        bloques.push(seccion('Ciclos (se apuntan entre sí)', d.ciclos.map(c => fila(
          `${esc(c.map(nom).join(' → '))} → ${esc(nom(c[0]))}. Nadie es la referencia real: elegí cuál lo es.`,
          `<button class="btn btn-sm btn-primary" data-aud="editar" data-id="${esc(c[0])}">Resolver…</button>`)).join('')));
      }

      overlay.innerHTML = `
        <div role="dialog" aria-label="Auditoría de integridad de grupos de sustitutos" style="background:#fff;border-radius:12px;max-width:760px;width:100%;max-height:90vh;display:flex;flex-direction:column;box-shadow:0 10px 40px rgba(0,0,0,.3)">
          <div style="padding:16px 20px;border-bottom:1px solid #eee;font-weight:700">🔎 Auditoría de integridad de grupos de sustitutos</div>
          <div id="inf-aud-cuerpo" style="padding:14px 20px;overflow-y:auto;flex:1;font-size:.92em">
            ${d.ok
              ? '<div style="color:#2e7d32;font-weight:600">✔ Todo en orden: ningún producto con dos referencias, sin cadenas, sin ciclos y sin referencias inexistentes.</div>'
              : bloques.join('')}
          </div>
          <div style="padding:12px 20px;border-top:1px solid #eee;display:flex;justify-content:flex-end">
            <button class="btn btn-sm" data-aud="cerrar">Cerrar</button>
          </div>
        </div>`;
    };

    overlay.addEventListener('click', (e) => {
      const b = e.target.closest('[data-aud]');
      if (!b) { if (e.target === overlay) cerrar(); return; }
      const accion = b.dataset.aud, id = b.dataset.id;
      try {
        if (accion === 'cerrar') { cerrar(); return; }
        if (accion === 'auto') G.repararAutomatico();
        else if (accion === 'fantasma') G.repararReferenciaInexistente(id, overlay.querySelector(`[data-aud-nueva="${CSS.escape(id)}"]`).value);
        else if (accion === 'dup') G.repararDuplicado(id, overlay.querySelector(`[data-aud-dup="${CSS.escape(id)}"]`).value);
        else if (accion === 'cadena') G.corregirCadena(id);
        else if (accion === 'editar') { cerrar(); abrirEditorGrupoSustitutos(id); return; }
      } catch (err) {
        alert('No se pudo reparar: ' + err.message);
      }
      window.SGA_Sync?.pushPending?.();
      pintar();
    });
    pintar();
  }

  // "Aceptar sugerencia" del reporte Grupos de Sustitutos: repunta los miembros del grupo roto a
  // la referencia real (GruposSustitutos.corregirCadena) y vuelve a armar el reporte.
  function aceptarSugerenciaSustitutos(refId) {
    const g = (state.data || []).find(x => x.ref_id === refId);
    if (!g) return;
    if (!window.SGA_Permisos?.can('can_editar_productos')) {
      alert('No tenés permiso para modificar grupos de sustitutos.');
      return;
    }
    const nombres = g.miembros.map(m => '• ' + m.nombre).join('\n');
    if (!confirm(
      `Pasar al grupo de "${g.ref_real_nombre}":\n\n${nombres}\n\n` +
      `Su referencia pasa de "${g.ref_nombre}" a "${g.ref_real_nombre}".`
    )) return;
    try {
      GruposSustitutos.corregirCadena(refId);
    } catch (e) {
      alert('No se pudo aplicar el cambio: ' + e.message);
      return;
    }
    window.SGA_Sync?.pushPending?.();
    refrescarReporteSustitutos();
  }

  // rowsOverride / sinFiltros: solo "Precios y Etiquetas" -> "Excel (todos)".
  function buildExportRows(rowsOverride = null, sinFiltros = false) {
    const rep     = state.reporte;
    // "Precios y Etiquetas" exporta lo que se ve (filtros y orden de columnas); "(todos)" pasa su propia lista.
    const rows    = rowsOverride || (rep === 'precios_etiquetas' ? peVisibles() : state.data) || [];
    const title   = REPORTES.find(r => r.id === rep)?.label || rep;
    const periodo = rep === 'aging_cc'    ? `Estado al ${new Date().toLocaleDateString('es-AR')}` :
                    rep === 'stock_muerto' ? `Sin ventas en los últimos ${state.diasSinMovimiento} días` :
                    rep === 'salidas_stock' ? `Período: ${fmtPeriodo()} · ${TIPO_SALIDA_LABEL[state.tipoSalida] || 'Todos los tipos'}${state.motivoSalida ? ` · Motivo: ${state.motivoSalida}` : ''}` :
                    rep === 'sustitutos_grupos' ? `Estado al ${new Date().toLocaleDateString('es-AR')}` :
                    rep === 'precios_etiquetas' ? (sinFiltros || state.diasSinModificarPrecio === 0
                      ? 'Todos los productos'
                      : `Sin cambios de precio hace ${state.diasSinModificarPrecio}+ días`)
                      + ` · Ventas: últimos ${state.ventasDiasPrecio} días`
                      + (!sinFiltros && state.soloConStockPrecio ? ' · Solo con stock' : '')
                      + (!sinFiltros && peHayFiltros() ? ' · Con filtros de columna' : '') :
                    `Período: ${fmtPeriodo()}`;

    if (rep === 'ventas_producto' || rep === 'analitica_producto') {
      const headers = ['Código','Nombre','Categoría','Proveedor','Costo actual','Precio actual',
                       'Stock actual','Cant. vendida','Costo total','Venta total','Utilidad','Margen %'];
      const data = rows.map(r => [r.codigo, r.nombre, r.categoria, r.proveedor,
        r.costo_actual, r.precio_actual, r.stock_actual, r.cant_vendida,
        r.costo_total, r.venta_total, r.utilidad, r.margen_pct]);
      return { title, periodo, headers, data, formatos: { moneda: [4, 5, 8, 9, 10] } };
    }
    if (rep === 'control_stock') {
      return { title, periodo, ...ControlStockInforme.filasExcel(rows), formatos: { fechaHora: [0], moneda: [8, 9] } };
    }
    if (rep === 'iva_cobros') {
      const d = rows, sec = [];
      d.cobros.forEach(m => sec.push(['Plata recibida', m.nombre, m.monto, '', '', '', '']));
      [['21', 'IVA 21%', 0.21], ['10.5', 'IVA 10,5%', 0.105], ['sd', 'Sin alícuota cargada', 0]].forEach(([k, n, r]) => {
        const b = d.ventas[k].bruto, nv = b / (1 + r);
        sec.push(['Ventas y compras por alícuota', n, b, nv, b - nv, d.compras[k], d.compras[k] * r]);
      });
      return { title, periodo, headers: ['Sección', 'Concepto', 'Monto / vendido con IVA', 'Neto vendido', 'IVA débito', 'Neto comprado', 'IVA crédito'], data: sec };
    }
    if (rep === 'ventas_lineas') {
      const headers = ['N° Venta','Fecha','Hora','Vendedor','Cliente','Código','Producto','Categoría',
                       'Cantidad','Precio unitario','Descuento ítem','Subtotal','Costo unitario'];
      const data = rows.map(r => {
        const f = new Date(r.fecha);
        return ['#' + r.venta_id.slice(-6), diaLocalISO(f),
          f.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }),
          r.vendedor, r.cliente ? r.cliente.trim() : 'Consumidor final', r.codigo, r.producto, r.categoria,
          r.cantidad, r.precio_unitario, r.descuento_item, r.subtotal, r.costo_unitario];
      });
      return { title, periodo, headers, data, formatos: { fecha: [1], moneda: [9, 10, 11, 12] } };
    }
    if (rep === 'compras_proveedor') {
      const headers = ['Fecha','Proveedor','Tipo','Comprobante','Neto','IVA 21%','IVA 10,5%','Imp. interno',
                       'Perc. IVA','Perc. IIBB','Otros / dif.','Total','Desglose impositivo'];
      // fecha 'AAAA-MM-DD': el Excel la baja como fecha real y los importes con formato $ (ver exportExcel).
      const data = rows.map(r => [r.fecha, r.proveedor, r.tipo, r.comprobante,
        r.neto, r.iva21, r.iva105, r.interno, r.percIva, r.percIibb, r.dif, r.total,
        r.discriminado ? 'Sí' : 'No (importe único)']);
      return { title, periodo, headers, data, formatos: { fecha: [0], moneda: [4, 5, 6, 7, 8, 9, 10, 11] } };
    }
    if (rep === 'ventas_transaccion') {
      const headers = ['N° Venta','Fecha','Hora','Vendedor','Subtotal','Descuento','Total','Forma de pago','Cliente'];
      const data = rows.map(r => {
        const fecha = new Date(r.fecha);
        const pagos = parsePagos(r.pagos_raw).map(p => `${MEDIO_LABEL[p.medio]||p.medio} $${p.monto.toFixed(2)}`).join(', ');
        return ['#'+r.id.slice(-6), diaLocalISO(fecha),
          fecha.toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit'}),
          r.vendedor, r.subtotal, r.descuento, r.total, pagos,
          r.cliente ? r.cliente.trim() : 'Consumidor final'];
      });
      return { title, periodo, headers, data, formatos: { fecha: [1], moneda: [4, 5, 6] } };
    }
    if (rep === 'quiebres_stock') {
      const headers = ['Código','Producto','Proveedor','Grupo de sustitutos','Veces que quebró','Venía sin stock',
                       'Días sin stock','Racha más larga (días)','Stock actual','Stock mín.',
                       'Veces pedido','Veces recibido','Pausado','Revisar stock'];
      const data = filasQuiebresVisibles(rows).map(r => [r.codigo, r.nombre, r.proveedor, r.en_grupo ? 'Sí' : 'No',
        r.veces, r.venia ? 'Sí' : 'No', r.dias, r.racha, r.stock_actual, r.stock_minimo,
        r.veces_pedido, r.veces_recibido, r.pausado ? 'Sí' : 'No', r.revisar.join(' | ')]);
      return { title, periodo, headers, data };
    }
    if (rep === 'aging_cc') {
      const headers = ['Cliente','Teléfono','Saldo deudor','Tope crédito',
                       'Impaga desde','Última compra','Último pago','Días de mora','Categoría'];
      const cats = ['Reciente','Normal','Alta','Crítica'];
      const data = rows.map(r => {
        const dias   = daysSince(r.deuda_desde);
        const catIdx = dias === null ? 0 : dias <= 30 ? 0 : dias <= 60 ? 1 : dias <= 90 ? 2 : 3;
        return [`${r.nombre} ${r.apellido}`, r.telefono, r.balance, r.tope_deuda,
          r.deuda_desde ? r.deuda_desde.slice(0,10) : '',
          r.ultima_compra ? r.ultima_compra.slice(0,10) : '',
          r.ultimo_pago   ? r.ultimo_pago.slice(0,10)   : '',
          dias ?? '', cats[catIdx]];
      });
      return { title, periodo, headers, data, formatos: { fecha: [4, 5, 6], moneda: [2, 3] } };
    }
    if (rep === 'bajas_precio') {
      const headers = ['Producto','Código','Precio antes','Precio actual','Baja %','Fecha de la baja','Stock','Etiqueta'];
      const data = rows.map(r => [r.nombre, r.codigo, r.precio_antes, r.precio_actual,
        Math.round(r.baja_pct * 10) / 10, r.fecha_baja ? r.fecha_baja.slice(0, 10) : '', r.stock_actual,
        r.etiqueta_al_dia ? 'Impresa' : 'Sin actualizar']);
      return { title, periodo, headers, data, formatos: { fecha: [5], moneda: [2, 3] } };
    }
    if (rep === 'accesos_usuarios') {
      const headers = ['Usuario','Superficie','Equipo','Inicio','Cierre','Duración (min)','Cerró','Cómo se cerró','Siguiente ingreso en el equipo'];
      const data = rows.map(r => [r.usuario, r.superficie, r.equipo,
        r.inicio || '', r.cierre || '',
        r.duracion_min ?? '', r.cerro, COMO_CIERRE[r.como] || r.como, r.siguiente]);
      return { title, periodo, headers, data, formatos: { fechaHora: [3, 4] } };
    }
    if (rep === 'resumen_diario') {
      const headers = ['Fecha','Ventas','Cobranza de ventas','Cobranza de deuda','Vuelto a favor','Otros ingresos',
                       'Total recibido','Efectivo','Mercado Pago','Tarjeta','Transferencia','Otros medios',
                       'Cta. Cte. (fiada)','Egresos','Neto','Descuento por redondeo de vuelto'];
      const data = rows.map(r => [r.dia, r.num_ventas,
        r.cobranza_ventas, r.cobranza_deuda, r.vuelto_favor, r.otros_ingresos,
        r.total_recibido, r.efectivo, r.mercadopago, r.tarjeta, r.transferencia, r.otros,
        r.cuenta_corriente, r.egresos, r.neto, r.descuento_redondeo]);
      return { title, periodo, headers, data, formatos: { fecha: [0], moneda: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] } };
    }
    if (rep === 'salidas_stock') {
      const headers = ['Persona','Movimientos','Unidades','Consumo','Rotura','Vencimiento','Ajuste de stock','Valor a costo','Valor a precio de venta'];
      const data = rows.map(r => [r.usuario, r.num_movimientos, r.cantidad_total,
        r.cant_consumo, r.cant_rotura, r.cant_vencimiento, r.cant_ajuste, r.costo_total, r.venta_total]);
      const detalle = {
        nombre: 'Detalle',
        headers: ['Fecha','Producto','Código','Motivo','Cantidad','Costo unitario','Precio de venta unitario',
                  'Valor a costo','Valor a precio de venta','Persona','Cargado por','Observaciones'],
        formatos: { fechaHora: [0], moneda: [5, 6, 7, 8] },
        data: salidasVisibles().map(d => [d.fecha, d.producto, d.codigo || '',
          motivoSalida(d.motivo), d.cantidad, d.costo_unitario, d.precio_venta_unitario,
          d.costo_total, d.venta_total, d.usuario, d.registrado_por || '', d.observaciones || '']),
      };
      return { title, periodo, headers, data, detalle, formatos: { moneda: [7, 8] } };
    }
    if (rep === 'stock_muerto') {
      const headers = ['Código','Nombre','Categoría','Proveedor',
                       'Stock','Costo unitario','Costo inmovilizado','Última venta','Días sin venta'];
      const data = rows.map(r => {
        const dias = daysSince(r.ultima_venta);
        return [r.codigo, r.nombre, r.categoria, r.proveedor,
          r.stock_actual, r.costo, r.costo_inmovilizado,
          r.ultima_venta ? r.ultima_venta.slice(0,10) : 'Nunca', dias ?? 'Nunca'];
      });
      return { title, periodo, headers, data, formatos: { fecha: [7], moneda: [5, 6] } };
    }
    if (rep === 'precios_etiquetas') {
      const verCostos = puedeVerCostos();
      const headers = ['Código','Todos los códigos','Nombre','Categoría','Proveedor',
                       'Stock actual', `Cant. vendida (${state.ventasDiasPrecio} días)`,
                       ...(verCostos ? ['Costo actual','Margen %'] : []),
                       'Última compra','¿Costo cambió en esa compra?','¿Precio tocado desde esa compra?',
                       'Precio actual','Nuevo precio',
                       'Última modificación de precio','Precio confirmado (último cambio u OK)','Días sin modificar',
                       'Última impresión de etiqueta','¿Etiqueta al día?'];
      const data = rows.map(r => {
        const dias = daysSince(r.ultima_modificacion_precio);
        const tocado = precioTocadoDesdeCompra(r);
        const mg = margenPct(r.costo, r.precio_venta);
        return [r.codigo, r.todos_codigos || '', r.nombre, r.categoria, r.proveedor,
          r.stock_actual, r.cant_vendida,
          ...(verCostos ? [r.costo || '', mg === null ? '' : Math.round(mg * 10) / 10] : []),
          r.compra_fecha ? r.compra_fecha.slice(0,10) : 'Nunca',
          r.compra_fecha ? (r.compra_costo_modificado ? 'Sí' : 'No') : '',
          tocado === null ? '' : (tocado ? 'Sí' : 'No'),
          r.precio_venta, '',
          r.ultima_modificacion_precio ? r.ultima_modificacion_precio.slice(0,10) : 'Nunca',
          r.precio_confirmado ? r.precio_confirmado.slice(0,10) : 'Nunca',
          dias ?? 'Nunca',
          r.ultima_impresion_etiqueta ? r.ultima_impresion_etiqueta.slice(0,10) : 'Nunca',
          r.pendiente_imprimir ? 'Desactualizada' : 'Al día'];
      });
      // Al final, para no correr las columnas que ya existían.
      if (hayPreciosRef(rows)) {
        headers.push('Precio Disco', 'Mi precio vs Disco %', 'Estado Disco', 'Consultado el', 'Link Disco',
          'Precio típico zona norte', 'Mi precio vs zona %', 'Cadenas', 'Fuente Disco');
        rows.forEach((r, i) => {
          const ref = refDe(r);
          const dif = PreciosRef.diferencia(ref, r.precio_venta);
          data[i].push(ref?.precio ?? '', dif === null ? '' : Math.round(dif * 10) / 10,
            ref ? PreciosRef.ESTADOS[ref.estado] : '', ref ? ref.fecha.slice(0, 10) : '', ref?.link || '');
          const difZona = PreciosRef.diferenciaZona(ref, r.precio_venta);
          data[i].push(ref?.zona?.precio ?? '', difZona === null ? '' : Math.round(difZona * 10) / 10,
            ref?.zona?.cadenas ?? '', ref?.precio ? (ref.fuente === 'sepa' ? 'Precios Claros' : 'Web de Disco') : '');
        });
      }
      const col = nombres => nombres.map(n => headers.indexOf(n)).filter(i => i >= 0);
      return { title, periodo, headers, data, formatos: {
        fecha: col(['Última compra', 'Última modificación de precio', 'Precio confirmado (último cambio u OK)',
                    'Última impresión de etiqueta', 'Consultado el']),
        moneda: col(['Costo actual', 'Precio actual', 'Nuevo precio', 'Precio Disco', 'Precio típico zona norte']) } };
    }
    if (rep === 'sustitutos_grupos') {
      const headers = ['Referencia','Código','Miembros','Stock total','¿Problema?','Detalle'];
      const data = rows.map(r => [r.ref_nombre, r.ref_codigo,
        r.miembros.map(m => m.nombre + (m.activo ? '' : ' (inactivo)')).join(' | '),
        r.stock_total,
        r.anomalia ? 'Sí' : 'No',
        r.anomalia ? `"${r.ref_nombre}" ya no es referencia real, apunta a "${r.ref_real_nombre}"` : '']);
      return { title, periodo, headers, data };
    }
    return null;
  }

  // Día local 'AAAA-MM-DD' de una fecha/ISO (las ventas guardan UTC: el día que ve el usuario es el local).
  function diaLocalISO(f) {
    const d = f instanceof Date ? f : new Date(f);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  // Formatos reales de Excel. Cada informe declara en `formatos` los índices de columna: `fecha` (ISO 'AAAA-MM-DD…'),
  // `fechaHora` (ISO con hora, en hora local) y `moneda` ($). Lo que no es una fecha válida (p. ej. 'Nunca') queda como texto.
  // Se escriben números de serie de Excel (no Date) para evitar corrimientos de zona horaria.
  const FORMATO_FECHA = 'dd/mm/yyyy', FORMATO_FECHA_HORA = 'dd/mm/yyyy hh:mm', FORMATO_MONEDA = '"$" #,##0.00;-"$" #,##0.00';

  function aSerieExcel(valor, conHora) {
    if (typeof valor !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(valor)) return null;
    if (!conHora) return Date.UTC(+valor.slice(0, 4), +valor.slice(5, 7) - 1, +valor.slice(8, 10)) / 86400000 + 25569;
    const d = new Date(valor);
    if (isNaN(d)) return null;
    return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()) / 86400000 + 25569;
  }

  // Arma una hoja con formatos. `filasPrevias` = filas antes del encabezado (título, período…).
  function hojaConFormatos(previas, headers, data, formatos = {}) {
    const fecha = formatos.fecha || [], fechaHora = formatos.fechaHora || [], moneda = formatos.moneda || [];
    const filas = data.map(f => f.map((v, c) => {
      if (fecha.includes(c)) return aSerieExcel(v, false) ?? v;
      if (fechaHora.includes(c)) return aSerieExcel(v, true) ?? v;
      return v;
    }));
    const wsData = [...previas, headers, ...filas];
    const ws = window.XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = headers.map((_, c) => ({ wch: fecha.includes(c) ? 12 : fechaHora.includes(c) ? 17 : moneda.includes(c) ? 16 : 18 }));
    for (let i = previas.length + 1; i < wsData.length; i++) {
      headers.forEach((_, c) => {
        const cel = ws[window.XLSX.utils.encode_cell({ r: i, c })];
        if (!cel || cel.t !== 'n') return;
        if (fecha.includes(c)) cel.z = FORMATO_FECHA;
        else if (fechaHora.includes(c)) cel.z = FORMATO_FECHA_HORA;
        else if (moneda.includes(c)) cel.z = FORMATO_MONEDA;
      });
    }
    return ws;
  }

  function exportExcel(rowsOverride = null, sinFiltros = false) {
    if (!window.XLSX) { alert('Librería XLSX no disponible.'); return; }
    const ed = buildExportRows(rowsOverride, sinFiltros);
    if (!ed) return;
    const ws = hojaConFormatos([[ed.title], [ed.periodo], []], ed.headers, ed.data, ed.formatos);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, ed.title.slice(0, 31));
    if (ed.detalle) {
      const wsDet = hojaConFormatos([], ed.detalle.headers, ed.detalle.data, ed.detalle.formatos);
      window.XLSX.utils.book_append_sheet(wb, wsDet, ed.detalle.nombre);
    }
    window.XLSX.writeFile(wb, `${ed.title.replace(/\s+/g, '_')}_${state.desde || 'hoy'}.xlsx`);
  }

  function exportCSV() {
    const ed = buildExportRows();
    if (!ed) return;
    const escCell = (cell) => {
      const s = String(cell == null ? '' : cell);
      return s.includes(',') || s.includes('"') || s.includes('\n') ? `"${s.replace(/"/g,'""')}"` : s;
    };
    // En el CSV las fechas se leen como el usuario las ve (dd/mm/aaaa [hh:mm]); los importes quedan como número.
    const legibles = (data, formatos = {}) => data.map(f => f.map((v, c) => {
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return v;
      if ((formatos.fecha || []).includes(c)) return fmtFechaCorta(v);
      if ((formatos.fechaHora || []).includes(c)) return fmtFechaHora(v);
      return v;
    }));
    const allRows = [[ed.title], [ed.periodo], [], ed.headers, ...legibles(ed.data, ed.formatos),
      ...(ed.detalle ? [[], [ed.detalle.nombre], ed.detalle.headers, ...legibles(ed.detalle.data, ed.detalle.formatos)] : [])];
    const csv = allRows.map(row => row.map(escCell).join(',')).join('\n');
    const blob = new Blob(['' + csv], { type: 'text/csv;charset=utf-8;' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href = url;
    a.download = `${ed.title.replace(/\s+/g, '_')}_${state.desde || 'hoy'}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  return { init, destroy: () => { TablaFiltros.cerrar(); ponerPantallaCompleta(false); } };
})();

export default Informes;
