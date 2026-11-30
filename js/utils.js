/**
 * utils.js — General Utilities and Helpers
 * 
 * Provides:
 * - UUID generation
 * - Date/Time formatting
 * - Currency formatting
 * - Validation helpers
 * - Common DOM utilities
 */

(function() {
  'use strict';

  /**
   * Generate UUID v4
   * 
   * @returns {string}
   */
  function generateUUID() {
    return crypto.randomUUID();
  }

  /**
   * Format date to ISO 8601 string
   * 
   * @param {Date|string} date
   * @returns {string}
   */
  function formatISODate(date) {
    if (typeof date === 'string') {
      date = new Date(date);
    }
    return date.toISOString();
  }

  /**
   * Format date for display (local)
   * 
   * @param {Date|string} date
   * @param {string} locale
   * @returns {string}
   */
  function formatDisplayDate(date, locale = 'es-AR') {
    if (typeof date === 'string') {
      date = new Date(date);
    }
    return date.toLocaleDateString(locale);
  }

  /**
   * Format currency value
   * 
   * @param {number} value
   * @param {string} currency
   * @param {string} locale
   * @returns {string}
   */
  /**
   * Texto para comparar en un buscador: minusculas y sin tildes ni dieresis, para
   * que "vivere" encuentre "Vívere" y al reves. La ñ se respeta (es otra letra).
   * En SQL es la funcion sin_tildes(columna), registrada en db.js.
   */
  function sinTildes(texto) {
    return String(texto ?? '')
      .normalize('NFD')
      .replace(/(?<![nN])\u0303|[\u0300-\u0302\u0304-\u036f]/g, '')
      .normalize('NFC')
      .toLowerCase();
  }

  function formatCurrency(value, currency = 'ARS', locale = 'es-AR') {
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency: currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value);
  }

  /**
   * Format number with decimals
   * 
   * @param {number} value
   * @param {number} decimals
   * @returns {string}
   */
  function formatNumber(value, decimals = 2) {
    return parseFloat(value).toFixed(decimals);
  }

  /**
   * Parse currency string to number
   *
   * @param {string} str
   * @returns {number}
   */
  function parseCurrency(str) {
    return parseFloat(str.replace(/[^\d.-]/g, ''));
  }

  /**
   * Redondea un precio al múltiplo de 10 más cercano -- el dueño nunca carga
   * precios de venta que no sean múltiplos de 10 (pedido explícito, 2/10/2026),
   * así que cualquier precio CALCULADO (markup fijo, sugerencia post-compra,
   * etc.) tiene que respetar la misma regla antes de mostrarse/guardarse.
   *
   * @param {number} value
   * @returns {number}
   */
  function roundTo10(value) {
    return Math.round((parseFloat(value) || 0) / 10) * 10;
  }

  /**
   * Redondea un monto (costo o precio) a 2 decimales -- toda división o
   * multiplicación que produzca un costo/precio tiene que pasar por acá antes
   * de guardarse (pedido explícito del dueño, 4/10/2026, tras encontrar
   * costos como $663,629 o $2954,7769999999996 en producción: ruido de punto
   * flotante de divisiones como costoPorBulto/unidadesPorPaquete sin redondear,
   * que después ensucia cualquier exportación/auditoría en CSV).
   *
   * @param {number} value
   * @returns {number}
   */
  function roundMoney(value) {
    return Math.round((parseFloat(value) || 0) * 100) / 100;
  }

  /**
   * Sugerencias de "vuelto redondo" para no depender de billetes chicos
   * (pedido del dueño, 2/11/2026 — falta de billetes de baja denominación +
   * el cliente casi nunca los quiere igual).
   *
   * Busca, combinando hasta `maxBilletes` billetes de las denominaciones
   * dadas (repetidos permitido), el monto MÁS BARATO por encima del vuelto
   * exacto — nunca por debajo, el redondeo es siempre a favor del cliente.
   * Para cada monto alcanzable, guarda la PRIMERA combinación que lo logra
   * (la búsqueda es por niveles, de 1 billete hacia arriba, así que esa
   * primera combinación es siempre la de menos billetes posible).
   *
   * El vuelto exacto en sí NUNCA es una sugerencia: si fuera alcanzable con
   * las denominaciones de la lista, sería gratis (0% de descuento) y
   * ganaría siempre la búsqueda — pero esa lista son las denominaciones que
   * EXISTEN, no las que la cajera tiene a mano ahora mismo (que es
   * justamente el problema que esto resuelve). El vuelto exacto se sigue
   * pudiendo entregar igual que siempre, por fuera de esta función.
   *
   * @param {Object} o
   * @param {number} o.vueltoExacto
   * @param {number} o.totalVenta       el % de descuento se calcula sobre esto
   * @param {number[]} o.denominaciones
   * @param {number} [o.topeNormalPct=5]
   * @param {number} [o.topeMaximoPct=10]
   * @param {number} [o.maxBilletes=10] cota de la búsqueda, no una restricción real de uso
   * @returns {{ normales: Array, extendidas: Array }} cada candidato:
   *   { monto, descuento, pct, billetes: number[] }, ordenados de más barato a más caro
   */
  function sugerirRedondeoVuelto({
    vueltoExacto, totalVenta, denominaciones,
    topeNormalPct = 5, topeMaximoPct = 10, maxBilletes = 10, maxRepPorDenominacion = 2,
  } = {}) {
    const exacto = roundMoney(vueltoExacto);
    const venta  = parseFloat(totalVenta) || 0;
    if (exacto <= 0 || venta <= 0) return { normales: [], extendidas: [] };

    const denoms = [...new Set((denominaciones || []).map(d => parseFloat(d)).filter(d => d > 0))]
      .sort((a, b) => a - b);
    if (!denoms.length) return { normales: [], extendidas: [] };

    const limite = exacto + venta * (topeMaximoPct / 100);
    const combos = new Map([[0, []]]); // suma -> billetes que la componen (la combinación con menos billetes)
    let frontera = [0];
    for (let i = 0; i < maxBilletes && frontera.length; i++) {
      const siguiente = [];
      for (const base of frontera) {
        const billetesBase = combos.get(base);
        for (const d of denoms) {
          // Repetir el MISMO billete muchas veces es justo lo que esto tiene
          // que evitar (si falta un billete, probablemente falten varios) —
          // maxBilletes solo acota la búsqueda, esto es la restricción real.
          const usados = billetesBase.reduce((n, x) => n + (x === d ? 1 : 0), 0);
          if (usados >= maxRepPorDenominacion) continue;
          const suma = roundMoney(base + d);
          if (suma > limite || combos.has(suma)) continue;
          combos.set(suma, [...billetesBase, d]);
          siguiente.push(suma);
        }
      }
      frontera = siguiente;
    }

    // El tope por denominación repetida (arriba) evita apilar el MISMO billete,
    // pero no alcanza sola: con denominaciones chicas disponibles (ej. $20,
    // $200) la combinación matemáticamente más barata puede igual terminar
    // siendo 4-5 billetes distintos para ahorrar centavos — menos práctica de
    // contar que una de 2 billetes un poco más cara. Se descartan del todo las
    // combinaciones de más de 3 billetes: a esa escala de descuento (siempre
    // chico, acotado por el tope %) no vale la pena la complejidad extra.
    const candidatos = [...combos.entries()]
      .filter(([monto, billetes]) => monto > exacto + 0.009 && billetes.length <= 3)
      .sort((a, b) => a[0] - b[0])
      .map(([monto, billetes]) => {
        const descuento = roundMoney(monto - exacto);
        const pct = Math.round((descuento / venta) * 10000) / 100;
        return { monto, descuento, pct, billetes };
      })
      .filter(c => c.pct <= topeMaximoPct + 0.001);

    return {
      normales:   candidatos.filter(c => c.pct <= topeNormalPct + 0.001).slice(0, 3),
      extendidas: candidatos.filter(c => c.pct > topeNormalPct + 0.001).slice(0, 2),
    };
  }

  /**
   * Validate email
   * 
   * @param {string} email
   * @returns {boolean}
   */
  function isValidEmail(email) {
    const regex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return regex.test(email);
  }

  /**
   * Validate CUIT (Argentine tax ID)
   * 
   * @param {string} cuit
   * @returns {boolean}
   */
  function isValidCUIT(cuit) {
    // Remove non-digits
    const cleaned = cuit.replace(/\D/g, '');
    
    // CUIT must be 11 digits
    if (cleaned.length !== 11) return false;
    
    // Validate with check digit (last digit)
    const sequence = '5432765432';
    let sum = 0;
    
    for (let i = 0; i < 10; i++) {
      sum += parseInt(cleaned[i]) * parseInt(sequence[i]);
    }
    
    let checkDigit = 11 - (sum % 11);
    if (checkDigit === 11) checkDigit = 0;
    if (checkDigit === 10) checkDigit = 9;
    
    return checkDigit === parseInt(cleaned[10]);
  }

  /**
   * Debounce function calls
   * 
   * @param {Function} func
   * @param {number} ms
   * @returns {Function}
   */
  function debounce(func, ms = 300) {
    let timeout;
    return function (...args) {
      clearTimeout(timeout);
      timeout = setTimeout(() => func.apply(this, args), ms);
    };
  }

  /**
   * Throttle function calls
   * 
   * @param {Function} func
   * @param {number} ms
   * @returns {Function}
   */
  function throttle(func, ms = 300) {
    let lastCall = 0;
    return function (...args) {
      const now = Date.now();
      if (now - lastCall >= ms) {
        lastCall = now;
        func.apply(this, args);
      }
    };
  }

  /**
   * Deep clone object
   * 
   * @param {Object} obj
   * @returns {Object}
   */
  function deepClone(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  /**
   * Group array by key
   * 
   * @param {Array} arr
   * @param {Function|string} key
   * @returns {Object}
   */
  function groupBy(arr, key) {
    return arr.reduce((acc, item) => {
      const groupKey = typeof key === 'function' ? key(item) : item[key];
      if (!acc[groupKey]) acc[groupKey] = [];
      acc[groupKey].push(item);
      return acc;
    }, {});
  }

  /**
   * Show notification (toast)
   * 
   * @param {string} message
   * @param {string} type - 'success', 'error', 'warning', 'info'
   * @param {number} duration - milliseconds
   */
  function showNotification(message, type = 'info', duration = 3000) {
    const notification = document.createElement('div');
    notification.className = `alert alert-${type}`;
    notification.textContent = message;
    notification.style.position = 'fixed';
    notification.style.bottom = '20px';
    notification.style.right = '20px';
    notification.style.zIndex = 10000;
    
    document.body.appendChild(notification);
    
    setTimeout(() => {
      notification.remove();
    }, duration);
  }

  /**
   * Create element with attributes
   * 
   * @param {string} tag
   * @param {Object} attrs
   * @param {Array} children
   * @returns {HTMLElement}
   */
  function createElement(tag, attrs = {}, children = []) {
    const el = document.createElement(tag);
    
    Object.entries(attrs).forEach(([key, value]) => {
      if (key === 'class') {
        el.className = value;
      } else if (key === 'data') {
        Object.entries(value).forEach(([dataKey, dataValue]) => {
          el.dataset[dataKey] = dataValue;
        });
      } else {
        el.setAttribute(key, value);
      }
    });
    
    children.forEach(child => {
      if (typeof child === 'string') {
        el.textContent += child;
      } else {
        el.appendChild(child);
      }
    });
    
    return el;
  }

  /**
   * Query selector (shorthand)
   * 
   * @param {string} selector
   * @param {Document} context
   * @returns {HTMLElement|null}
   */
  function $(selector, context = document) {
    return context.querySelector(selector);
  }

  /**
   * Query selector all (shorthand)
   * 
   * @param {string} selector
   * @param {Document} context
   * @returns {NodeList}
   */
  function $$(selector, context = document) {
    return context.querySelectorAll(selector);
  }

  // Argentine bill/coin denominations (shared by POS and Caja modules)
  const DENOMINACIONES = [20000, 10000, 2000, 1000, 500, 200, 100, 50, 20, 10];

  /**
   * Format date+time for display — DD/MM/YYYY HH:MM
   * @param {string} isoString
   * @returns {string}
   */
  function formatFecha(isoString) {
    if (!isoString) return '—';
    const d = new Date(isoString);
    return d.toLocaleDateString('es-AR') + ' ' + d.toTimeString().slice(0, 5);
  }

  /**
   * Attach an event listener to a DOM element by ID, logging a warning if the element is missing.
   * Replaces the ge('id')?.addEventListener(...) pattern.
   * @param {string} id
   * @param {string} event
   * @param {Function} handler
   */
  function safeOn(id, event, handler) {
    const el = document.getElementById(id);
    if (!el) { console.warn('safeOn: missing element #' + id); return; }
    el.addEventListener(event, handler);
  }

  // Export functions
  window.SGA_Utils = {
    DENOMINACIONES,
    formatFecha,
    safeOn,
    generateUUID,
    formatISODate,
    formatDisplayDate,
    sinTildes,
    formatCurrency,
    formatNumber,
    parseCurrency,
    roundTo10,
    roundMoney,
    sugerirRedondeoVuelto,
    isValidEmail,
    isValidCUIT,
    debounce,
    throttle,
    deepClone,
    groupBy,
    showNotification,
    createElement,
    $,
    $$,
  };

  // ── Punto decimal del teclado numérico ──────────────────────────────────
  // La tecla física del numpad (debajo del 3, code "NumpadDecimal") a veces
  // el sistema operativo la manda como "," según la configuración regional
  // de Windows — pero <input type="number"> solo acepta "." como separador
  // decimal, así que ese "," queda descartado y el número nunca entra con
  // decimales. Se intercepta por el código físico de la tecla (no por el
  // carácter que mande el layout del teclado) para que siempre entre como
  // punto, sin depender de la configuración regional de cada compu. Corre
  // en fase de captura para adelantarse a cualquier keydown propio de cada
  // módulo (ej. compras_v2 filtra teclas no numéricas).
  //
  // También cubre los campos de texto tipo "importe" (inputmode="decimal",
  // ej. subtotal/IVA/IIBB de la cabecera de compras_v2) — no son
  // <input type="number"> pero igual esperan que el punto separe decimales.
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'NumpadDecimal') return;
    const el = e.target;
    if (!(el instanceof HTMLInputElement)) return;
    const isNumberInput = el.type === 'number';
    const isDecimalText = el.type === 'text' && el.inputMode === 'decimal';
    if (!isNumberInput && !isDecimalText) return;

    e.preventDefault();

    if (isNumberInput) {
      // OJO: en <input type="number"> no se puede insertar el punto
      // asignando el.value directamente (como sí funciona en los campos de
      // texto de abajo). El navegador sanea ese IDL property en cada
      // asignación por JS, y mientras el usuario está a mitad de tipear
      // (ej. "45." sin dígitos después todavía) ese string no es un número
      // válido — lo vacía a "" y se pierde todo lo tipeado. execCommand
      // simula una tecla real, que sí tolera ese estado intermedio (igual
      // que si el navegador hubiera dejado pasar un "." tipeado a mano).
      if (el.value.includes('.')) return; // ya tiene punto decimal
      document.execCommand('insertText', false, '.');
      return;
    }

    const start = el.selectionStart ?? el.value.length;
    const end   = el.selectionEnd   ?? el.value.length;
    const rest = el.value.slice(0, start) + el.value.slice(end);
    // No insertar un segundo separador decimal si ya hay uno fuera de lo
    // seleccionado (en los campos de texto también cuenta la "," como
    // separador ya puesto, para no terminar con "1234,56.78").
    if (/[.,]/.test(rest)) return;

    el.value = el.value.slice(0, start) + '.' + el.value.slice(end);
    el.setSelectionRange(start + 1, start + 1);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, true);
})();
