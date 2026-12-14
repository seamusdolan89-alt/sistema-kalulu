/**
 * control_stock_informe.js — Informes -> "Controles de Stock".
 *
 * Se calcula sobre las líneas APROBADAS (las que ya son historia: aprobado es final), por fecha de
 * aprobación. Valorizado al costo que tenía el producto cuando se contó; sin costo = "sin
 * valorizar", nunca $0. Solo lee: las reglas de escritura están en control_stock_motor.js.
 */
const esc = s => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const num = n => (Math.round((Number(n) || 0) * 1000) / 1000).toLocaleString('es-AR', { maximumFractionDigits: 3 });
const conSigno = n => (n > 0 ? '+' : '') + num(n);
const plata = n => window.SGA_Utils.formatCurrency(n || 0);
const fechaHora = f => f ? new Date(f).toLocaleString('es-AR', { dateStyle: 'short', timeStyle: 'short' }) : '—';

const vacio = () => ({ lineas: 0, conDif: 0, unidades: 0, neto: 0, bruto: 0 });
function sumar(acc, l) {
  acc.lineas += 1;
  if (l.delta !== 0) acc.conDif += 1;
  acc.unidades += l.delta;
  acc.neto += l.valor || 0;
  acc.bruto += Math.abs(l.valor || 0);
}

function agrupar(lineas, clave) {
  const m = new Map();
  lineas.forEach(l => {
    // Por nombre: puede haber dos registros de la misma categoría o proveedor.
    const nombre = String(l[clave] || '').trim() || '(sin asignar)';
    const k = window.SGA_Utils.sinTildes(nombre).replace(/\s+/g, ' ');
    if (!m.has(k)) m.set(k, { nombre, ...vacio() });
    sumar(m.get(k), l);
  });
  return [...m.values()].sort((a, b) => b.bruto - a.bruto || b.conDif - a.conDif);
}

/** desde/hasta en ISO UTC (hasta excluido). Sin tandaId: todas las del período. */
export function analizar({ sucursalId, desde, hasta, tandaId = '' }) {
  const db = window.SGA_DB;
  const todas = db.query(`
    SELECT i.*, p.nombre AS producto, c.nombre AS categoria, pr.razon_social AS proveedor,
           (SELECT codigo FROM codigos_barras WHERE producto_id = i.producto_id ORDER BY es_principal DESC LIMIT 1) AS codigo,
           u1.nombre AS conto, u2.nombre AS aprobo, t.fecha_inicio AS tanda_inicio
    FROM control_stock_items i
    LEFT JOIN productos p ON p.id = i.producto_id
    LEFT JOIN categorias c ON c.id = p.categoria_id
    LEFT JOIN proveedores pr ON pr.id = p.proveedor_principal_id
    LEFT JOIN usuarios u1 ON u1.id = i.usuario_id
    LEFT JOIN usuarios u2 ON u2.id = i.resuelto_por
    LEFT JOIN control_stock_tandas t ON t.id = i.tanda_id
    WHERE i.sucursal_id = ? AND i.estado = 'aprobado' AND i.fecha_resolucion >= ? AND i.fecha_resolucion < ?
    ORDER BY i.fecha_resolucion, p.nombre`, [sucursalId, desde, hasta]
  ).map(l => ({
    ...l,
    producto: l.producto || '(producto eliminado)',
    valor: l.costo_unitario == null ? null : l.delta * l.costo_unitario,
  }));

  const tandas = [...new Map(todas.map(l => [l.tanda_id, { id: l.tanda_id, inicio: l.tanda_inicio }])).values()]
    .sort((a, b) => String(b.inicio).localeCompare(String(a.inicio)));
  const lineas = tandaId ? todas.filter(l => l.tanda_id === tandaId) : todas;

  const lado = filtro => lineas.filter(filtro).reduce((a, l) => ({
    productos: a.productos + 1,
    unidades: a.unidades + Math.abs(l.delta),
    costo: a.costo + Math.abs(l.valor || 0),
    venta: a.venta + Math.abs(l.delta * (l.precio_venta || 0)),
  }), { productos: 0, unidades: 0, costo: 0, venta: 0 });
  const faltante = lado(l => l.delta < 0);
  const sobrante = lado(l => l.delta > 0);
  const conDif = faltante.productos + sobrante.productos;

  const resumen = {
    contados: lineas.length,
    sinDif: lineas.length - conDif,
    exactitud: lineas.length ? Math.round((lineas.length - conDif) * 1000 / lineas.length) / 10 : null,
    faltante, sobrante,
    unidadesAjustadas: faltante.unidades + sobrante.unidades,
    neto: sobrante.costo - faltante.costo,
    bruto: sobrante.costo + faltante.costo,
    sinCosto: lineas.filter(l => l.delta !== 0 && l.valor == null).length,
  };

  const reincidentes = db.query(`
    SELECT i.producto_id, p.nombre, COUNT(*) AS veces, SUM(i.delta) AS neto
    FROM control_stock_items i JOIN productos p ON p.id = i.producto_id
    WHERE i.sucursal_id = ? AND i.estado = 'aprobado' AND i.delta != 0 AND i.fecha_resolucion < ?
    GROUP BY i.producto_id HAVING COUNT(*) >= 2 ORDER BY veces DESC, p.nombre LIMIT 20`, [sucursalId, hasta]);

  const activos = db.query('SELECT COUNT(*) AS n FROM productos WHERE activo = 1')[0].n;
  const cubiertos = dias => db.query(`
    SELECT COUNT(DISTINCT i.producto_id) AS n FROM control_stock_items i JOIN productos p ON p.id = i.producto_id
    WHERE i.sucursal_id = ? AND i.estado = 'aprobado' AND p.activo = 1 AND i.fecha_conteo >= ?`,
    [sucursalId, new Date(Date.now() - dias * 86400000).toISOString()])[0].n;
  const cobertura = [30, 90].map(dias => {
    const n = cubiertos(dias);
    return { dias, productos: n, total: activos, pct: activos ? Math.round(n * 1000 / activos) / 10 : 0 };
  });

  const porUsuario = campo => [...lineas.reduce((m, l) =>
    m.set(l[campo] || '—', (m.get(l[campo] || '—') || 0) + 1), new Map())].map(([nombre, lineas]) => ({ nombre, lineas }));

  return {
    lineas, tandas, tandaId, resumen, reincidentes, cobertura,
    porCategoria: agrupar(lineas, 'categoria'),
    porProveedor: agrupar(lineas, 'proveedor'),
    mayores: lineas.filter(l => l.delta !== 0)
      .sort((a, b) => Math.abs(b.valor || 0) - Math.abs(a.valor || 0) || Math.abs(b.delta) - Math.abs(a.delta))
      .slice(0, 20),
    contaron: porUsuario('conto'),
    aprobaron: porUsuario('aprobo'),
  };
}

function tabla(titulo, cabeceras, filas) {
  if (!filas.length) return '';
  return `<h4>${esc(titulo)}</h4><div class="inf-table-wrap"><table class="inf-table"><thead><tr>
    ${cabeceras.map(([t, n]) => `<th${n ? ' class="num"' : ''}>${t}</th>`).join('')}</tr></thead>
    <tbody>${filas.map(f => `<tr>${f.map((v, i) => `<td${cabeceras[i][1] ? ' class="num"' : ''}>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

/** Cuerpo del informe: el mismo para la pantalla y para el PDF. */
export function cuerpoHTML(d) {
  const r = d.resumen;
  if (!r.contados) return '<div class="inf-empty">No hay conteos aprobados en el período.</div>';
  const kpi = (l, v) => `<div class="inf-kpi"><div class="inf-kpi-label">${l}</div><div class="inf-kpi-value">${v}</div></div>`;
  const grupo = (titulo, filas, nombre) => tabla(titulo,
    [[nombre], ['Contados', 1], ['Con diferencia', 1], ['Unidades (neto)', 1], ['Neto a costo', 1], ['Bruto a costo', 1]],
    filas.map(g => [esc(g.nombre), g.lineas, g.conDif, conSigno(g.unidades), plata(g.neto), plata(g.bruto)]));
  return `
    <div class="inf-kpi-row">
      ${kpi('Productos contados', r.contados)}
      ${kpi('Sin diferencia', `${r.sinDif} (${num(r.exactitud)}%)`)}
      ${kpi('Faltante a costo', plata(r.faltante.costo))}
      ${kpi('Sobrante a costo', plata(r.sobrante.costo))}
      ${kpi('Neto a costo', plata(r.neto))}
      ${kpi('Unidades ajustadas', num(r.unidadesAjustadas))}
    </div>
    ${tabla('Faltantes y sobrantes', [[''], ['Productos', 1], ['Unidades', 1], ['A costo', 1], ['A precio de venta', 1]],
      [['Faltante', r.faltante], ['Sobrante', r.sobrante]]
        .map(([n, x]) => [n, x.productos, num(x.unidades), plata(x.costo), plata(x.venta)]))}
    ${r.sinCosto ? `<p class="text-muted">${r.sinCosto} producto(s) con diferencia no tienen costo cargado: no están valorizados.</p>` : ''}
    ${grupo('Por categoría', d.porCategoria, 'Categoría')}
    ${grupo('Por proveedor', d.porProveedor, 'Proveedor')}
    ${tabla('Mayores diferencias', [['Producto'], ['Sistema', 1], ['Contado', 1], ['Diferencia', 1], ['A costo', 1], ['Contó'], ['Aprobó'], ['Aprobado']],
      d.mayores.map(l => [esc(l.producto), num(l.stock_sistema), num(l.stock_contado), conSigno(l.delta),
        l.valor == null ? 'sin costo' : plata(l.valor), esc(l.conto || '—'), esc(l.aprobo || '—'), esc(fechaHora(l.fecha_resolucion))]))}
    ${tabla('Productos que vuelven a dar diferencia (historial completo)', [['Producto'], ['Veces', 1], ['Unidades (neto)', 1]],
      d.reincidentes.map(x => [esc(x.nombre), x.veces, conSigno(x.neto)]))}
    ${tabla('Cuánto del catálogo se controló', [['Período'], ['Productos', 1], ['Del catálogo activo', 1]],
      d.cobertura.map(c => [`Últimos ${c.dias} días`, `${c.productos} de ${c.total}`, `${num(c.pct)}%`]))}
    ${tabla('Quién contó y quién aprobó', [['Persona'], ['Acción'], ['Líneas', 1]],
      [...d.contaron.map(u => [esc(u.nombre), 'Contó', u.lineas]), ...d.aprobaron.map(u => [esc(u.nombre), 'Aprobó', u.lineas])])}`;
}

/** Documento aislado para imprimir o guardar como PDF. */
export function documento(d, periodo) {
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Control de stock — ${esc(periodo)}</title><style>
    @page { size: A4; margin: 12mm; }
    body { font: 11px/1.4 Arial, sans-serif; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    h1 { font-size: 18px; margin: 0; } h4 { font-size: 13px; margin: 14px 0 4px; break-after: avoid; }
    .inf-kpi-row { display: flex; flex-wrap: wrap; gap: 8px; margin: 12px 0; }
    .inf-kpi { border: 1px solid #ccc; border-radius: 6px; padding: 6px 10px; }
    .inf-kpi-label { font-size: 10px; color: #555; } .inf-kpi-value { font-size: 15px; font-weight: 700; }
    table { width: 100%; border-collapse: collapse; } th, td { border-bottom: 1px solid #ddd; padding: 3px 5px; text-align: left; }
    th { border-bottom: 2px solid #999; } .num { text-align: right; white-space: nowrap; } tr { break-inside: avoid; }
  </style></head><body><h1>Control de stock</h1><div>${esc(periodo)}</div>${cuerpoHTML(d)}</body></html>`;
}

export function filasExcel(d) {
  return {
    headers: ['Aprobado', 'Producto', 'Código', 'Categoría', 'Proveedor', 'Stock sistema', 'Contado', 'Diferencia',
      'Costo unitario', 'Diferencia a costo', 'Contó', 'Aprobó'],
    data: d.lineas.map(l => [fechaHora(l.fecha_resolucion), l.producto, l.codigo || '', l.categoria || '', l.proveedor || '',
      l.stock_sistema, l.stock_contado, l.delta, l.costo_unitario ?? '', l.valor ?? '', l.conto || '', l.aprobo || '']),
  };
}
