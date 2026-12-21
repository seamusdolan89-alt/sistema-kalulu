/**
 * precios_referencia.js — Precios de referencia (Disco Tortuguitas y típico de zona norte) para
 * comparar en Informes → Precios y Etiquetas. Fuente principal: Precios Claros (SEPA, CC BY 4.0);
 * la web de Disco completa lo que Disco no publica ahí.
 *
 * El navegador no puede consultar Disco directo: se lo pide al programa local
 * precios_referencia/servidor.py (127.0.0.1:7789).
 *
 * Lo consultado se guarda en localStorage POR EQUIPO y NO se sincroniza: es una referencia
 * que se vuelve a pedir cuando hace falta, no un dato del negocio.
 */
const SGA_PreciosReferencia = (() => {
  'use strict';

  const URL_LOCAL = 'http://127.0.0.1:7789';
  const CLAVE = 'sga_precios_ref';
  const LOTE = 5;

  function leer() {
    try { return JSON.parse(localStorage.getItem(CLAVE)) || {}; } catch { return {}; }
  }

  /** Estado del programa local ({ sepa, fecha }), o null si no está abierto. */
  async function estado() {
    try {
      const r = await fetch(`${URL_LOCAL}/estado`);
      return r.ok ? await r.json() : null;
    } catch { return null; }
  }

  /**
   * filas: [{ id, todos_codigos: '779...;779...' }]. Guarda de a lotes, así lo ya traído
   * no se pierde si algo se corta. alAvanzar(hechos, total).
   */
  async function consultar(filas, alAvanzar) {
    for (let i = 0; i < filas.length; i += LOTE) {
      const productos = filas.slice(i, i + LOTE)
        .map(f => ({ id: f.id, codigos: String(f.todos_codigos || '').split(';').filter(Boolean) }));
      const r = await fetch(`${URL_LOCAL}/precios`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ productos }),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || `El buscador de precios respondió ${r.status}`);
      const { resultados } = await r.json();
      const guardado = leer();
      const fecha = new Date().toISOString();
      Object.entries(resultados).forEach(([id, res]) => {
        if (res.estado !== 'error') guardado[id] = { ...res, fecha };   // una falla no pisa lo anterior
        else if (res.zona) guardado[id] = { estado: 'no_encontrado', precio: null, fecha, ...guardado[id], zona: res.zona };
      });
      localStorage.setItem(CLAVE, JSON.stringify(guardado));
      alAvanzar?.(Math.min(i + LOTE, filas.length), filas.length);
    }
  }

  const ESTADOS = { ok: 'Con stock', otra_tienda: 'Con stock en otra tienda', sin_stock: 'Sin stock', no_encontrado: 'No encontrado' };

  /** % de mi precio sobre el de Disco; null si el de Disco no es confiable (sin stock) o no está. */
  function diferencia(ref, miPrecio) {
    if (!ref || !['ok', 'otra_tienda'].includes(ref.estado) || !(ref.precio > 0) || !(miPrecio > 0)) return null;
    return (miPrecio / ref.precio - 1) * 100;
  }

  /** % de mi precio sobre el típico de la zona; null si no hay dato. */
  function diferenciaZona(ref, miPrecio) {
    const precio = ref?.zona?.precio;
    return precio > 0 && miPrecio > 0 ? (miPrecio / precio - 1) * 100 : null;
  }

  return { leer, estado, consultar, diferencia, diferenciaZona, ESTADOS };
})();

export default SGA_PreciosReferencia;
