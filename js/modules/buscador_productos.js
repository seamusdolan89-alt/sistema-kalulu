'use strict';

/**
 * buscador_productos.js — Motor unico de busqueda de productos.
 *
 * Antes cada pantalla tenia su propia copia de "buscar producto por codigo de
 * barras": POS, Roturas, Vencimientos, Consumo Interno, Compras y Ordenes. Las
 * de Roturas, Vencimientos y Consumo Interno eran identicas byte a byte. El
 * problema de eso no es la repeticion en si, sino que un arreglo hay que
 * acordarse de aplicarlo en seis lugares — y el de los ceros a la izquierda
 * quedo, durante un tiempo, solo en el POS.
 *
 * Expone window.SGA_Buscador. Importar de forma estatica desde el modulo que lo
 * use (no depender del preload de app.js).
 */

const SGA_Buscador = (() => {

  const db = () => window.SGA_DB;

  /**
   * Variantes razonables de un codigo escaneado.
   *
   * El mismo producto puede estar guardado con una cantidad distinta de ceros
   * a la izquierda de la que manda el lector:
   *
   *  - Un EAN-8 (envases chicos, tipo un rollo de Mentos) guardado como
   *    "78916418", pero muchos lectores lo expanden a EAN-13 y mandan
   *    "0000078916418".
   *  - Un UPC-A de 12 digitos que empieza con 0 (por ejemplo Skittles,
   *    "022000018465") importado desde un Excel con la columna en formato
   *    numerico: la conversion pierde el cero y queda "22000018465".
   *  - El mismo UPC-A escaneado como EAN-13, con un cero mas adelante.
   *
   * Solo se generan variantes para codigos puramente numericos: un codigo
   * interno con letras se busca tal cual.
   */
  function variantesCodigo(codigo) {
    const raw = String(codigo ?? '').trim();
    if (!raw) return [];

    const out = [raw];
    if (/^[0-9]+$/.test(raw)) {
      const sinCeros = raw.replace(/^0+/, '');
      if (sinCeros && sinCeros !== raw) out.push(sinCeros);
      out.push('0' + raw);
      if (raw.length === 12) out.push('00' + raw);
    }
    return [...new Set(out)];
  }

  /**
   * Producto por codigo de barras, tolerante a los ceros a la izquierda.
   *
   * Devuelve la fila completa de productos mas `codigo` (el que matcheo) y
   * `stock` de la sucursal indicada, o null. Se devuelve p.* para que cada
   * pantalla use las columnas que necesita sin tener que tocar esta consulta.
   */
  function porCodigo(codigo, { sucursalId = null } = {}) {
    const variantes = variantesCodigo(codigo);
    if (!variantes.length) return null;

    const ph = variantes.map(() => '?').join(',');
    const rows = db().query(`
      SELECT p.*, cb.codigo AS codigo, COALESCE(s.cantidad, 0) AS stock
      FROM productos p
      JOIN codigos_barras cb ON cb.producto_id = p.id
      LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?
      WHERE p.activo = 1 AND cb.codigo IN (${ph})
      LIMIT 1
    `, [sucursalId, ...variantes]) || [];

    return rows[0] || null;
  }

  // ── Busqueda por texto: palabras en cualquier orden, sin tildes ─────────────

  /** Lo tipeado, normalizado: "  Suavizante   VÍVERE " -> 'suavizante vivere' */
  function frase(q) {
    return window.SGA_Utils.sinTildes(q).split(/\s+/).filter(Boolean).join(' ');
  }

  /**
   * Palabras que tiene que tener el nombre. Un numero pegado a su unidad se separa
   * ("500ml" -> '500', 'ml') para encontrar tambien "500 ml".
   */
  function palabras(q) {
    return frase(q).replace(/([0-9])(?=[a-zñ])/g, '$1 ').split(' ').filter(Boolean);
  }

  // Para que un "%" o "_" tipeado se busque como tal (ej. "leche 0%")
  const escLike = s => s.replace(/[!%_]/g, '!$&');
  const LIKE = "LIKE ? ESCAPE '!'";

  // Condicion "estan todas las palabras" sobre una expresion SQL ya normalizada
  function todas(expr, lista) {
    return {
      sql: '(' + (lista.map(() => `${expr} ${LIKE}`).join(' AND ') || '0') + ')',
      params: lista.map(w => `%${escLike(w)}%`),
    };
  }

  /**
   * Fragmento SQL para las pantallas con consulta propia (filtros especiales):
   * todas las palabras de `q` presentes en `columna`, en cualquier orden.
   * Devuelve { sql, params }.
   */
  function condicionNombre(columna, q) {
    return todas(`sin_tildes(${columna})`, palabras(q));
  }

  /** Lo mismo para filtros en memoria. Una busqueda vacia coincide con todo. */
  function coincide(texto, q) {
    const llano = window.SGA_Utils.sinTildes(texto);
    return palabras(q).every(w => llano.includes(w));
  }

  /**
   * Ordena una lista ya filtrada: nombre igual a lo tipeado, que empieza asi,
   * que tiene la frase al comienzo de una palabra, que la contiene, y el resto.
   * Dentro de cada grupo se respeta el orden que traia.
   */
  function ordenar(lista, q, nombreDe = x => x.nombre) {
    const buscada = frase(q);
    const rango = x => {
      const n = window.SGA_Utils.sinTildes(nombreDe(x));
      if (n === buscada) return 0;
      if (n.startsWith(buscada)) return 1;
      if ((' ' + n).includes(' ' + buscada)) return 2;
      return n.includes(buscada) ? 3 : 4;
    };
    return lista.map(x => [rango(x), x]).sort((a, b) => a[0] - b[0]).map(p => p[1]);
  }

  /**
   * Busqueda por nombre o por codigo, para los dropdowns con autocompletado.
   * La usan todas las pantallas que buscan productos.
   *
   * - Nombre: todas las palabras, en cualquier orden y sin distinguir tildes.
   * - Codigo (si se tipeo una sola "palabra"): completo, con las variantes de
   *   ceros; o una parte (3 caracteres o mas) mientras no sea un codigo entero:
   *   un codigo de 12+ digitos desconocido no tiene que traer otro producto.
   *
   * Devuelve la fila de productos mas `codigo` (principal), `stock` y
   * `categoria_nombre`.
   *
   * @param {{sucursalId?, limite?: number, minimo?: number, excluir?: Array}} opciones
   *        minimo = caracteres a partir de los cuales busca; excluir = ids que no van.
   */
  function porTexto(q, { sucursalId = null, limite = 20, minimo = 2, excluir = [] } = {}) {
    const texto = String(q ?? '').trim();
    if (!texto || texto.length < minimo) return [];

    const lista = palabras(texto);
    const buscada = frase(texto);
    const nombre = todas('n.llano', lista);
    const alComienzo = todas("' ' || n.llano", lista.map(w => ' ' + w));

    const unaPalabra = !/\s/.test(texto);
    const variantes = unaPalabra ? variantesCodigo(texto) : [];
    const exacto = variantes.length
      ? `EXISTS (SELECT 1 FROM codigos_barras WHERE producto_id = p.id
                   AND codigo IN (${variantes.map(() => '?').join(',')}))`
      : '0';
    const conParcial = unaPalabra && texto.length >= 3 && !/^[0-9]{12,}$/.test(texto);
    const parcial = conParcial
      ? `EXISTS (SELECT 1 FROM codigos_barras WHERE producto_id = p.id AND codigo ${LIKE})`
      : '0';
    const pParcial = conParcial ? [`%${escLike(texto)}%`] : [];
    const fuera = excluir.length ? `AND p.id NOT IN (${excluir.map(() => '?').join(',')})` : '';

    // MATERIALIZED: el nombre se normaliza una sola vez por producto.
    return db().query(`
      WITH n AS MATERIALIZED (
        SELECT id, sin_tildes(nombre) AS llano FROM productos WHERE activo = 1
      )
      SELECT p.*,
             (SELECT codigo FROM codigos_barras
               WHERE producto_id = p.id AND es_principal = 1 LIMIT 1) AS codigo,
             (SELECT nombre FROM categorias WHERE id = p.categoria_id) AS categoria_nombre,
             COALESCE(s.cantidad, 0) AS stock
      FROM n
      JOIN productos p ON p.id = n.id
      LEFT JOIN stock s ON s.producto_id = p.id AND s.sucursal_id = ?
      WHERE (${nombre.sql} OR ${exacto} OR ${parcial}) ${fuera}
      ORDER BY CASE WHEN ${exacto} OR n.llano = ? THEN 0
                    WHEN n.llano ${LIKE} THEN 1
                    WHEN ' ' || n.llano ${LIKE} THEN 2
                    WHEN n.llano ${LIKE} THEN 3
                    WHEN ${alComienzo.sql} THEN 4
                    WHEN ${nombre.sql} THEN 5
                    ELSE 6 END,
               n.llano
      LIMIT ${Number(limite) || 20}
    `, [
      sucursalId,
      ...nombre.params, ...variantes, ...pParcial, ...excluir,
      ...variantes, buscada,
      `${escLike(buscada)}%`, `% ${escLike(buscada)}%`, `%${escLike(buscada)}%`,
      ...alComienzo.params, ...nombre.params,
    ]) || [];
  }

  /**
   * Dibuja los resultados en el dropdown de un carrito.
   *
   * Estaba duplicada byte a byte en los cinco modulos de carrito, con el mismo
   * bug en las cinco copias: mostraban productos.unidad_venta al lado del
   * stock. Esa columna es texto libre y en los datos reales trae cualquier
   * cosa —hay productos con "3550" cargado ahi—, asi que se leia
   * "Stock: 1 3550". El numero solo alcanza; es la misma correccion que el POS
   * ya habia hecho por su lado.
   *
   * @param {HTMLElement} dd        contenedor del dropdown
   * @param {Array}       resultados
   * @param {Function}    alElegir  que hacer con el producto elegido
   * @param {{importe?: Function}} opciones  importe a mostrar a la derecha;
   *        por defecto el costo (compras muestra el precio de venta).
   */
  function pintarDropdown(dd, resultados, alElegir, { importe } = {}) {
    if (!dd) return;
    if (!resultados || !resultados.length) { dd.style.display = 'none'; return; }

    const esc = (s) => String(s ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const plata = (n) => window.SGA_Utils.formatCurrency(n || 0);

    dd.innerHTML = resultados.map(p => {
      const qty = parseFloat(p.stock) || 0;
      const stock = qty <= 0
        ? '<div class="sri-stock-warn">Sin stock</div>'
        : `<div class="sri-codigo">Stock: ${qty.toLocaleString('es-AR', { maximumFractionDigits: 2 })}</div>`;
      return `
        <div class="sri" data-id="${esc(p.id)}">
          <div class="sri-left">
            <div class="sri-nombre">${esc(p.nombre)}</div>
            ${p.codigo ? `<div class="sri-codigo">${esc(p.codigo)}</div>` : ''}
            ${stock}
          </div>
          <div class="sri-costo">${importe ? importe(p) : plata(p.costo)}</div>
        </div>`;
    }).join('');

    dd.style.display = 'block';

    dd.querySelectorAll('.sri').forEach(el => {
      el.addEventListener('click', () => {
        const p = resultados.find(x => String(x.id) === el.dataset.id);
        if (p) alElegir(p);
      });
    });
  }

  /**
   * Navegación con flechas/Enter/Escape sobre un dropdown de resultados.
   *
   * Antes cada pantalla con buscador (Ajuste de stock, Agregar producto de
   * Órdenes, el sustituto de Órdenes, el carrito de Compras...) reimplementaba
   * esto a mano, cada una con su propio índice de resaltado — mismo código,
   * copiado. Se engancha una sola vez sobre el <input> de búsqueda; qué
   * elementos son "navegables" se relee en cada tecla con `getItems()` (el
   * dropdown se vuelve a pintar en cada búsqueda, así que no sirve guardar
   * una lista fija).
   *
   * El propio elemento resaltado es el que recibe el click al confirmar con
   * Enter — no hace falta un callback de selección aparte, alcanza con que
   * cada item ya tenga su propio listener de click (como ya es el caso en
   * todos los dropdowns existentes).
   *
   * @param {HTMLInputElement} input
   * @param {Object}   opts
   * @param {() => (HTMLElement[]|NodeList)} opts.getItems  items navegables, en el orden en que se muestran
   * @param {string}   [opts.highlightClass='cv2-dd-item-hl']  clase para marcar el resaltado
   * @param {Function} [opts.onEscape]              al apretar Escape
   * @param {Function} [opts.onEnterSinResaltado]    Enter sin nada resaltado todavía
   * @param {Function} [opts.onSpace]                barra espaciadora sobre el item resaltado -- (el, idx) =>
   *   void. Opt-in: sin este callback, espacio no hace nada especial (se sigue tipeando
   *   en el input como siempre). Usado para selección múltiple (ej. marcar varios
   *   candidatos antes de aplicar un cambio en lote) -- no cierra ni resetea el dropdown,
   *   así las flechas siguen funcionando después de marcar.
   * @returns {{ reset: () => void }} `reset()` hay que llamarlo cada vez que se repinta la lista (nueva búsqueda)
   */
  function attachDropdownKeyboard(input, opts = {}) {
    const {
      getItems,
      highlightClass = 'cv2-dd-item-hl',
      onEscape,
      onEnterSinResaltado,
      onSpace,
    } = opts;
    let idx = -1;

    const items = () => Array.from(getItems ? (getItems() || []) : []);

    const pintar = (els) => {
      els.forEach((el, i) => el.classList.toggle(highlightClass, i === idx));
      if (idx >= 0 && els[idx]) els[idx].scrollIntoView({ block: 'nearest' });
    };

    const reset = () => { idx = -1; };

    input.addEventListener('keydown', e => {
      const els = items();

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!els.length) return;
        idx = Math.min(idx + 1, els.length - 1);
        pintar(els);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        idx = Math.max(idx - 1, -1);
        pintar(els);
        return;
      }
      if (e.key === 'Enter') {
        if (idx >= 0 && els[idx]) {
          e.preventDefault();
          els[idx].click();
          idx = -1;
          return;
        }
        if (onEnterSinResaltado) onEnterSinResaltado();
        return;
      }
      if (e.key === 'Escape') {
        idx = -1;
        if (onEscape) onEscape();
        return;
      }
      if (e.key === ' ' && onSpace) {
        if (idx < 0 || !els[idx]) return; // sin nada resaltado, espacio es texto normal
        e.preventDefault();
        onSpace(els[idx], idx);
      }
    });

    return { reset };
  }

  return {
    variantesCodigo, porCodigo, porTexto, condicionNombre, coincide, ordenar,
    pintarDropdown, attachDropdownKeyboard,
  };
})();

window.SGA_Buscador = SGA_Buscador;

export default SGA_Buscador;
