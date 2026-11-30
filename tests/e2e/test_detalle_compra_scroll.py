"""
tests/e2e/test_detalle_compra_scroll.py — Las ventanas de detalle largas se pueden scrollear.

Caso real (30/11/2026): Editor de producto → Transacciones → detalle de una compra con muchos
productos. La ventana no tenía alto máximo: se cortaba y la rueda movía la pantalla de atrás.
Mismo defecto en Clientes → detalle de venta.

Correr (server en :8765):  python tests/e2e/test_detalle_compra_scroll.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

SEMBRAR = """() => {
  const db = window.SGA_DB, now = new Date().toISOString();
  const u = window.SGA_Auth.getCurrentUser();
  db.run(`INSERT INTO compras (id, sucursal_id, usuario_id, fecha, total, sync_status, updated_at)
          VALUES ('c-larga', ?, ?, ?, 400, 'pending', ?)`, [u.sucursal_id || '1', u.id, now.slice(0, 10), now]);
  for (let i = 0; i < 40; i++) {
    const n = 'Renglon ' + String(i).padStart(2, '0');
    db.run(`INSERT INTO productos (id, nombre, activo, costo, precio_venta) VALUES (?, ?, 1, 10, 20)`, ['r' + i, n]);
    db.run(`INSERT INTO compra_items (id, compra_id, producto_id, cantidad, costo_unitario, subtotal)
            VALUES (?, 'c-larga', ?, 1, 10, 10)`, ['ci' + i, 'r' + i]);
  }
  db.moverStock({ productoId: 'r0', sucursalId: u.sucursal_id || '1', delta: 1, tipo: 'compra',
                  refTipo: 'compras', refId: 'c-larga' });
}"""


def revisar(page, caja, que):
    """La ventana entra en la pantalla y con la rueda se llega al botón Cerrar."""
    page.locator(caja).wait_for(state="visible")
    r = page.locator(caja).bounding_box()
    alto = page.viewport_size["height"]
    assert r["y"] >= 0 and r["y"] + r["height"] <= alto + 1, f"{que}: la ventana se sale de la pantalla ({r})"
    fondo = "() => [window.scrollY, document.querySelector('#app')?.scrollTop || 0]"
    antes = page.evaluate(fondo)
    page.mouse.move(r["x"] + r["width"] / 2, r["y"] + r["height"] / 2)
    for _ in range(12):
        page.mouse.wheel(0, 600)
        page.wait_for_timeout(60)
    top = page.eval_on_selector(caja, "e => e.scrollTop")
    assert top > 0, f"{que}: la ventana no scrollea"
    cerrar = page.locator(caja + " button", has_text="Cerrar").bounding_box()
    assert cerrar["y"] + cerrar["height"] <= alto, f"{que}: no se llega al final ({cerrar})"
    assert page.evaluate(fondo) == antes, f"{que}: se movió la pantalla de atrás"
    print(f"OK - {que}")


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1100, "height": 650})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        login_via_seed(page, admin_pos=True)
        page.evaluate(SEMBRAR)

        page.evaluate("() => { window.location.hash = 'editor-producto/r0' }")
        page.locator(".editor-nav-link[data-section='transacciones']").click()
        page.locator(".ed-tx-table a, #ed-tx-tbody a").first.click()
        revisar(page, "#ed-familia-modal", "Editor de producto: detalle de compra")
        page.locator("#fam-btn-cancel").click()

        page.evaluate("() => { window.location.hash = 'clientes' }")
        page.locator("#modal-venta-detalle").wait_for(state="attached")
        page.evaluate("""() => {
          document.querySelector('#vd-items').innerHTML =
            Array.from({ length: 40 }, (_, i) => `<tr><td>Renglon ${i}</td><td>1</td><td>10</td><td>10</td></tr>`).join('');
          document.querySelector('#modal-venta-detalle').classList.add('open');
        }""")
        revisar(page, "#modal-venta-detalle .modal-box", "Clientes: detalle de venta")

        assert not errores, errores
        browser.close()
    print("\nTODO OK — test_detalle_compra_scroll")


if __name__ == "__main__":
    main()
