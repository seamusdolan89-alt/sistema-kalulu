"""
tests/e2e/test_precios_pantalla_columnas.py — Informes -> Precios y Etiquetas: pantalla completa y
mostrar/ocultar columnas.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_precios_pantalla_columnas.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed
from test_informes_precios_revision import SEED_JS


def abrir_informe(page):
    page.evaluate("window.location.hash = 'informes'")
    page.wait_for_selector("#inf-sel-reporte")
    page.locator("#inf-sel-reporte").select_option("precios_etiquetas")
    page.locator("#inf-dias-sin-precio").select_option("0")
    page.locator("#inf-btn-generar").click()
    page.wait_for_selector(".inf-pe-tabla")


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1366, "height": 700})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        ids = page.evaluate(SEED_JS)
        abrir_informe(page)

        completa = lambda: page.evaluate("document.body.classList.contains('inf-pe-full')")
        tapa_todo = lambda: page.evaluate("""[[2, 2], [innerWidth - 3, 2], [2, innerHeight - 3]]
            .every(([x, y]) => document.getElementById('inf-results').contains(document.elementFromPoint(x, y)))""")

        page.locator("#inf-btn-pantalla").click()
        assert completa() and tapa_todo(), "tiene que tapar el menú y la barra"

        # Ocultar columnas: encabezado y celdas, y sigue así al redibujar.
        categoria = page.locator(".inf-pe-tabla thead th", has_text="Categoría")
        page.locator(".inf-pe-cols summary").click()
        page.locator("#inf-pe-cols-lista input[value='categoria']").uncheck()
        assert not categoria.is_visible()
        visibles = lambda sel: page.locator(sel).evaluate_all("els => els.filter(e => e.offsetParent).length")
        fila = f".inf-pe-tabla tr[data-pid='{ids['A']}'] td"
        assert visibles(".inf-pe-tabla thead th") == visibles(fila)

        # Cambiar un precio sigue andando en pantalla completa.
        campo = page.locator(f".inf-pe-nuevo[data-id='{ids['A']}']")
        campo.fill("1234")
        campo.press("Enter")
        assert page.evaluate("id => window.SGA_DB.query('SELECT precio_venta p FROM productos WHERE id=?', [id])[0].p", ids["A"]) == 1234
        assert completa() and not categoria.is_visible()

        # Con un menú de filtro abierto, Escape cierra el menú y no la pantalla.
        page.locator(".inf-col-filtro[data-col='proveedor']").click()
        page.keyboard.press("Escape")
        assert completa() and page.locator("#sga-filtro-menu").count() == 0
        page.keyboard.press("Escape")
        assert not completa()

        # Salir del informe no deja la pantalla completa puesta; las columnas se recuerdan.
        page.locator("#inf-btn-pantalla").click()
        page.evaluate("window.location.hash = 'productos'")
        page.wait_for_function("!document.body.classList.contains('inf-pe-full')")
        page.wait_for_selector("#inf-sel-reporte", state="detached")
        page.wait_for_timeout(1500)
        abrir_informe(page)
        assert not page.locator(".inf-pe-tabla thead th", has_text="Categoría").is_visible()
        page.locator(".inf-pe-cols summary").click()
        page.locator("#inf-pe-cols-todas").click()
        assert page.locator(".inf-pe-tabla thead th", has_text="Categoría").is_visible()

        assert not errores, errores
        browser.close()
    print("OK test_precios_pantalla_columnas")


if __name__ == "__main__":
    main()
