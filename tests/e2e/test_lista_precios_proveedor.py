"""
tests/e2e/test_lista_precios_proveedor.py — Actualizar costos con la lista del proveedor.

Cubre, desde la pantalla real (Informes -> Códigos de Proveedor):
  - usa la columna sin IVA; costo = precio / unidades por precio; costo_paquete acompaña;
  - vienen destildados: otro proveedor principal, variación grande;
  - sin tocar nada el precio de venta no cambia; escribirlo sí; markup predeterminado se propone;
  - familia: el que no está en la lista se ofrece sincronizar y los que sí no se pisan;
  - historial con origen 'lista_proveedor';
  - lista con IVA: divide por el IVA del producto, sin IVA asume 21% y se puede elegir 10,5%.

    python tests/e2e/test_lista_precios_proveedor.py
"""
import base64
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(__file__))

from playwright.sync_api import sync_playwright
from helpers import block_firebase, enable_dev_mode, login_via_seed

PREPARAR = """
() => {
  const db = window.SGA_DB, now = new Date().toISOString();
  [['lp-prov', 'LP Proveedor'], ['lp-otro', 'LP Otro']].forEach(([id, n]) =>
    db.run(`INSERT INTO proveedores (id, razon_social, sync_status, updated_at) VALUES (?, ?, 'pending', ?)`, [id, n, now]));
  const alta = (id, nombre, o = {}) => db.run(
    `INSERT INTO productos (id, nombre, costo, costo_paquete, precio_venta, activo, proveedor_principal_id, unidades_por_paquete_compra,
       iva, markup_fijo, producto_madre_id, es_madre, fecha_alta, fecha_modificacion, sync_status, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    [id, nombre, o.costo ?? 100, (o.costo ?? 100) * (o.uppc ?? 1), o.precio ?? 200, o.prov ?? 'lp-prov', o.uppc ?? 1,
     o.iva ?? null, o.markup ?? null, o.madre ?? null, o.esMadre ?? 0, now, now, now]);
  alta('lp-a', 'Zz A comun', { uppc: 6 });
  alta('lp-b', 'Zz B por bulto', { costo: 10, precio: 30 });
  alta('lp-c', 'Zz C de otro principal', { prov: 'lp-otro' });
  alta('lp-d', 'Zz D variacion grande');
  alta('lp-e', 'Zz E markup', { markup: 50, precio: 150 });
  alta('lp-f', 'Zz F madre', { esMadre: 1 });
  alta('lp-g', 'Zz G hijo sin codigo', { madre: 'lp-f' });
  alta('lp-h', 'Zz H iva 105', { iva: '10.5' });
  [['A1', 'lp-a', 1], ['B1', 'lp-b', 12], ['C1', 'lp-c', 1], ['D1', 'lp-d', 1], ['0E1', 'lp-e', 1], ['F1', 'lp-f', 1], ['H1', 'lp-h', 1]]
    .forEach(([cod, prod, u]) => db.run(
      `INSERT INTO producto_codigo_proveedor (proveedor_id, codigo, producto_id, unidades_por_precio, sync_status, updated_at)
       VALUES ('lp-prov', ?, ?, ?, 'pending', ?)`, [cod, prod, u, now]));
}
"""

PROD = """(id) => window.SGA_DB.query('SELECT costo, costo_paquete AS paq, precio_venta AS precio, iva FROM productos WHERE id=?', [id])[0]"""


def planilla(page, filas):
    datos = page.evaluate("""(filas) => {
      const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(filas), 'H');
      return XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
    }""", filas)
    ruta = os.path.join(tempfile.mkdtemp(), "lista.xlsx")
    with open(ruta, "wb") as f:
        f.write(base64.b64decode(datos))
    return ruta


def abrir_vista_previa(page, ruta):
    page.evaluate("window.location.hash = 'inicio'")
    page.wait_for_timeout(200)
    page.evaluate("window.location.hash = 'informes'")
    page.wait_for_selector("#inf-sel-reporte")
    page.select_option("#inf-sel-reporte", "codigos_proveedor")
    page.select_option("#cp-proveedor", "lp-prov")
    page.locator("#inf-btn-generar").click()
    page.wait_for_selector("#cp-tabla")
    page.set_input_files("#cp-archivo", ruta)
    page.click("#cp-actualizar")
    page.wait_for_selector("#lp-tabla")


def fila(page, prod):
    return page.locator(f'#lp-tabla tr[data-id="{prod}"]')


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1600, "height": 1000})
        context.route("**/*", block_firebase)
        enable_dev_mode(context)
        page = context.new_page()
        errors, dialogos = [], []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.on("dialog", lambda d: (dialogos.append(d.message), d.accept()))

        login_via_seed(page, admin_pos=True)
        page.evaluate(PREPARAR)
        ruta = planilla(page, [["Código", "Descripción", "Precio s/IVA", "Precio c/IVA"],
                               ["A1", "ART A", 120, 145.2], ["B1", "ART B", 144, 174.24], ["C1", "ART C", 110, 133.1],
                               ["D1", "ART D", 500, 605], ["0E1", "ART E", 130, 157.3], ["F1", "ART F", 125, 151.25],
                               ["H1", "ART H", 110.5, 122.1]])
        abrir_vista_previa(page, ruta)

        print("--- Vista previa: columna sin IVA, cálculos y tildes ---")
        assert page.locator("#lp-columna").input_value() == "Precio s/IVA"
        assert not page.locator("#lp-coniva").is_checked()
        marcadas = {i for i in ("lp-a", "lp-b", "lp-c", "lp-d", "lp-e", "lp-f", "lp-h") if fila(page, i).locator(".lp-chk").is_checked()}
        assert marcadas == {"lp-a", "lp-b", "lp-e", "lp-f", "lp-h"}, marcadas
        assert "LP Otro" in fila(page, "lp-c").inner_text()
        assert "Variación grande" in fila(page, "lp-d").inner_text()
        assert fila(page, "lp-e").locator(".lp-precio").input_value() == "200", "markup 50% sobre 130 = 195 -> 200"
        assert fila(page, "lp-a").locator(".lp-precio").input_value() == "200", "sin tocar, el precio actual"
        assert page.evaluate(PROD, "lp-a")["costo"] == 100, "La vista previa no escribe nada"

        fila(page, "lp-b").locator(".lp-precio").fill("40")
        assert "5 costos a actualizar · 2 precios" in page.locator("#lp-resumen").inner_text()

        print("--- Aplicar y familia ---")
        page.click("#lp-aplicar")
        page.wait_for_selector(".cv2-her-box")
        nombres = page.locator("#cv2-her-tbody").inner_text()
        assert "Zz G hijo" in nombres, nombres
        page.click(".cv2-her-btn-apply")
        page.wait_for_selector("#lp-aviso")
        assert page.locator(".cv2-her-box").count() == 0

        def p_(i):
            return page.evaluate(PROD, i)
        assert (p_("lp-a")["costo"], p_("lp-a")["paq"], p_("lp-a")["precio"]) == (120, 720, 200), p_("lp-a")
        assert (p_("lp-b")["costo"], p_("lp-b")["precio"]) == (12, 40), p_("lp-b")
        assert p_("lp-c")["costo"] == 100 and p_("lp-d")["costo"] == 100
        assert (p_("lp-e")["costo"], p_("lp-e")["precio"]) == (130, 200), p_("lp-e")
        assert p_("lp-f")["costo"] == 125 and p_("lp-g")["costo"] == 125, "el hijo heredó"
        assert p_("lp-h")["costo"] == 110.5
        origenes = page.evaluate("""() => window.SGA_DB.query(
          "SELECT producto_id p, origen FROM precios_historial WHERE producto_id IN ('lp-a','lp-b','lp-g')")""")
        assert sorted((o["p"], o["origen"]) for o in origenes) == [("lp-a", "lista_proveedor"), ("lp-b", "lista_proveedor"), ("lp-g", "familia")], origenes

        print("--- Lista con IVA: divide por el IVA del producto, asume 21% y deja elegir ---")
        ruta = planilla(page, [["CODIGO", "NOMBRE", "PRECIO"], ["A1", "ART A", 157.3], ["H1", "ART H", 132.6], ["0E1", "ART E", 143.65]])
        abrir_vista_previa(page, ruta)
        assert not page.locator("#lp-coniva").is_checked(), "el título no lo dice: arranca sin marcar"
        page.check("#lp-coniva")
        page.wait_for_selector(".lp-iva")
        assert fila(page, "lp-h").locator(".lp-iva").count() == 0 and "10,5%" in fila(page, "lp-h").inner_text()
        assert "asumido" in fila(page, "lp-a").locator(".lp-iva option:checked").inner_text()
        fila(page, "lp-e").locator(".lp-iva").select_option("10.5")
        page.click("#lp-aplicar")
        page.wait_for_selector("#lp-aviso")
        assert "21%" in dialogos[-1], dialogos[-1]
        assert p_("lp-a")["costo"] == 130 and p_("lp-a")["iva"] is None, p_("lp-a")
        assert p_("lp-h")["costo"] == 120, p_("lp-h")
        assert p_("lp-e")["costo"] == 130 and p_("lp-e")["iva"] == "10.5", p_("lp-e")

        print("--- La marca 'incluye IVA' queda para ese proveedor ---")
        assert page.evaluate("() => window.SGA_ListaPrecios.incluyeIva('lp-prov', 'PRECIO')") is True

        assert not errors, errors
        print("OK - lista de precios del proveedor")
        browser.close()


if __name__ == "__main__":
    main()
