#!/usr/bin/env python3
"""Herramienta para que Claude procese las recetas pendientes del recetario.

Habla con GitHub a través de `gh api`, así que necesita `gh` con acceso al
repositorio (en Claude Code ya viene configurado).

Uso:
  python3 scripts/recetario.py pendientes [--destino DIR]
      Lista las recetas pendientes y descarga sus fotos a DIR
      (por defecto /tmp/recetario). Imprime JSON con la ruta local de cada foto.

  python3 scripts/recetario.py guardar ID ARCHIVO.json
      Guarda el texto de una receta (título, ingredientes, pasos, ...) y la
      marca como "lista". ARCHIVO.json tiene solo los campos a cambiar.

  python3 scripts/recetario.py incompletas
      Lista las recetas ya pasadas a texto a las que les falta clasificación
      (tipo, tiempo, dificultad, ingredientes principales) para completarlas.

  python3 scripts/recetario.py ver ID
  python3 scripts/recetario.py listar

Variables de entorno opcionales:
  RECETARIO_REPO     (por defecto jostamht/recetario)
  RECETARIO_CARPETA  (por defecto datos)
  RECETARIO_RAMA     (por defecto la rama principal del repositorio)
"""

import argparse
import base64
import datetime
import json
import os
import subprocess
import sys
import tempfile
import time
import urllib.parse

REPO = os.environ.get("RECETARIO_REPO", "jostamht/recetario")
CARPETA = os.environ.get("RECETARIO_CARPETA", "datos").strip("/")
RAMA = os.environ.get("RECETARIO_RAMA", "")
ARCHIVO_RECETAS = "recetas.json"

# Campos que Claude puede escribir en una receta.
CAMPOS = (
    "titulo", "porciones", "tiempo", "tiempo_minutos", "categoria", "dificultad",
    "ingredientes", "ingredientes_clave", "etiquetas", "pasos", "notas", "idioma", "adivinado",
)

# Tipos de platillo. Deben coincidir con CATEGORIAS en app.js.
CATEGORIAS = (
    "Desayunos", "Entradas y botanas", "Sopas y caldos", "Ensaladas", "Platos fuertes",
    "Pastas y arroces", "Guarniciones", "Salsas y aderezos", "Panes y masas", "Postres",
    "Galletas y dulces", "Bebidas", "Conservas", "Otros",
)
DIFICULTADES = ("fácil", "media", "difícil")
# Lo que toda receta lista debería tener para que funcionen los filtros.
CLASIFICACION = ("categoria", "tiempo_minutos", "dificultad", "ingredientes_clave")
ADIVINABLES = ("categoria", "tiempo_minutos", "porciones", "dificultad", "ingredientes_clave", "etiquetas")


class ErrorGitHub(Exception):
    def __init__(self, status, texto):
        super().__init__(f"GitHub {status}: {texto}")
        self.status = status


def ruta(p):
    return f"{CARPETA}/{p}" if CARPETA else p


def url_contenido(p):
    url = f"repos/{REPO}/contents/{urllib.parse.quote(p)}"
    if RAMA:
        url += f"?ref={urllib.parse.quote(RAMA)}"
    return url


def gh(args, entrada=None, crudo=False):
    cmd = ["gh", "api", *args]
    if entrada is not None:
        cmd += ["--input", "-"]
    res = subprocess.run(cmd, input=entrada, capture_output=True)
    if res.returncode != 0:
        texto = (res.stdout or b"").decode("utf-8", "replace") + (res.stderr or b"").decode("utf-8", "replace")
        status = 0
        for codigo in (404, 409, 422, 401, 403):
            if f"HTTP {codigo}" in texto or f'"status":"{codigo}"' in texto:
                status = codigo
                break
        raise ErrorGitHub(status, texto.strip())
    return res.stdout if crudo else json.loads(res.stdout or b"null")


def leer_recetas():
    """Devuelve (datos, sha). Si el archivo no existe, una lista vacía."""
    try:
        meta = gh([url_contenido(ruta(ARCHIVO_RECETAS))])
    except ErrorGitHub as e:
        if e.status == 404:
            return {"version": 1, "recetas": []}, None
        raise
    contenido = meta.get("content")
    if not contenido:  # archivos de más de 1 MB
        contenido = gh([f"repos/{REPO}/git/blobs/{meta['sha']}"])["content"]
    datos = json.loads(base64.b64decode(contenido).decode("utf-8"))
    datos.setdefault("version", 1)
    datos.setdefault("recetas", [])
    return datos, meta["sha"]


def cambiar_recetas(cambio, mensaje):
    """Lee, cambia y guarda recetas.json; reintenta si alguien lo cambió a la vez."""
    for intento in range(5):
        datos, sha = leer_recetas()
        resultado = cambio(datos["recetas"])
        texto = json.dumps(datos, ensure_ascii=False, indent=2) + "\n"
        cuerpo = {"message": mensaje, "content": base64.b64encode(texto.encode("utf-8")).decode("ascii")}
        if sha:
            cuerpo["sha"] = sha
        if RAMA:
            cuerpo["branch"] = RAMA
        try:
            gh(["-X", "PUT", f"repos/{REPO}/contents/{urllib.parse.quote(ruta(ARCHIVO_RECETAS))}"],
               entrada=json.dumps(cuerpo).encode("utf-8"))
            return resultado
        except ErrorGitHub as e:
            if e.status in (409, 422):
                time.sleep(1 + intento)
                continue
            raise
    raise SystemExit("No se pudo guardar recetas.json después de varios intentos.")


def descargar_foto(p, destino):
    datos = gh(["-H", "Accept: application/vnd.github.raw", url_contenido(ruta(p))], crudo=True)
    os.makedirs(os.path.dirname(destino), exist_ok=True)
    with open(destino, "wb") as f:
        f.write(datos)


def cmd_pendientes(args):
    datos, _ = leer_recetas()
    pendientes = [r for r in datos["recetas"] if r.get("estado") != "lista"]
    salida = []
    for r in pendientes:
        fotos = []
        for p in r.get("fotos", []):
            local = os.path.join(args.destino, p)
            if not os.path.exists(local):
                descargar_foto(p, local)
            fotos.append(local)
        salida.append({
            "id": r["id"],
            "titulo": r.get("titulo", ""),
            "nota_mama": r.get("nota_mama", ""),
            "creada": r.get("creada", ""),
            "fotos_locales": fotos,
        })
    print(json.dumps({"pendientes": salida, "total": len(salida)}, ensure_ascii=False, indent=2))


def validar(cambios):
    desconocidos = set(cambios) - set(CAMPOS) - {"estado"}
    if desconocidos:
        raise SystemExit(f"Campos desconocidos: {', '.join(sorted(desconocidos))}. Permitidos: {', '.join(CAMPOS)}")
    for i in cambios.get("ingredientes", []):
        if not isinstance(i, dict) or "ingrediente" not in i:
            raise SystemExit('Cada ingrediente debe ser un objeto con "ingrediente" (y "cantidad", "grupo" opcionales).')
    if not all(isinstance(p, str) for p in cambios.get("pasos", [])):
        raise SystemExit('"pasos" debe ser una lista de textos.')
    if "categoria" in cambios and cambios["categoria"] not in CATEGORIAS:
        raise SystemExit(f'"categoria" debe ser una de: {", ".join(CATEGORIAS)}')
    if "dificultad" in cambios and cambios["dificultad"] not in DIFICULTADES:
        raise SystemExit(f'"dificultad" debe ser una de: {", ".join(DIFICULTADES)}')
    if "tiempo_minutos" in cambios and not (isinstance(cambios["tiempo_minutos"], int) and cambios["tiempo_minutos"] > 0):
        raise SystemExit('"tiempo_minutos" debe ser un número entero de minutos (ej. 45).')
    for campo in ("ingredientes_clave", "etiquetas", "adivinado"):
        valor = cambios.get(campo, [])
        if not (isinstance(valor, list) and all(isinstance(x, str) and x.strip() for x in valor)):
            raise SystemExit(f'"{campo}" debe ser una lista de textos.')
    for campo in ("ingredientes_clave", "etiquetas"):
        if campo in cambios:
            cambios[campo] = [x.strip().lower() for x in cambios[campo]]
    otros = set(cambios.get("adivinado", [])) - set(ADIVINABLES)
    if otros:
        raise SystemExit(f'"adivinado" solo puede incluir: {", ".join(ADIVINABLES)}')


def cmd_guardar(args):
    with open(args.archivo, encoding="utf-8") as f:
        cambios = json.load(f)
    validar(cambios)
    cambios.setdefault("estado", "lista")
    ahora = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")

    def cambio(recetas):
        for r in recetas:
            if r["id"] == args.id:
                r.update(cambios)
                r["actualizada"] = ahora
                return r
        raise SystemExit(f"No existe la receta {args.id}")

    titulo = cambios.get("titulo") or args.id
    r = cambiar_recetas(cambio, f"Receta pasada a texto: {titulo}")
    print(json.dumps(r, ensure_ascii=False, indent=2))


def cmd_incompletas(_args):
    datos, _ = leer_recetas()
    salida = []
    for r in datos["recetas"]:
        if r.get("estado") != "lista":
            continue
        faltan = [c for c in CLASIFICACION if not r.get(c)]
        if faltan:
            salida.append({"id": r["id"], "titulo": r.get("titulo", ""), "faltan": faltan, "receta": r})
    print(json.dumps({"incompletas": salida, "total": len(salida)}, ensure_ascii=False, indent=2))


def cmd_ver(args):
    datos, _ = leer_recetas()
    for r in datos["recetas"]:
        if r["id"] == args.id:
            print(json.dumps(r, ensure_ascii=False, indent=2))
            return
    raise SystemExit(f"No existe la receta {args.id}")


def cmd_listar(_args):
    datos, _ = leer_recetas()
    for r in datos["recetas"]:
        print(f"{r['id']}  [{r.get('estado', 'pendiente'):9}]  {r.get('titulo') or '(sin nombre)'}")


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("pendientes")
    a.add_argument("--destino", default=os.path.join(tempfile.gettempdir(), "recetario"))
    a.set_defaults(fn=cmd_pendientes)
    a = sub.add_parser("guardar")
    a.add_argument("id")
    a.add_argument("archivo")
    a.set_defaults(fn=cmd_guardar)
    a = sub.add_parser("ver")
    a.add_argument("id")
    a.set_defaults(fn=cmd_ver)
    sub.add_parser("listar").set_defaults(fn=cmd_listar)
    sub.add_parser("incompletas").set_defaults(fn=cmd_incompletas)
    args = p.parse_args()
    try:
        args.fn(args)
    except ErrorGitHub as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()
