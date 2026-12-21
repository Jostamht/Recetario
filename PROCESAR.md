# Cómo procesar las recetas pendientes (instrucciones para Claude)

Mamá toma fotos de su libro de recetas en la app. Cada receta se guarda con
estado `pendiente` en `datos/recetas.json`, y sus fotos en `datos/fotos/<id>/`.
Tu trabajo es leer las fotos y escribir el texto de cada receta.

Todo se hace con `scripts/recetario.py`, que lee y escribe directamente en la
rama principal de `jostamht/recetario` a través de `gh api`. No hace falta
hacer commits ni PRs para procesar recetas: cada guardado es un commit en
`main`, igual que los que hace la app.

## Pasos

1. Ver las pendientes y bajar sus fotos:

   ```bash
   python3 scripts/recetario.py pendientes --destino /tmp/recetario
   ```

   Imprime cada receta pendiente con `id`, `titulo` (si mamá le puso uno),
   `nota_mama` (una nota opcional de ella) y `fotos_locales`.

2. Para cada receta, mira **todas** sus fotos con la herramienta Read (en orden:
   la foto 1 es la primera página). Lee también `nota_mama`.

3. Escribe un archivo JSON con el texto de la receta, por ejemplo
   `/tmp/recetario/<id>.json`:

   ```json
   {
     "titulo": "Pastel de elote",
     "porciones": "8 porciones",
     "tiempo": "1 hora",
     "tiempo_minutos": 60,
     "categoria": "Postres",
     "dificultad": "fácil",
     "ingredientes_clave": ["elote", "leche condensada"],
     "etiquetas": ["horno"],
     "adivinado": ["tiempo_minutos", "dificultad"],
     "idioma": "es",
     "ingredientes": [
       { "cantidad": "5", "ingrediente": "elotes tiernos, desgranados" },
       { "cantidad": "1 lata", "ingrediente": "leche condensada" },
       { "cantidad": "", "ingrediente": "mantequilla para el molde" },
       { "grupo": "Para el betún", "cantidad": "200 g", "ingrediente": "queso crema" }
     ],
     "pasos": [
       "Precalentar el horno a 180 °C.",
       "Licuar los elotes con la leche condensada..."
     ],
     "notas": "Mamá anotó al margen: queda mejor con elote blanco."
   }
   ```

4. Guárdala (esto la marca como `lista`):

   ```bash
   python3 scripts/recetario.py guardar <id> /tmp/recetario/<id>.json
   ```

5. Corre también `incompletas` y completa las que salgan (ver abajo).

6. Al terminar, dile a Pablo cuántas recetas procesaste y sus títulos, y
   menciona cualquier cosa que no pudiste leer bien.

## Reglas para transcribir

- **No traduzcas.** Deja la receta en el idioma original de la página, con las
  palabras de mamá o del libro. `idioma` es el código del idioma (`es`, `en`...).
- **Cantidades tal como están escritas** ("1 taza", "½ kg", "al gusto"). La
  cantidad va en `cantidad` y el resto (ingrediente y su preparación) en
  `ingrediente`. Si no hay cantidad, deja `cantidad` vacío.
- Si la receta tiene secciones de ingredientes ("Para la masa", "Para el
  relleno"), pon el nombre de la sección en `grupo` de cada ingrediente de esa
  sección.
- Un paso por elemento de `pasos`, sin numerarlos (la app los numera). Si el
  libro tiene un solo párrafo, divídelo en pasos naturales sin cambiar el texto.
- Si mamá no le puso nombre, usa el título de la página. Si no hay título,
  inventa uno corto y descriptivo y dilo en `notas`.
- Anotaciones a mano, consejos o variaciones van en `notas`.
- `tiempo` es el texto tal como viene en el libro (si viene); omítelo si no.

## Clasificación (siempre, aunque el libro no lo diga)

La app filtra por tipo, tiempo, dificultad e ingredientes, así que **toda receta
lista debe llevar estos campos**. Si el libro los dice, úsalos; si no,
**adivínalos** con criterio de cocina y anota el nombre del campo en
`adivinado`. La app les pone "aprox." para que mamá sepa que no venían en el
libro.

- `categoria`: exactamente una de: Desayunos, Entradas y botanas, Sopas y
  caldos, Ensaladas, Platos fuertes, Pastas y arroces, Guarniciones, Salsas y
  aderezos, Panes y masas, Postres, Galletas y dulces, Bebidas, Conservas, Otros.
- `tiempo_minutos`: tiempo total en minutos, entero (preparación + cocción +
  horno; sin contar reposos de toda la noche, que van en `etiquetas` como
  "se prepara un día antes"). Redondea a 5 o 10 minutos.
- `dificultad`: `fácil`, `media` o `difícil`.
- `porciones`: si no viene, estímalo ("6 porciones") y márcalo como adivinado.
- `ingredientes_clave`: 1 a 4 ingredientes principales, **en español, en
  minúsculas y en singular genérico** ("pollo", "chocolate", "chile poblano",
  "manzana"), aunque la receta esté en otro idioma. Sin básicos como sal,
  agua, aceite, azúcar o harina, salvo que sean el protagonista. Usa los mismos
  nombres que ya existan en otras recetas (revisa con `listar`/`ver`) para que
  el filtro las junte.
- `etiquetas`: 0 a 4, en español y minúsculas, solo si aportan: "navidad",
  "vegetariana", "sin horno", "para llevar", "se prepara un día antes",
  "de la abuela"... Reutiliza las que ya existan.
- `adivinado`: lista de los campos de arriba que tú estimaste. No pongas campos
  que vienen en el libro.

### Completar recetas viejas

Si hay recetas listas sin clasificación (por ejemplo, de antes de que existieran
estos campos):

```bash
python3 scripts/recetario.py incompletas
```

Para cada una, escribe un JSON solo con los campos que faltan (y `adivinado`) y
guárdalo con `guardar`. No hace falta volver a leer las fotos si el texto ya
está.
- Si una foto no se puede leer (borrosa, cortada), transcribe lo que puedas,
  explica qué falta en `notas`, y guarda con `"estado": "pendiente"` en el JSON
  para que siga pendiente. Avísale a Pablo.
- Si las fotos de una receta son en realidad dos recetas distintas, transcribe
  la principal y avísale a Pablo.
- No cambies `id`, `fotos`, `creada` ni `nota_mama` (el script no lo permite).

## Otros comandos

```bash
python3 scripts/recetario.py listar        # todas las recetas con su estado
python3 scripts/recetario.py incompletas   # listas, pero sin clasificación
python3 scripts/recetario.py ver <id>      # una receta completa
```
