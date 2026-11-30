"""
tests/e2e/test_buscadores_sin_tildes.py — Los buscadores de productos ignoran las tildes y
encuentran las palabras en cualquier orden.

Caso real (30/11/2026): "Vivere suavizante" y "Vívere suavizante" no aparecían juntos; había que
tipear el nombre con la tilde exacta.

Después se pidió poder escribir "suavizante vivere" y unificar las pantallas en el motor único.

Cubre: el motor único (orden de resultados, códigos, "%", "500ml"), cada pantalla por su propio campo de búsqueda, que la
función SQL sobreviva a los guardados (sql.js la pierde en cada export) y a un backup, y un control
estático para que una pantalla nueva no vuelva a comparar nombres de producto con tildes.

Correr (server en :8765):  python tests/e2e/test_buscadores_sin_tildes.py
"""
import glob
import os
import re
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import BASE_URL, block_firebase, enable_dev_mode, login_via_seed

RAIZ = os.path.join(os.path.dirname(__file__), "..", "..")
NOMBRES = ["Vivere Suavizante Clasico", "Vívere Suavizante Aromas", "VÍVERE Súavizante Mayúsculas"]
TIPEOS = ["vivere suav", "vívere súav", "VÍVERE SUAV", "suav vivere", "  SÚAVIZANTE   vívere "]

SEMBRAR = """(nombres) => {
  const db = window.SGA_DB, now = new Date().toISOString();
  const suc = window.SGA_Auth.getCurrentUser().sucursal_id || '1';
  nombres.forEach((n, i) => {
    db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at)
            VALUES (?, ?, 10, 20, 1, 'pending', ?)`, ['viv-' + i, n, now]);
    db.moverStock({ productoId: 'viv-' + i, sucursalId: suc, delta: 5, tipo: 'ajuste', motivo: 'test' });
  });
  db.run(`INSERT INTO productos (id, nombre, costo, precio_venta, activo, sync_status, updated_at)
          VALUES ('base', 'Producto base', 1, 2, 1, 'pending', ?)`, [now]);
}"""


def control_estatico():
    # Comparaciones de texto sobre productos que no pasan por sin_tildes / sinTildes.
    malos = [r"(?<!sin_tildes\()\b(p\.)?nombre\s+LIKE", r"LOWER\(p?\.?nombre\)\s+LIKE",
             r"\bnombre\s*\|\|\s*''\)\.toLowerCase\(\)\.includes",
             # fuera del motor nadie arma su propia comparación de frase entera
             r"sin_tildes\((p\.)?nombre\)\s+LIKE", r"llano\(p\.nombre\)\.includes"]
    permitidos = {"clientes.js", "pos.js:clientes"}
    hallazgos = []
    for path in glob.glob(os.path.join(RAIZ, "js", "modules", "*.js")):
        archivo = os.path.basename(path)
        for n, linea in enumerate(open(path, encoding="utf-8"), 1):
            if archivo in permitidos or "apellido" in linea:     # buscadores de clientes
                continue
            if archivo == "buscador_productos.js" or (
                    archivo == "compras_v2.js" and linea.strip() == "AND sin_tildes(nombre) LIKE ?"):
                continue        # el motor, y el emparejado automático de una factura (no es un buscador)
            if any(re.search(p, linea) for p in malos):
                hallazgos.append(f"{archivo}:{n}: {linea.strip()}")
    assert not hallazgos, "Búsqueda de productos que distingue tildes:\n" + "\n".join(hallazgos)
    print("OK - ningún módulo compara nombres de producto distinguiendo tildes")


def faltan(texto):
    return [n for n in NOMBRES if n.lower() not in texto.lower()]


def escribir(page, selector, valor):
    # Por evento: varios de estos campos viven en ventanas o pestañas que no hace falta abrir
    page.evaluate("""([s, v]) => { const el = document.querySelector(s); el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true })); }""", [selector, valor])


def probar(page, etiqueta, campo, donde):
    for tipeo in TIPEOS:
        escribir(page, campo, "")
        escribir(page, campo, tipeo)
        try:
            page.wait_for_function(
                """([d, ns]) => { const t = (document.querySelector(d)?.textContent || '').toLowerCase();
                     return ns.every(n => t.includes(n)); }""",
                arg=[donde, [n.lower() for n in NOMBRES]], timeout=4000)
        except Exception:
            texto = page.evaluate("(d) => document.querySelector(d)?.textContent || ''", donde)
            raise AssertionError(f"{etiqueta} con {tipeo!r}: faltan {faltan(texto)}")
    print(f"OK - {etiqueta}")


def ir(page, hash_, campo):
    page.evaluate("(h) => { window.location.hash = h }", hash_)
    page.locator(campo).wait_for(state="attached", timeout=10000)
    page.wait_for_timeout(500)


def reglas_del_motor(page, motor):
    page.evaluate("""() => {
      const db = window.SGA_DB;
      const alta = (id, nombre, codigo) => {
        db.run(`INSERT INTO productos (id, nombre, activo, costo, precio_venta) VALUES (?, ?, 1, 1, 2)`, [id, nombre]);
        if (codigo) db.run(`INSERT INTO codigos_barras (id, producto_id, codigo, es_principal) VALUES (?, ?, ?, 1)`,
                           ['cb-' + id, id, codigo]);
      };
      // 25 que van antes en el alfabeto y también contienen "naranja"
      for (let i = 0; i < 25; i++) alta('n' + i, 'Agua sabor Naranja ' + String(i).padStart(2, '0'));
      alta('naranja', 'Naranja', '7790001112223');
      alta('jugo', 'Naranjada Jugo');
      alta('seven', 'Gaseosa 500 ml Cola', '7791112223334');
      alta('pegado', 'Gaseosa 500ml Lima', '22000018465');
      alta('cero', 'Leche 0% Larga Vida');
      alta('cien', 'Leche 100 Larga Vida');
    }""")
    r = page.evaluate(motor, "naranja")
    assert r[0] == "Naranja" and r[1] == "Naranjada Jugo", r[:3]
    for q in ["500ml gaseosa", "gaseosa 500 ml", "ml 500 gaseosa"]:
        assert sorted(page.evaluate(motor, q)) == ["Gaseosa 500 ml Cola", "Gaseosa 500ml Lima"], (q, page.evaluate(motor, q))
    assert page.evaluate(motor, "gaseosa cola lima") == []                 # tienen que estar TODAS
    assert page.evaluate(motor, "leche 0%") == ["Leche 0% Larga Vida"]     # % no es comodín
    assert page.evaluate(motor, "__") == []
    assert page.evaluate(motor, "7790001112223") == ["Naranja"]            # código completo
    assert page.evaluate(motor, "0022000018465") == ["Gaseosa 500ml Lima"]  # ceros a la izquierda
    assert page.evaluate(motor, "00011122") == ["Naranja"]                 # parte de un código
    assert page.evaluate(motor, "779000111222") == []                      # un código entero desconocido no trae otro
    excl = "() => window.SGA_Buscador.porTexto('naranja', { limite: 3, excluir: ['naranja'] }).map(r => r.nombre)"
    assert page.evaluate(excl)[0] == "Naranjada Jugo"
    ms = page.evaluate("""() => {
      const db = window.SGA_DB;
      for (let i = 0; i < 5000; i++) db.run(`INSERT INTO productos (id, nombre, activo) VALUES (?, ?, 1)`,
        ['perf' + i, 'Producto de relleno número ' + i + ' x 500 grs']);
      const t = performance.now();
      for (const q of ['relleno numero', 'suavizante vivere', 'grs 500 relleno producto']) window.SGA_Buscador.porTexto(q);
      const ms = (performance.now() - t) / 3;
      db.run(`DELETE FROM productos WHERE id LIKE 'perf%'`);
      return ms;
    }""")
    assert ms < 400, f"La búsqueda tarda {ms:.0f} ms con 5000 productos"
    print(f"OK - orden, códigos, unidades y comodines ({ms:.0f} ms por búsqueda con 5000 productos)")


def main():
    control_estatico()
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1500, "height": 950})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        page.evaluate(SEMBRAR, NOMBRES)

        motor = "(q) => window.SGA_Buscador.porTexto(q, { limite: 20 }).map(r => r.nombre)"
        page.evaluate("() => import('/js/modules/buscador_productos.js').then(() => 1)")
        for tipeo in TIPEOS:
            assert sorted(page.evaluate(motor, tipeo)) == sorted(NOMBRES), (tipeo, page.evaluate(motor, tipeo))
        # la ñ es otra letra
        page.evaluate("""() => window.SGA_DB.run(`INSERT INTO productos (id, nombre, activo) VALUES ('enie', 'Ñoquis Caseros', 1)`)""")
        assert page.evaluate(motor, "ñoquis") == ["Ñoquis Caseros"] and page.evaluate(motor, "noquis") == []
        # sql.js pierde las funciones propias en cada export: guardado y backup
        page.evaluate("() => window.SGA_DB.flush()")
        assert len(page.evaluate(motor, "vivere")) == 3, "Se perdió la función al guardar"
        with page.expect_download():
            page.evaluate("() => window.SGA_DB.exportarBackup()")
        assert len(page.evaluate(motor, "vivere")) == 3, "Se perdió la función al exportar un backup"
        print("OK - motor único (también tras guardar y exportar)")

        reglas_del_motor(page, motor)

        for ruta in ["roturas", "vencimientos", "consumo_interno", "ajuste_stock", "ajuste_stock_positivo"]:
            ir(page, ruta, "#ci-search-input")
            probar(page, ruta, "#ci-search-input", "#ci-search-dropdown")

        ir(page, "pos", "#pos-search-input")
        probar(page, "Punto de venta", "#pos-search-input", "#pos-search-dropdown")

        ir(page, "etiquetas", "input[placeholder='Nombre o código de barras...']")
        probar(page, "Etiquetas", "input[placeholder='Nombre o código de barras...']", "#app")

        ir(page, "promociones", "#btn-nueva-promo")
        page.locator("#btn-nueva-promo").click()
        probar(page, "Promociones", "#modal-product-search", "#modal-search-dropdown")

        ir(page, "productos", "#search-productos")
        probar(page, "Productos (lista desplegable)", "#search-productos", "#search-dropdown")
        probar(page, "Productos (asignar madre)", "#assign-madre-search", "#assign-madre-dropdown")
        page.keyboard.press("Control+k")
        campo = "input[placeholder='Nombre o código de barras...']"
        page.locator(campo).wait_for()
        probar(page, "Búsqueda rápida (Ctrl+K)", campo, "body")
        page.keyboard.press("Escape")

        ir(page, "editor-producto/base", ".editor-nav-link[data-section='sustitutos']")
        page.locator(".editor-nav-link[data-section='sustitutos']").click()
        page.locator("#ed-ref-search").wait_for(state="attached")
        probar(page, "Editor: referencia", "#ed-ref-search", "#ed-ref-dropdown")
        probar(page, "Editor: sustituto", "#ed-sustituto-search", "#ed-sustituto-dropdown")

        ir(page, "ordenes", "#ord-agregar-search")
        probar(page, "Órdenes: agregar producto", "#ord-agregar-search", "#ord-agregar-results")

        assert not errores, errores
        browser.close()
    print("\nTODO OK — test_buscadores_sin_tildes")


if __name__ == "__main__":
    main()
