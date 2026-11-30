"""
tests/e2e/test_buscadores_sin_tildes.py — Los buscadores de productos ignoran las tildes.

Caso real (30/11/2026): "Vivere suavizante" y "Vívere suavizante" no aparecían juntos; había que
tipear el nombre con la tilde exacta.

Cubre: el motor único, las pantallas con consulta propia (por su propio campo de búsqueda), que la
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
TIPEOS = ["vivere suav", "vívere súav", "VÍVERE SUAV"]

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
             r"\bnombre\s*\|\|\s*''\)\.toLowerCase\(\)\.includes"]
    permitidos = {"clientes.js", "pos.js:clientes"}
    hallazgos = []
    for path in glob.glob(os.path.join(RAIZ, "js", "modules", "*.js")):
        archivo = os.path.basename(path)
        for n, linea in enumerate(open(path, encoding="utf-8"), 1):
            if archivo in permitidos or "apellido" in linea:     # buscadores de clientes
                continue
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
