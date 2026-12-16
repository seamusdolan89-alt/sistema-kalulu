"""
tests/e2e/test_ccprov_botones_con_estilo.py — los botones "+ Registrar Pago / NC / ND" de Cuentas
Corrientes de proveedores tienen que verse con su estilo apenas se entra a la pantalla.

Bug (14/12/2026): el CSS de .ccprov-btn-primary / .ccprov-btn-secondary lo inyecta el wizard de pago
solo al ABRIR un cuadro; antes de eso el boton salia como texto plano (a veces azul, a veces no).

    python -m http.server 8765 --bind 127.0.0.1
    python tests/e2e/test_ccprov_botones_con_estilo.py
"""
import os
import sys

if sys.stdout.encoding and sys.stdout.encoding.lower() != "utf-8":
    sys.stdout.reconfigure(encoding="utf-8")
sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import BASE_URL, block_firebase, enable_dev_mode, login_via_seed

ESTILO = "(sel) => { const e = document.querySelector(sel); const s = getComputedStyle(e); return { fondo: s.backgroundColor, borde: s.borderTopWidth }; }"
SIN_FONDO = "rgba(0, 0, 0, 0)"


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 900})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errores = []
        page.on("pageerror", lambda e: errores.append(str(e)))
        login_via_seed(page)

        page.goto(f"{BASE_URL}/index.html#cuenta_corriente_proveedores")
        page.wait_for_selector("#btn-nuevo-pago-general")
        pago = page.evaluate(ESTILO, "#btn-nuevo-pago-general")
        assert pago["fondo"] != SIN_FONDO, f"'+ Registrar Pago' sin estilo al entrar a la lista: {pago}"
        print("OK: la lista muestra '+ Registrar Pago' con su estilo, sin abrir ningun cuadro antes")

        abrir = page.locator("[data-abrir-fila]")
        if not abrir.count():
            page.click("#btn-ver-todos")
        abrir.first.click()
        page.wait_for_selector("#btn-registrar-pago")
        pago = page.evaluate(ESTILO, "#btn-registrar-pago")
        assert pago["fondo"] != SIN_FONDO, f"'+ Registrar Pago' sin estilo en el detalle: {pago}"
        for boton in ("#btn-registrar-nc", "#btn-registrar-nd"):
            if page.locator(boton).count():
                assert page.evaluate(ESTILO, boton)["borde"] != "0px", f"{boton} sin estilo"
        print("OK: el detalle tambien")
        assert not errores, errores
        browser.close()
    print("\nTODO OK")


if __name__ == "__main__":
    main()
