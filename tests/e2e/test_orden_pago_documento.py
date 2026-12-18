"""
tests/e2e/test_orden_pago_documento.py — la "Orden de pago": resumen de un pago a proveedor para
mandarselo (fecha, importe, medio y referencia, comprobantes que cancela y lo que les queda).

Se ve desde la confirmacion del pago y desde el boton "Ver" del pago en la cuenta corriente.

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_orden_pago_documento.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed
from test_cuenta_corriente_anular_pago import SEMBRAR, crear_pago


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1500, "height": 1000})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        page.on("dialog", lambda d: d.accept())
        login_via_seed(page, admin_pos=True)
        info = page.evaluate(SEMBRAR)

        # Pago 1: 400 de la 1001 (queda debiendo 600). Pago 2: 700 = 600 que cierran la 1001 + 100 de la 1002.
        p1 = crear_pago(page, info, [{"metodo": "transferencia", "monto": 400}])
        p2 = crear_pago(page, info, [{"metodo": "transferencia", "monto": 700, "referencia": "REF-98765"}])

        d1 = page.evaluate("(id) => window.SGA_PagosProveedores.getOrdenDePago(id)", p1)
        assert d1["success"] and d1["total"] == 400 and len(d1["comprobantes"]) == 1, d1
        assert d1["comprobantes"][0]["saldoDespues"] == 600, d1["comprobantes"]
        d2 = page.evaluate("(id) => window.SGA_PagosProveedores.getOrdenDePago(id)", p2)
        assert d2["total"] == 700 and d2["aplicado"] == 700 and d2["sobrante"] == 0, d2
        por_nro = {c["referencia"]: c for c in d2["comprobantes"]}
        assert por_nro["0001-1001"]["aplicado"] == 600 and por_nro["0001-1001"]["saldoDespues"] == 0, por_nro
        assert por_nro["0001-1002"]["aplicado"] == 100 and por_nro["0001-1002"]["saldoDespues"] == 100, por_nro
        assert d2["metodos"][0]["referencia"] == "REF-98765", d2["metodos"]
        print("OK: la orden dice que cancela cada comprobante y cuanto le queda DESPUES de ese pago")

        # El primer pago, abierto despues del segundo, sigue diciendo lo mismo que el dia que se hizo.
        d1b = page.evaluate("(id) => window.SGA_PagosProveedores.getOrdenDePago(id)", p1)
        assert d1b["comprobantes"][0]["saldoDespues"] == 600, d1b
        print("OK: un pago viejo no cambia cuando despues se hacen otros")

        # Desde la cuenta corriente: boton Ver -> documento.
        page.evaluate("window.location.hash = 'cuenta_corriente_proveedores'")
        page.wait_for_selector(f'.btn-ver-detalle[data-id="{info["provId"]}"]')
        page.locator(f'.btn-ver-detalle[data-id="{info["provId"]}"]').click()
        page.wait_for_selector("[data-ver-pago]")
        for modo in ("#btn-ledger-agrupado", "#btn-ledger-plano"):
            page.locator(modo).click()
            page.wait_for_selector("[data-ver-pago]")
            assert page.locator("[data-ver-pago]").count() >= 2, f"faltan botones Ver en {modo}"
        autor = page.evaluate("(id) => window.SGA_DB.query('SELECT nombre FROM usuarios WHERE id=?', [id])[0].nombre", info["usuarioId"])
        for modo in ("#btn-ledger-plano", "#btn-ledger-agrupado"):
            page.locator(modo).click()
            page.wait_for_selector(".ledger-autor")
            assert f"Cargado por {autor}" in page.locator(".ledger-autor").first.inner_text(), modo
        print("OK: cada pago dice quien lo cargo, en las dos vistas")
        page.locator(f'[data-ver-pago="{p2}"]').first.click()
        page.wait_for_selector("#sga-op-vista")
        marco = page.frame_locator("#sga-op-vista")
        texto = marco.locator("body").inner_text()
        for esperado in ("ORDEN DE PAGO", "REF-98765", "0001-1001", "0001-1002", "Cancelado", "TOTAL PAGADO"):
            assert esperado in texto, f"falta '{esperado}' en la orden:\n{texto}"
        assert "Cargado por" not in texto, "El documento para el proveedor no lleva quien lo cargo"
        print("OK: el boton Ver abre el documento con todo")

        # Escape cierra solo el documento.
        page.keyboard.press("Escape")
        page.wait_for_selector("#sga-ordenpago-overlay", state="detached")
        assert page.locator("#ccprov-overlay, .ledger-wrap, #btn-ledger-plano").count() > 0
        print("OK: Escape cierra solo el documento")

        # Desde la confirmacion del pago recien hecho.
        page.evaluate("""async (prov) => {
          const W = (await import('/js/modules/pago_proveedor_wizard.js?v=2')).default;
          W.abrir({ proveedorId: prov });
        }""", info["provId"])
        page.locator("#chk-transferencia").check()
        page.locator("#mp-tr-monto").fill("50")
        page.locator("#mp-tr-ref").fill("REF-CONF-1")
        page.locator("#btn-modal-guardar").click()
        page.locator("#mp-confirmacion").wait_for(state="visible", timeout=3000)
        page.locator("#mp-ver-orden").click()
        page.wait_for_selector("#sga-op-vista")
        assert "REF-CONF-1" in page.frame_locator("#sga-op-vista").locator("body").inner_text()
        page.keyboard.press("Escape")
        page.wait_for_selector("#sga-ordenpago-overlay", state="detached")
        assert page.locator("#mp-confirmacion").is_visible(), "Escape en el documento cerro tambien la confirmacion"
        print("OK: la confirmacion del pago ofrece 'Ver orden de pago'")

        assert not errores, errores
        browser.close()
    print("\nTODO OK")


if __name__ == "__main__":
    main()
