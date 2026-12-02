# Persistencia y modelo de documento (`src/store/persistence.ts`, `autosave.ts`)

> Doc interno de SCORMEditor. Índice en `CLAUDE.md`.

## Un único concepto de «guardado»: el archivo de proyecto `.scormproj`
Hay **un solo documento**: un archivo `.scormproj` (constante `PROJECT_EXT`) que es un
**ZIP** con `course.json` + `assets/` dentro (`buildProjectBlob()`,
`compression: 'STORE'` para reempaquetar casi instantáneo; los media ya vienen
comprimidos). Modelo mental tipo `.docx`/`.fig`/`.sb3`: «editar → Sin guardar → Ctrl+S →
Guardado». (Se descartó el modelo anterior de archivo/carpeta JSON + varios estados de
guardado: confundía.)

- **Abrir** (`openProject` con File System Access; `openProjectFromFile` como fallback):
  `loadProjectFromBlob()` lee el ZIP, exige `course.json` (si falta, error), llama a
  `importJson` (parsea+migra+valida) y vuelca el resto de entradas a `AssetMap` por su
  `entry.name` (las claves ya incluyen `assets/`).
- **Abrir desde ZIP SCORM** (misma decisión que eXeLearning con su `content.xml`):
  `loadProjectFromBlob` acepta también un **paquete SCORM exportado** (detectado por
  `data/course.json`); los pickers admiten `.zip`. Del paquete solo se importan los
  assets **referenciados** por el curso (`collectAssetPaths`) — en el ZIP conviven con la
  carcasa (`assets/css`, `assets/js`) que no debe entrar como asset.
  **Invariante: el ZIP SCORM se importa, nunca se vincula** (`projectHandle = null`,
  sin `linkedFileName`, `dirty: true`): si se guardara encima, el paquete perdería
  manifiesto y carcasa y dejaría de ser SCORM. El primer Ctrl+S pide destino
  `.scormproj`.
- **MIME por extensión al abrir**: JSZip devuelve los blobs de las entradas **sin tipo**,
  y los object URLs de la vista previa (`StudentPreview`, `useObjectUrl`, `ImageFigureNode`)
  heredan ese vacío. PNG/JPEG sobreviven porque el navegador los detecta por contenido,
  pero **SVG y VTT no** (un `<img>` con SVG sin `image/svg+xml` no se pinta), y un PDF sin
  `application/pdf` se descarga en vez de abrirse.
  `typedBlob()` (autosave.ts, mapa `MIME_BY_EXT`) reenvuelve cada blob con el MIME de su
  extensión al importar; extensión desconocida → blob tal cual. Subir con `FileButton` no
  lo necesita (el `File` trae tipo del SO), pero el ciclo guardar→reabrir lo perdía.
- **Guardar** (`saveProject` / Ctrl+S / clic en el indicador): construye el blob y, si
  hay `projectHandle`, reescribe el mismo archivo; si no, abre `showSaveFilePicker`
  (sugerido `<courseId>.scormproj`) y lo vincula. `saveProjectAs()` fuerza destino nuevo
  (`projectHandle = null`) — en modo nube, esto DESVINCULA el curso de la nube (pasa a
  modo local desde ese momento); el botón del menú Archivo en ese modo se llama «Guardar
  copia local…» y pasa antes por un `confirmDialog` (`Toolbar.tsx::onSaveLocalCopy`) que
  avisa del cambio — fácil de confundir con «Descargar copia» (las dos dicen «copia»),
  así que el aviso explícito evita desvincularse sin querer.
- **Descargar copia** (`downloadProjectCopy`, menú Archivo): construye el mismo blob
  pero lo descarga con un `<a download>` normal, sin pasar por `showSaveFilePicker`. A
  diferencia de Guardar/Guardar como…, **no vincula** el proyecto a ningún archivo ni
  cambia su modo — sirve para sacar una copia de seguridad puntual de un proyecto «solo
  en este navegador» (o de uno ya vinculado/en la nube) sin alterar dónde vive.
- **Guardado manual, no automático al disco.** El archivo solo se escribe cuando el
  usuario guarda. Diálogos rotulados «Proyecto SCORMEditor».

> La invariante de que las claves `assets/…` del ZIP coincidan literalmente con las rutas
> del `course.json` la comparte el GPT generador (ver `ingesta-gpt.md`).

### Curso demo por defecto (`src/schema/sample-course.ts`)
`sampleCourse` (el curso con el que arranca el editor sin nada que retomar, y que carga
«Nuevo (demo)») es el proyecto de referencia exhaustivo: ejercita los **10 tipos de
pantalla** y las **29 interacciones**, autorreferencial a propósito (no trata de ningún
tema ajeno: cada pantalla demuestra en vivo el tipo de pantalla o de interacción del que
habla). Test final, glosario y bibliografía también son de ejemplo. Sus imágenes son SVG
sencillos incrustados como `data:image/svg+xml;base64,…` directamente en `src`/`config`
(sin `assets/`, porque este curso no tiene ZIP ni `AssetMap` detrás — funciona igual en
Vista estudiante y en el SCORM exportado, ver «MIME por extensión» más abajo para por qué
esto no aplica a imágenes en línea del texto, que si necesitan `assets/` o `http(s)`).
El aviso SKELETON de su informe es intencionado (la pantalla «Pendiente de desarrollo» se
explica a sí misma).

**Convención**: al añadir un tipo de pantalla o de interacción nuevo, actualizar también
este curso. Se genera con un script (validado contra `parseCourse`/`validateCourse`
reales antes de serializar) en vez de escribirse el TypeScript a mano completo — más
robusto que un `.scormproj` aparte porque cualquier cambio de esquema que lo rompa se ve
en el propio `tsc -b` del build, no hay que acordarse de regenerarlo por separado. (Existió
una versión anterior como `.scormproj` en `docs/internals/`: se retiró en favor de esta,
que al vivir en el propio arranque de la app es la que de verdad se ve —y por tanto se
nota si queda desactualizada— y además tipa en compilación.)

### Paquete de pantallas reutilizables (`.scormscreen`, `src/store/screenPackage.ts`)
Para llevar material de un curso a otro sin abrir dos proyectos: ZIP con `screens.json`
(`format: 'scormeditor-screens'`, `schema_version`, `screens[]`, `glossary[]`) + los
`assets/…` que esas pantallas referencian (`collectAssetPaths`, mismas rutas literales que
en el `.scormproj`). **No cambia el formato del proyecto**: es un documento aparte.
- **Exportar** (`ExportScreensModal`, botón de descarga en la cabecera del
  `ScreenEditor`): checklist de todas las pantallas por contenedor (`screenContainers`), la
  abierta premarcada. Viajan tal cual (narración `audio_src` y sus huellas incluidas, marca
  de revisión incluida) más los términos del glosario de origen que aparecen como palabra
  completa en su texto (sin acentos ni mayúsculas) — el glosario es de curso, no de
  pantalla, y sin esto la pantalla llegaría «hablando» de términos que el destino no define.
- **Importar** (tarjeta «Importar pantallas…» del grupo «Reutilizar» de `AddScreenModal`):
  inserta todas las pantallas del paquete, en su orden, donde iría la receta (punto de
  inserción o al final del contenedor), en un solo paso de historial
  (`courseStore.insertScreens`), con **ids nuevos** de pantalla e interacción (importar dos
  veces no duplica ids ni choca con la huella de `suspend_data`). Las pantallas se envuelven
  en un curso mínimo y pasan por `migrate()` + `safeParseCourse`, así que un paquete de un
  esquema antiguo se lee igual que un proyecto antiguo.
- **Colisión de assets**: misma ruta y mismos bytes → se reutiliza el del destino; misma
  ruta con contenido distinto → el del paquete entra con sufijo aleatorio y se reescriben
  sus referencias en las pantallas importadas. Nunca se pisa un binario del curso de destino
  (las rutas nacen de ids locales, p. ej. `assets/img/<itemId>-img.png`, y pueden repetirse
  entre cursos).
- **Glosario al importar**: solo se añaden los términos que el destino aún no tiene (misma
  normalización); si se añade alguno, un aviso lo dice.

### Ciclo de vida de los assets (limpieza / peso)
El `AssetMap` del store puede acumular **huérfanos**: `addAsset` indexa por ruta, así que
reemplazar en el mismo hueco con **otra extensión**, cambiar el **tipo** de recurso o
**borrar** una pantalla deja el binario anterior sin referencia. Dos capas de defensa:

1. **Borrado explícito con aviso** (`removeAsset` en el store; irreversible, **no** entra
   en el historial). Lo disparan, tras `confirmDialog`:
   - **Sustituir un recurso** (`FileButton` con `currentPath`): avisa antes de subir y
     borra el binario anterior si su ruta cambia (misma ruta = ya se sobrescribió). Se
     pasa `currentPath` en imagen/vídeo/audio, póster, VTT y audio de locución.
   - **Tipo «Sin recurso»** (`changeKind` en `ScreenEditor`): borra `src`/`poster`/tracks
     asociados y pone `kind:'none'`, previo aviso.

   **Guarda anti-borrado de assets compartidos**: `removeAsset` **no** elimina el binario
   si alguna pantalla del curso aún lo referencia (`isAssetReferenced` en
   `schema/assetRefs.ts`, mismo recorrido profundo que `collectAssetPaths`). Un mismo
   archivo puede reutilizarse en varias diapositivas (p. ej. al **duplicar** una
   pantalla, la copia hereda la misma ruta de asset), así que borrarlo desde una rompería
   las demás. Por eso los llamantes **actualizan primero la referencia** (quitan/
   sustituyen la ruta en el curso) y llaman a `removeAsset` **después**: si queda algún
   uso, el binario se conserva; si era el último, se borra.
2. **Red de seguridad en el export**: `buildScormZip` empaqueta **solo lo referenciado**
   (`collectAssetPaths(course)` en `schema/assetRefs.ts` —reexportado desde
   `exportScorm`—, recorrido profundo recogiendo strings `assets/…`). Cubre los huérfanos
   que no pasaron por (1) (p. ej. pantalla borrada o cambio a otro tipo de media). → El
   ZIP entregado **nunca** lleva basura.

**Purga manual de huérfanos** (peso del `.scormproj`): el guardado (autosave a IndexedDB
y `buildProjectBlob` del `.scormproj`) persiste **todos** los assets, incluidos los
huérfanos (borrar una pantalla **no** borra su binario, para no chocar con
deshacer/rehacer). Para controlar el tamaño hay una acción explícita en **menú Archivo →
«Borrar recursos huérfanos (N)»** (`pruneOrphanAssets` en el store; usa
`orphanAssetPaths(course, assets)`): solo se muestra si N>0, con aviso de que es
irreversible. Es deliberada (no automática) precisamente porque `removeAsset`/purga
**no** entran en el historial. El contador N se recalcula por render en la Toolbar
(`useMemo` sobre `course`+`assets`).

Al **subir imágenes** se optimizan antes de guardar (`optimizeImage` en `FileButton`):
lado máx. 1600 px, recompresión (PNG opaco→JPEG q0.85, PNG con alfa se mantiene, SVG/GIF
intactos); solo se usa el resultado si pesa menos, y se avisa «Imagen reducida de X a Y».

**Aviso de peso** (`media/sizeWarning.ts`, `confirmMediaSize`): si una imagen sigue pesando
más de **1 MB tras optimizar**, o un vídeo subido más de **5 MB**, se pide confirmación
(«Usar igualmente» / «Cancelar») antes de guardarlo. Solo avisa, no bloquea. Aplica a
`FileButton` (imagen y vídeo) y a las imágenes de `RichTextArea` e `ImageFigureNode`;
el audio no se comprueba.

## Recuperación automática (IndexedDB) — invisible, NO es «el guardado»
Copia interna continua en IndexedDB (`DB_NAME = 'scormeditor'`, store `kv`, clave
`project`) con `{ course, assets, dirty }` vía structured clone; debounce 800 ms
(`scheduleSave`/`doSave`). Solo evita perder trabajo si se cierra sin guardar; **nunca se
presenta como «guardado»** (ese es siempre el `.scormproj`). El flag `dirty` se persiste
para que, tras recargar, el indicador diga la verdad. `initAutoSave()` (una vez desde
`App.tsx`) restaura esa copia, re-vincula el `projectHandle` y se suscribe a cambios de
`course`/`assets` → marca `projectDirty` y agenda recuperación.

**También recuerda dónde estaba el autor** (`selectedScreenId`/`activeTab`, mismo objeto
de IndexedDB): sin esto, F5 siempre volvía a la primera pantalla del curso en la pestaña
Editor, sin importar en qué diapositiva o pestaña (Vista estudiante incluida) estuviera el
autor. Un cambio de navegación (sin tocar `course`/`assets`) agenda igual la recuperación
(`scheduleSave`) pero **no** marca `projectDirty` — moverse por el árbol no es editar, y
el indicador «Guardado»/«Sin guardar» no debe mentir por eso. Al restaurar, el id se valida
contra el curso ya migrado (`allScreens`, más los sintéticos `__final__`/`__glossary__`/
`__bibliography__`): uno de una pantalla borrada mientras tanto se ignora y queda el
default de `hydrate()` (primera pantalla), en vez de dejar el editor sin selección.

**Sin coordinación entre pestañas**: la clave `project` de IndexedDB es única por origen,
así que abrir el mismo proyecto en dos pestañas del mismo navegador hace que cada una
autoguarde su propia copia en memoria sobre la misma clave — la última en escribir gana,
aunque sea la más vieja (p. ej. subiste una imagen en una pestaña, la otra sigue sin
saberlo y su próximo autoguardado la borra sin avisar). `src/store/tabSync.ts`
(`initTabSync`, llamado desde `App.tsx`) solo **avisa** de esto: cada pestaña emite un
«ping» propio por `BroadcastChannel('scormeditor-tabs')` cada 4s; si se oye el ping de
otro id, se muestra una banda ámbar (`.ed-tabs-banner`) pidiendo cerrar la pestaña
sobrante. No bloquea nada (a diferencia del `.ed-lock-banner` de la nube, ver
`nube-sincronizacion.md`) — es responsabilidad del usuario cerrar la sobrante. El aviso
expira solo (heartbeat con `STALE_MS`) si la otra pestaña se cierra, sin depender de un
evento de cierre fiable.

## Pantalla de bienvenida (`WelcomeGate`) — sin nada que retomar, o proyecto cerrado
Por defecto el store arranca con `sampleCourse` (la demo) sin vincular a nada. Si
`initAutoSave()` no encuentra copia en IndexedDB, ese estado por defecto se queda tal
cual — y sin `WelcomeGate` el usuario vería la demo cargada en silencio sin haberlo
decidido. `WelcomeGate` (`src/components/WelcomeGate.tsx`) es un overlay a pantalla
completa montado en `App.tsx` que se muestra cuando `autosaveReady` (a `true` en el
`finally` de `initAutoSave()`, para no parpadear mientras IndexedDB responde) y, además,
**cualquiera** de estos dos casos:
1. **Nada que retomar** (`!linkedFileName && !projectDirty && !cloudDocumentId`) y el
   usuario no la ha descartado ya. Elegir cualquier opción la descarta **para siempre**
   vía `localStorage` (`ed:startGateDismissed`, mismo patrón que `WelcomeTip` en
   `GuidedTour.tsx`): es una pantalla de primer arranque, no un aviso recurrente en cada
   recarga sin cambios.
2. **`projectClosed`** (store, ver abajo): reaparece **siempre**, sin depender del
   descarte de `localStorage` — cerrar es una acción explícita del usuario, no algo que
   deba dejar de avisar tras la primera vez. Se limpia sola en cuanto se abre o crea
   cualquier proyecto, porque `resetEmpty`/`resetSample`/`importJson` ponen
   `projectClosed: false`.

Ofrece: Empezar en blanco (`resetEmpty`), Ver la demo (con `projectClosed` no hay ninguna
demo cargada de fondo — `closeProject()` deja un curso vacío neutro, así que este botón
llama a `resetSample()` de verdad en vez de solo cerrar el overlay; en el caso 1 la demo
ya es el curso activo, así que solo descarta), Abrir un archivo
(`openProject`/`openProjectFromFile`, mismo flujo que «Archivo → Abrir») y, si
`isCloudConfigured()`, Abrir de la nube (`setSettingsModal('cloud')`, reutiliza
`CloudModal` tal cual).

## Cerrar proyecto
Menú **«Archivo ▾» → Cerrar proyecto** (`Toolbar.tsx`, `onCloseProject`) deja el editor
sin ningún proyecto abierto: desvincula archivo local y documento-nube y muestra
`WelcomeGate` (caso `projectClosed` de arriba). Si hay cambios sin guardar
(`projectDirty`), antes pregunta con un confirm de **tres botones**
(`confirmDialogTri`, `src/store/confirm.ts` — extiende el `confirmDialog` de dos botones
sin romper sus ~10 usos existentes, que siguen viendo `Promise<boolean>`): «Guardar y
cerrar» / «Descartar y cerrar» (rojo: `thirdDanger`; sin esa opción el tercer botón sale
neutro, como Cancelar) / «Cancelar» (la etiqueta de guardar cambia a «Subir y
cerrar» en modo nube). Si el usuario guarda pero el guardado no llega a completarse
(p. ej. cancela el selector de archivo o deniega el permiso nativo), `onCloseProject`
comprueba `projectDirty` tras el intento y **no cierra** — evita perder cambios por un
guardado fallido silencioso.

El cierre en sí es `closeProject()` (`courseStore.ts`): dado que no hay un estado
«vacío de verdad» distinto del curso demo, deja un curso neutro con una portada
(misma forma que `resetEmpty`) y marca `projectDirty: false` / `projectClosed: true`.
`closeCurrentProject()` (`autosave.ts`) añade alrededor: suelta el vínculo a archivo
local (`clearLocalLink`) y a nube (`setCloudLink(null, null, null)`), llama a
`closeProject()` y persiste el resultado en IndexedDB de inmediato — así una recarga
(F5) tras cerrar vuelve a mostrar la pantalla «sin proyecto», en vez de reabrir en
silencio el proyecto anterior o dejar un curso vacío marcado como sucio.
`projectClosed` viaja en el mismo objeto de IndexedDB que el resto del autoguardado
(`persistToIndexedDb`/`initAutoSave`), junto a `selectedScreenId`/`activeTab`.

## Permisos del File System Access — transparentes (sin botón «Reconectar»)
Los permisos del handle no sobreviven a un reload. **No** hay botón de reconectar: al
**Guardar**, `ensurePermission(handle, true)` re-pide permiso en ese momento; si el
usuario lo deniega/cancela, el documento sigue «Sin guardar». Sin File System Access
(Firefox/Safari), abrir usa `<input file>` y guardar descarga el blob (`downloadBlob`).

## Estado en el store y UI
`courseStore`: `activeTab`, `linkedFileName`, `projectDirty` + `setProjectDirty`,
`setLinked(name)`, `projectClosed` + `setProjectClosed`/`closeProject` (ver «Cerrar
proyecto» arriba). La toolbar (`Toolbar.tsx`) muestra **un único indicador**
`.ed-docstate` (`✓ Guardado · archivo` / `● Sin guardar`) que es un botón = guardar; un
menú **«Archivo ▾»** (`.ed-menu`) agrupa, en este orden: nube (Abrir desde la nube… /
Subir a la nube…, si `isCloudConfigured()`) / Abrir proyecto… / Nuevo (vacío) / Nuevo
(demo) / Guardar / Guardar como… / Borrar recursos huérfanos / Exportar SCORM ZIP /
Exportar a eXeLearning; «Cerrar proyecto» va siempre al final, con separador y en rojo
(`.ed-menu-danger`) — es la única acción destructiva del menú.
