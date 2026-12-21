"""
Precios Claros (base SEPA, datos.produccion.gob.ar, licencia CC BY 4.0): baja el archivo diario y
lo reduce a un índice chico por código de barras, con el precio de Disco Tortuguitas y el típico
de las cadenas de zona norte.

El índice se guarda fuera del repo y de Dropbox. Solo usa la librería estándar.
"""
import csv
import io
import json
import os
import re
import statistics
import threading
import time
import urllib.request
import zipfile

CATALOGO = 'https://datos.produccion.gob.ar/api/3/action/package_show?id=sepa-precios'
CARPETA = os.path.join(os.environ.get('LOCALAPPDATA') or os.path.expanduser('~'), 'Kalulu', 'precios')
INDICE = os.path.join(CARPETA, 'sepa_indice.json')
DISCO_TORTUGUITAS = ('9', '2', '61')    # comercio, bandera, sucursal
CP_ZONA_NORTE = (1601, 1670)
REVISAR_CADA = 12 * 3600

_estado = {'indice': None, 'preparando': False, 'revisado': 0}
_candado = threading.Lock()


def clave(codigo):
    return str(codigo).strip().lstrip('0')


def _filas(zip_interno, nombre):
    ruta = next((x for x in zip_interno.namelist() if x.split('/')[-1] == nombre), None)
    if not ruta:
        return []
    texto = io.TextIOWrapper(zip_interno.open(ruta), encoding='utf-8-sig', errors='replace')
    return csv.DictReader(texto, delimiter='|', quoting=csv.QUOTE_NONE)


def _en_zona(sucursal):
    cp = re.search(r'\d{4}', sucursal.get('sucursales_codigo_postal') or '')
    return bool(cp) and CP_ZONA_NORTE[0] <= int(cp.group()) <= CP_ZONA_NORTE[1]


def indexar(ruta_zip):
    """{'fecha': 'AAAA-MM-DD', 'productos': {codigo: [disco, nombre, tipico, cadenas, min, max]}}"""
    disco, precios, fecha = {}, {}, ''
    with zipfile.ZipFile(ruta_zip) as externo:
        for nombre in externo.namelist():
            comercio = re.search(r'comercio-sepa-(\d+)_(\d{4}-\d{2}-\d{2})', nombre)
            if not comercio or not nombre.endswith('.zip'):
                continue
            comercio, fecha = comercio.group(1), max(fecha, comercio.group(2))
            with zipfile.ZipFile(io.BytesIO(externo.read(nombre))) as interno:
                zona = {(s.get('id_bandera'), s.get('id_sucursal'))
                        for s in _filas(interno, 'sucursales.csv') if _en_zona(s)}
                if not zona:
                    continue
                for p in _filas(interno, 'productos.csv'):
                    sucursal = (p.get('id_bandera'), p.get('id_sucursal'))
                    if sucursal not in zona or p.get('productos_ean') != '1':
                        continue
                    try:
                        precio = float(p.get('productos_precio_lista') or 0)
                    except ValueError:
                        continue
                    codigo = clave(p.get('id_producto') or '')
                    if precio <= 0 or not codigo:
                        continue
                    precios.setdefault(codigo, {}).setdefault((comercio, sucursal[0]), []).append(precio)
                    if (comercio,) + sucursal == DISCO_TORTUGUITAS:
                        disco[codigo] = (precio, p.get('productos_descripcion') or '')
    productos = {}
    for codigo, cadenas in precios.items():
        # Primero la mediana de cada cadena, así una con muchas sucursales no pesa más que las otras.
        valores = [statistics.median(v) for v in cadenas.values()]
        d = disco.get(codigo, (None, ''))
        productos[codigo] = [d[0], d[1], round(statistics.median(valores), 2), len(valores), min(valores), max(valores)]
    return {'fecha': fecha, 'productos': productos}


def _abrir(url, espera):
    return urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'Mozilla/5.0'}), timeout=espera)


def _actualizar():
    try:
        with _abrir(CATALOGO, 40) as r:
            recursos = json.load(r)['result']['resources']
        nuevo = max((x for x in recursos if str(x.get('format')).upper() == 'ZIP'),
                    key=lambda x: x.get('last_modified') or '')
        actual = _estado['indice']
        if actual and actual.get('version') == nuevo['last_modified']:
            return
        print('Bajando Precios Claros (unos 330 MB, puede tardar varios minutos)...')
        os.makedirs(CARPETA, exist_ok=True)
        parcial = os.path.join(CARPETA, 'sepa.zip.part')
        with _abrir(nuevo['url'], 120) as r, open(parcial, 'wb') as salida:
            while bloque := r.read(1 << 20):
                salida.write(bloque)
        print('Preparando los precios...')
        indice = indexar(parcial)
        os.remove(parcial)
        if not indice['productos']:
            raise ValueError('el archivo no trajo precios de la zona')
        indice['version'] = nuevo['last_modified']
        with open(INDICE + '.tmp', 'w', encoding='utf-8') as f:
            json.dump(indice, f)
        os.replace(INDICE + '.tmp', INDICE)
        _estado['indice'] = indice
        print('Precios Claros del %s listo.' % indice['fecha'])
    except Exception as e:  # sin internet o archivo roto: se sigue con lo que había
        print('No se pudo actualizar Precios Claros: %s' % e)
    finally:
        _estado['preparando'] = False


def revisar():
    """Si hace rato que no se mira, busca en segundo plano un archivo más nuevo."""
    with _candado:
        if _estado['preparando'] or time.time() - _estado['revisado'] < REVISAR_CADA:
            return
        _estado['preparando'], _estado['revisado'] = True, time.time()
    threading.Thread(target=_actualizar, daemon=True).start()


def iniciar():
    try:
        with open(INDICE, encoding='utf-8') as f:
            _estado['indice'] = json.load(f)
    except (OSError, ValueError):
        pass
    revisar()


def estado():
    """Con un índice anterior se puede trabajar mientras se baja el nuevo."""
    indice = _estado['indice']
    if indice:
        return {'sepa': 'listo', 'fecha': indice['fecha']}
    return {'sepa': 'preparando' if _estado['preparando'] else 'sin_datos', 'fecha': None}


def buscar(codigos):
    """Datos del primer código que figure, o None."""
    indice = _estado['indice']
    for codigo in codigos if indice else []:
        d = indice['productos'].get(clave(codigo))
        if d:
            return {'codigo': codigo, 'disco': d[0], 'nombre': d[1], 'fecha': indice['fecha'],
                    'zona': {'precio': d[2], 'cadenas': d[3], 'min': d[4], 'max': d[5]}}
    return None
