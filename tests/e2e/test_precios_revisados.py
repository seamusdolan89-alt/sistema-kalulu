"""
tests/e2e/test_precios_revisados.py — Informes -> Precios y Etiquetas: lo confirmado o cambiado sube
arriba, en gris y bloqueado, y se puede desbloquear.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_precios_revisados.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed
from test_informes_precios_revision import SEED_JS
from test_precios_pantalla_columnas import abrir_informe


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 900})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        ids = page.evaluate(SEED_JS)
        abrir_informe(page)

        orden = lambda: page.locator(".inf-pe-tabla tbody tr[data-pid]").evaluate_all("f => f.map(x => x.dataset.pid)")
        campo = lambda k: page.locator(f".inf-pe-nuevo[data-id='{ids[k]}']")
        inicial = orden()
        ultimo, anteultimo = ids["C"], ids["A"]   # sin familia: no abren el asistente

        # OK: sube arriba, bloqueado.
        page.locator(f".inf-pe-ok[data-id='{ultimo}']").click()
        assert orden() == [ultimo] + [i for i in inicial if i != ultimo], orden()
        assert page.locator(f".inf-pe-nuevo[data-id='{ultimo}']").is_disabled()
        assert page.locator(f".inf-pe-ok[data-id='{ultimo}']").count() == 0

        # Cambiar el precio: igual, y lo último queda primero.
        c = page.locator(f".inf-pe-nuevo[data-id='{anteultimo}']")
        c.fill("777")
        c.press("Enter")
        page.wait_for_function("document.querySelectorAll('tr.inf-pe-revisado').length === 2")
        assert orden()[:2] == [anteultimo, ultimo], orden()
        assert "2 revisados hoy" in page.locator("#inf-pe-revisados").inner_text()

        # Se recuerda al volver a generar.
        page.locator("#inf-btn-generar").click()
        page.wait_for_function("document.querySelectorAll('tr.inf-pe-revisado').length === 2")

        # Los títulos quedan a la vista al bajar, en la vista normal y a pantalla completa.
        page.evaluate("""() => { const b = document.querySelector('.inf-pe-tabla tbody');
            for (let i = 0; i < 12; i++) [...b.rows].slice(0, 5).forEach(f => b.appendChild(f.cloneNode(true))); }""")
        def titulos_fijos():
            return page.evaluate("""() => { const w = document.querySelector('.inf-table-wrap'); w.scrollTop = 1500;
                const th = w.querySelector('thead th:nth-child(2)'); const r = th.getBoundingClientRect(), m = w.getBoundingClientRect();
                return w.scrollTop > 0 && Math.abs(r.top - m.top) < 3
                  && th.contains(document.elementFromPoint(r.x + 5, r.y + 5)); }""")
        page.locator(".inf-table-wrap").scroll_into_view_if_needed()
        assert titulos_fijos(), "vista normal"
        page.locator("#inf-btn-pantalla").click()
        assert titulos_fijos(), "pantalla completa"
        page.keyboard.press("Escape")
        page.locator("#inf-btn-generar").click()
        page.wait_for_function("document.querySelectorAll('.inf-pe-tabla tbody tr[data-pid]').length === 5")

        # Editar: se desbloquea, vuelve a su lugar y lo guardado no se deshace.
        page.locator(f".inf-pe-editar[data-id='{anteultimo}']").click()
        fila = page.locator(f"tr[data-pid='{anteultimo}']")
        assert "inf-pe-revisado" not in (fila.get_attribute("class") or "")
        assert page.locator(f".inf-pe-nuevo[data-id='{anteultimo}']").is_enabled()
        assert page.evaluate("id => window.SGA_DB.query('SELECT precio_venta p FROM productos WHERE id=?', [id])[0].p", anteultimo) == 777

        # Al otro día arranca limpio.
        page.evaluate("""() => { const g = JSON.parse(localStorage.getItem('sga_precios_revisados'));
                                g.dia = '2000-01-01'; localStorage.setItem('sga_precios_revisados', JSON.stringify(g)); }""")
        page.locator("#inf-btn-generar").click()
        page.wait_for_function("!document.querySelector('tr.inf-pe-revisado')")

        assert not errores, errores
        browser.close()
    print("OK test_precios_revisados")


if __name__ == "__main__":
    main()
