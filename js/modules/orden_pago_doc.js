/**
 * orden_pago_doc.js — "Orden de pago": el resumen de un pago a proveedor para mandárselo
 * (fecha, importe, cómo se pagó y qué comprobantes cancela).
 *
 * Los datos salen de SGA_PagosProveedores.getOrdenDePago() (no se guarda nada nuevo: es todo lo que
 * ya registra el pago). Se abre desde la confirmación del pago y desde el botón "Ver" del pago en
 * la cuenta corriente. Se imprime o se guarda como PDF con el motor de impresión de siempre.
 *
 * Expone window.SGA_OrdenPago. No es un documento fiscal: no lleva numeración propia (dos
 * computadoras cargan pagos sin coordinarse, un correlativo saldría repetido); se identifica con
 * un código corto sacado del id del pago.
 */
import Impresion from './impresion.js';

const SGA_OrdenPago = (() => {
  'use strict';

  const ge = id => document.getElementById(id);
  const esc = s => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const plata = n => window.SGA_Utils.formatCurrency(n || 0);
  const fecha = f => {
    const [y, m, d] = String(f || '').slice(0, 10).split('-');
    return d && m && y ? `${d}/${m}/${y}` : '—';
  };
  const METODOS = {
    efectivo: 'Efectivo', transferencia: 'Transferencia', caja_seamus: 'Caja Seamus',
    mercadopago: 'MercadoPago', nota_credito: 'Nota de crédito',
  };
  const codigo = d => String(d.pago.id).slice(0, 8).toUpperCase();

  function documentoHTML(d) {
    const filas = d.comprobantes.map(c => `<tr>
        <td>${fecha(c.fecha)}</td><td>${esc(c.tipo)}</td><td>${esc(c.referencia)}</td>
        <td class="n">${plata(c.total)}</td><td class="n"><b>${plata(c.aplicado)}</b></td>
        <td class="n">${c.saldoDespues > 0.01 ? plata(c.saldoDespues) : 'Cancelado'}</td></tr>`).join('');
    const medios = d.metodos.map(m => `<tr>
        <td>${esc(METODOS[m.metodo] || m.metodo)}</td><td>${esc(m.referencia || '')}</td>
        <td class="n">${plata(m.monto)}</td></tr>`).join('');
    return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Orden de pago ${esc(codigo(d))}</title><style>
      @page { size: A4; margin: 14mm; }
      body { font: 12px/1.45 Arial, sans-serif; color: #111; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .cab { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid #1e3a5f; padding-bottom: 10px; }
      h1 { margin: 0; font-size: 22px; letter-spacing: .04em; color: #1e3a5f; }
      .der { text-align: right; } .gris { color: #555; }
      .partes { display: flex; gap: 14px; margin: 14px 0; }
      .caja { flex: 1; border: 1px solid #ccc; border-radius: 6px; padding: 8px 12px; }
      .caja small { display: block; text-transform: uppercase; letter-spacing: .05em; font-size: 10px; color: #666; }
      .caja b { font-size: 14px; }
      h3 { margin: 18px 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: #1e3a5f; }
      table { width: 100%; border-collapse: collapse; }
      th { background: #f1f4f8; text-align: left; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; color: #455; }
      th, td { padding: 6px 8px; border-bottom: 1px solid #ddd; } tr { break-inside: avoid; }
      .n { text-align: right; white-space: nowrap; }
      .totales { margin: 14px 0 0 auto; width: 320px; }
      .totales div { display: flex; justify-content: space-between; padding: 4px 0; }
      .totales .gran { border-top: 2px solid #1e3a5f; margin-top: 4px; padding-top: 8px; font-size: 16px; font-weight: 700; }
      .obs { margin-top: 14px; padding: 8px 12px; background: #f8f9fb; border-left: 4px solid #1e3a5f; }
      .pie { margin-top: 26px; font-size: 10px; color: #777; border-top: 1px solid #ddd; padding-top: 6px; }
    </style></head><body>
      <div class="cab">
        <div><h1>ORDEN DE PAGO</h1><div class="gris">Ref. ${esc(codigo(d))}</div></div>
        <div class="der"><b>Fecha de pago:</b> ${fecha(d.pago.fecha)}</div>
      </div>
      <div class="partes">
        <div class="caja"><small>Pagado por</small><b>${esc(d.emisor.nombre)}</b>${d.emisor.direccion ? `<div class="gris">${esc(d.emisor.direccion)}</div>` : ''}</div>
        <div class="caja"><small>Pagado a</small><b>${esc(d.proveedor.razon_social)}</b>${d.proveedor.cuit ? `<div class="gris">CUIT ${esc(d.proveedor.cuit)}</div>` : ''}</div>
      </div>
      <h3>Comprobantes que cancela</h3>
      ${d.comprobantes.length ? `<table><thead><tr><th>Fecha</th><th>Tipo</th><th>Comprobante</th>
        <th class="n">Importe</th><th class="n">Abonado ahora</th><th class="n">Saldo restante</th></tr></thead><tbody>${filas}</tbody></table>`
        : '<div class="gris">Este pago no se aplicó a ningún comprobante todavía (queda como anticipo).</div>'}
      <h3>Forma de pago</h3>
      <table><thead><tr><th>Medio</th><th>Referencia / N° de operación</th><th class="n">Importe</th></tr></thead><tbody>${medios}</tbody></table>
      <div class="totales">
        <div><span>Aplicado a comprobantes</span><span>${plata(d.aplicado)}</span></div>
        ${d.sobrante > 0.01 ? `<div><span>Sin aplicar (anticipo)</span><span>${plata(d.sobrante)}</span></div>` : ''}
        <div class="gran"><span>TOTAL PAGADO</span><span>${plata(d.total)}</span></div>
      </div>
      ${d.pago.observaciones ? `<div class="obs"><b>Detalle:</b> ${esc(d.pago.observaciones)}</div>` : ''}
      <div class="pie">Documento informativo del pago realizado. No es una factura ni reemplaza el recibo del proveedor.</div>
    </body></html>`;
  }

  /** Vista previa en una ventana propia, con Imprimir / guardar PDF. */
  function abrir(pagoId) {
    const d = window.SGA_PagosProveedores.getOrdenDePago(pagoId);
    if (!d.success) { window.SGA_Utils.showNotification(d.error || 'No se pudo armar la orden de pago', 'error'); return; }
    const html = documentoHTML(d);

    ge('sga-ordenpago-overlay')?.remove();
    const ov = document.createElement('div');
    ov.id = 'sga-ordenpago-overlay';
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:3000;display:flex;align-items:center;justify-content:center;padding:16px';
    ov.innerHTML = `<div role="dialog" aria-modal="true" aria-label="Orden de pago"
        style="background:#fff;border-radius:10px;width:min(900px,100%);max-height:100%;display:flex;flex-direction:column;overflow:hidden">
      <div style="display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid #e0e6ee">
        <b style="color:#1a2e4a;font-size:15px;margin-right:auto">Orden de pago — ${esc(d.proveedor.razon_social)}</b>
        <button class="ccprov-btn-primary" id="sga-op-imprimir">Imprimir / guardar PDF</button>
        <button class="ccprov-btn-secondary" id="sga-op-cerrar">Cerrar</button>
      </div>
      <iframe id="sga-op-vista" title="Vista previa de la orden de pago" style="border:0;width:100%;height:72vh;background:#fff"></iframe>
    </div>`;
    document.body.appendChild(ov);
    ge('sga-op-vista').srcdoc = html;

    // El diálogo se queda con el teclado: Escape no tiene que cerrar también lo que está detrás.
    const cerrar = () => { window.removeEventListener('keydown', tecla, true); ov.remove(); };
    const tecla = e => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      e.preventDefault();
      cerrar();
    };
    window.addEventListener('keydown', tecla, true);
    ge('sga-op-cerrar').addEventListener('click', cerrar);
    ge('sga-op-imprimir').addEventListener('click', () => (window.SGA_Impresion || Impresion).imprimirHTML(html));
    ge('sga-op-imprimir').focus();
  }

  return { abrir, documentoHTML };
})();

window.SGA_OrdenPago = SGA_OrdenPago;
export default SGA_OrdenPago;
