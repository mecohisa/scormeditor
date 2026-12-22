# Narración, transcripción y TTS

> Doc interno de SCORMEditor. Índice en `CLAUDE.md`.

## Transcripción (`screen.transcript`)
Texto autorado (por el GPT o a mano) que es la **alternativa textual** de la pantalla y
la **base de la narración**. En el runtime se muestra como **botón fuera del contenido**
(`toggleTranscript` en `app.js`), nunca duplicado dentro del cuerpo. No se genera solo:
lo que no esté en `transcript` no aparece ahí (regla de contenido del GPT).

### Regenerar desde el contenido
`buildTranscript(screen)` (`src/tts/buildTranscript.ts`) reconstruye la transcripción
anteponiendo SIEMPRE el **título de la pantalla** (primera frase, como anunciaría un
narrador real) y a partir de `student_text` (markdown ligero → texto plano: quita
`**`/`*`/enlaces, aplana listas, y sustituye los fences `:::` por la **etiqueta hablada**
del callout — mismas etiquetas que `renderer.js`, mantener en sync). El título es lo único
que garantiza que una portada de módulo/unidad (solo título, sin `student_text`) tenga
algo que narrar en vez de quedar muda — antes se omitía del todo y `buildTranscript` podía
devolver vacío para esas pantallas, sin que ni siquiera apareciesen como «pendientes» en
Validación.

El resto depende de si la interacción es **informativa** (`INFORMATIVE`, exportado por
`buildTranscript.ts`: `accordion`/`tabs`/`flip_cards`/`timeline`/`image_cards`/
`flashcards`/`before_after`/`case_practice`/`scenario_decision`) o **evaluable** (cualquier
otro tipo — `single_choice`, `fill_blanks`, `hotspots`, crucigrama…):
- **Evaluable**: solo entra el **enunciado** (`prompt`), nunca opciones, pasos a ordenar,
  zonas, respuestas ni feedback — narrar eso en voz alta sería «caos auditivo» (listas
  largas sin la pausa/interacción real del alumno) y en varios casos desvelaría
  literalmente la respuesta. El enunciado por sí solo evita que la pantalla quede muda.
- **Informativa**: entra su contenido completo, con dos sub-familias:
  - *Revelable* (`REVEALABLE_TYPES`: `accordion`/`tabs`/`flip_cards`/`timeline`/
    `image_cards`/`flashcards`) OCULTA el CUERPO de cada ítem tras un gesto de revelado
    (desplegar/pestañear/girar/abrir): ese cuerpo NO entra en la transcripción general
    —leerlo antes de que el alumno lo despliegue chafaría el propio mecanismo de
    descubrimiento— y se narra por ítem con audio propio (ver «Narración por ítem» más
    abajo). El TÍTULO/etiqueta de cada ítem, en cambio, es visible SIN clicar (cabecera,
    pestaña, anverso de la tarjeta…), así que **sí** entra en la transcripción general
    junto al `prompt`: funciona como un índice hablado de lo que hay para explorar, sin
    desvelar el contenido.
  - *No revelable* no oculta nada tras un gesto, así que entra entera sin esperar: 
    `before_after` (etiqueta + alt de cada cara), `case_practice` (solo el `prompt`: la
    rúbrica de autoevaluación va plegada y el alumno la abre cuando ya ha pensado su
    respuesta, así que leerla antes de desplegarla no tiene sentido — ni se narra ni entra
    en la transcripción; sí cuenta en la duración estimada) y
    `scenario_decision` (la situación inicial, que es contexto, no una opción a adivinar;
    las opciones y su feedback sí quedan fuera, como cualquier evaluable).

`hotspots` es evaluable (solo su `prompt` entra en la transcripción general) pero tiene
además su **propio** mecanismo de audio por zona — ver «Narración por ítem» — sin estar en
`REVEALABLE_TYPES`: sus zonas no deben aparecer en el índice hablado (sería leer las
opciones de la pregunta antes de que el alumno las pulse).

Botón «↻ Regenerar transcripción desde el contenido» en `ScreenEditor`
(`onRebuildTranscript`): si hay transcripción distinta pide confirmación de sobrescritura;
si la pantalla tiene `audio_src`, tras regenerar avisa de que **el audio ya no se
corresponde** y ofrece regenerarlo con TTS en el momento (o mantenerlo, dejando un aviso).

Además, al **editar el contenido** de una pantalla que ya tiene `audio_src` (texto del
estudiante, una interacción informativa — `INFORMATIVE` exportado por
`buildTranscript.ts` — o la propia transcripción a mano), salta un aviso informativo
(modal `hideCancel`) de que los cambios no se aplican al audio hasta regenerar
transcripción y audio (al editar la transcripción, solo el audio). Es **único por
pantalla y sesión** (`audioStaleWarned`, `Set` a nivel de módulo en `ScreenEditor`, se
pierde al recargar) y se re-arma al regenerar el audio con TTS — es un aviso puntual en
el momento de editar, no un estado que quede marcado en ningún sitio: ver «Desactualizado»
más abajo para el indicador persistente.

En cursos **narrados**, la validación señala el trabajo pendiente por pantalla:
`NARR_NO_TRANSCRIPT` (aviso), `NARR_NO_AUDIO` (info, lista de «pendientes de narrar») y
`NARR_ITEM_NO_AUDIO` (info, mismo criterio pero por ítem de una interacción revelable).
**Pantallas fuera de la narración automática** (`buildTranscript.ts`), en «Rellenar
transcripciones» (incluso con forzar), «Generar audios» en bloque, los contadores del
panel y los avisos `NARR_*`; los botones de la propia pantalla siguen funcionando:
- `skipsScreenNarration`: vídeo con voz propia (`hasOwnVoiceVideo`: `video_file`/
  `video_youtube` con `has_voice`, como el vídeo demo de «Instrucciones de uso» — su
  `transcript` es la del vídeo y una locución encima sonaría a la vez) **o** casilla «Sin
  transcripción para el alumno» (`transcript_hidden`).
- `skipsItemNarration`: solo `transcript_hidden` — el autor ha sacado la pantalla entera
  de la narración, incluidos los audios por ítem; un vídeo con voz no impide narrar los
  ítems de su interacción.
«Narrado» lo decide el ajuste **«Curso narrado»** de Ajustes → Narración
(`course.narration.mode`: `auto` = si alguna pantalla tiene `audio_src` | `on` | `off`;
se guarda en el proyecto, no en localStorage; helper compartido `isNarrated()` en
`validators.ts`, que solo mira `audio_src` de pantalla). Detalle en `informes-validacion.md`.

### Desactualizado (`transcript_content_hash`/`audio_transcript_hash`)
El aviso puntual de arriba se pierde al recargar y no deja rastro. Para que quede algo
persistente que sobreviva a cerrar el editor, cada `Screen` guarda dos huellas
**internas del editor** (metadato de caché, no autorado — el GPT nunca las redacta,
quedan `undefined` si faltan y eso es normal en proyectos/pantallas de antes de este
mecanismo):
- `transcript_content_hash`: huella (`contentHash`, FNV-1a 32 bits — no criptográfica,
  solo para detectar cambios) de `buildTranscript(screen)` en el momento de escribir o
  regenerar `transcript` por última vez.
- `audio_transcript_hash`: huella de `transcript` en el momento de generar `audio_src`
  por última vez (TTS o subida manual).

`updateScreen()` (`courseStore.ts`) las resella automáticamente cada vez que `transcript`
o `audio_src` cambian — es el único punto de escritura de Screen, así que no hace falta
tocar nada más al añadir una vía nueva de editarlos. Si el contenido (`student_text`,
interacción) cambia SIN tocar `transcript`, o `transcript` cambia SIN regenerar
`audio_src`, la huella guardada deja de coincidir con la que se recalcularía ahora:
**desactualizado**. Sin huella sellada (nunca se guardó desde el editor) nunca se marca
como desactualizado — no hay con qué comparar, así que se asume al día por defecto en vez
de avisar en falso sobre contenido de fuera del editor (GPT, proyectos antiguos).

- **Validadores** (solo en cursos narrados, igual que el resto de la familia `NARR_*`):
  `NARR_TRANSCRIPT_STALE` (info) y `NARR_AUDIO_STALE` (info).
- **`ScreenEditor`**: aviso `.ed-hint-warn` junto a la transcripción/al audio cuando esa
  pantalla concreta está desactualizada, señalando el botón «Regenerar» que ya existía.
- **`listNarratable()`** (`tts.ts`) expone `staleTranscript`/`staleAudio` por pantalla;
  `TtsPanel` los cuenta junto al resto de estadísticas.
- **Regenerar en bloque**: `fillMissingTranscripts(force?)` (store) hace dos cosas bajo un
  único snapshot/deshacer — rellena las transcripciones **vacías** (como antes) Y
  **regenera** las que están desactualizadas (nunca una transcripción al día, ni una sin
  huella sellada: no hay con qué comparar, así que no se toca). Devuelve `{filled,
  refreshed}`. El audio no tiene un botón «solo desactualizados» propio: la casilla
  existente «Generar solo las que aún no tienen audio» ya cubre el caso al desmarcarla
  (regenera todas, desactualizadas incluidas) — un botón dedicado sería forzar sin
  necesidad una regeneración completa (coste de API) cuando el objetivo es solo arreglar
  unas pocas; para eso está el botón por pantalla en `ScreenEditor`.
  - **`force: true`** («Forzar regeneración de TODAS las transcripciones» en `TtsPanel`,
    con confirmación — sobrescribe texto, sea cual sea su origen): regenera TODAS las
    narrables desde el contenido actual, también las que están al día o SIN huella. Es la
    vía de escape para lo que el sistema de huellas no puede detectar solo: una
    transcripción sin huella sellada (editada a mano, importada del GPT, o de antes de
    este mecanismo) nunca se marca sola como desactualizada aunque **cambie el propio
    código** de `buildTranscript` (p. ej. un cambio de política de narración) — necesita
    este botón para alcanzarla. No toca el audio ya generado (queda desactualizado si el
    texto cambió; para refrescarlo, el flujo sigue siendo desmarcar «solo sin audio» y
    pulsar «Generar N audios», como cualquier otro caso de audio desactualizado).

## Narración por diapositiva (`screen.audio_src`)
Audio propio de la pantalla (ruta en `assets/media`), **separado del media visual**. El
runtime lo inyecta con `narrationBlock()` (renderer.js) como `<audio class=
"me-narration-audio">`; un botón «🔊/🔇 Audio» (`toggleAudio` en app.js) activa/desactiva
la reproducción automática al entrar en la pantalla (persistida en `localStorage`
`me-audio-enabled`). El navegador puede bloquear el autoplay hasta la primera interacción.

## Narración por ítem (accordion/tabs/flip_cards/timeline/image_cards/flashcards/hotspots)
Los 6 tipos revelables ocultan el cuerpo de cada ítem tras un gesto de revelado; en vez de
narrarlo por adelantado en el audio de pantalla (spoiler + desincronía), cada ítem tiene
su **propio** audio corto que suena **solo la primera vez que se revela**. El guion **es
el propio texto visible del ítem** (título/cara/hito + cuerpo) — no hay campo de
locución aparte que mantener sincronizado.

`hotspots` reutiliza el mismo mecanismo (clave `spots` en `ITEM_KEY`, mismos botones de
audio por ítem) pero con una semántica distinta: no es un gesto de exploración libre, es
una zona de una pregunta de un único intento. Por eso **solo** entra en `ITEM_KEY` (audio
por zona, suena al clicarla) y **no** en `REVEALABLE_TYPES` (nunca aparece en el índice
hablado de la transcripción general — ver arriba) y **no** se narra en la restauración de
estado al recargar (solo en el clic en vivo): el guion es únicamente el `label` de la
zona (nunca su `feedback` de correcto/incorrecto, igual que no se narran las opciones de
un `single_choice`).

- **Schema**: cada entrada de `items`/`cards`/`milestones`/`spots` admite `id?: string`
  (ancla estable — no la asigna el GPT; el editor la genera al vuelo la primera vez que
  hace falta, vía el mismo generador `rid()` que ya usan opciones/pasos/grupos) y
  `audio_src?: string` (ruta `assets/media/...`, igual que el audio de pantalla).
- **`itemsOf(interaction)`** (`src/tts/buildTranscript.ts`) da, por cada ítem de un tipo
  con `ITEM_KEY` (`[]` para el resto): `label` (título/cara/hito/zona), `text` (guion del
  audio de ítem — en `hotspots`, solo el `label`; en el resto, label + cuerpo), `id` y
  `audioSrc`. `itemsKeyOf(type)` da la clave de `config` correspondiente
  (`items`/`cards`/`milestones`/`spots`) — única fuente de esa correspondencia, la
  reutilizan `tts.ts` y los validadores.
- **Generación** (`src/tts/tts.ts`): `generateForItem(screenId, interactionId, itemId)`
  sintetiza el texto del ítem y lo guarda en su `audio_src` — `applyItemAudio()` lo
  localiza buscando, en `config[key]`, el elemento cuyo `id` coincide con `itemId`.
  `listNarratableItems()` lista todos los ítems narrables del curso con su estado (para
  contadores/validación); `generateAllItems(opts)` los genera todos en bloque (mismo
  patrón que `generateAll` pero por ítem). Botones en `InteractionConfigEditor.tsx`: uno
  por ítem («🔊 Generar/Regenerar audio») y uno por interacción («🔊 Generar audios de
  ítem pendientes»); si el ítem aún no tiene `id` se lo asigna en el momento (`ensureId`/
  `ensureIds`, antes de generar). El panel masivo de Ajustes → Narración (`TtsPanel.tsx`)
  encadena `generateAll` + `generateAllItems` sobre la misma barra de progreso y el mismo
  botón — sí incluye los ítems (ver más abajo).
  **Trampa ya corregida**: `itemsOf()` da, a un ítem SIN `id` propio (proyectos
  importados del GPT o antiguos — el `id` nunca lo asigna el GPT), uno de usar y tirar
  (su posición en el array) solo para poder listarlo/leer su texto. `generateAllItems()`
  partía de ahí sin pasar por `ensureId`/`ensureIds` (eso solo lo hacían los botones del
  editor): el audio se sintetizaba (gastando la llamada a la API) pero `applyItemAudio`
  nunca encontraba un `id` real con el que emparejarlo, así que `audio_src` NUNCA se
  guardaba — la pantalla seguía «sin audio» para siempre por mucho que se regenerase en
  bloque. Por eso `generateAllItems()` ahora empieza con un paso `ensureItemIds()` sobre
  todas las interacciones con ítems, que les asigna un `id` real y lo persiste ANTES de
  listar los objetivos — mismo criterio que ya usaban los botones del editor, aplicado
  también a la generación masiva.
- **Runtime** (`interactions.js`): el audio (oculto, `<audio class="me-item-narration">`)
  vive dentro del cuerpo/cara que ya está oculta hasta el revelado. Suena **cada vez**
  que el ítem se abre/gira/activa (no solo la primera vez; sin control de «escuchar de
  nuevo» — si resulta repetitivo, el alumno desactiva el audio con las opciones
  generales de la barra inferior). `revealItemAudio()` es el punto único donde las 6
  factories disparan el audio; el marcado de `seen[i]` (check ✓, gating de completado)
  sigue ocurriendo solo la primera vez, pero es independiente de la reproducción.
  `playItemAudio`/`stopItemAudio` (helpers compartidos del módulo) garantizan que **solo
  suena una narración a la vez**: revelar un ítem para el audio de pantalla
  (`ctx.pauseScreenNarration`) y viceversa (`Interactions.stopItemAudio`, que `app.js`
  llama al navegar y al activar/desactivar el audio de pantalla); respeta el mismo
  toggle 🔊/🔇 (`ctx.audioEnabled()`), el mismo volumen (`ctx.audioVolume()`) y la misma
  velocidad de reproducción (`ctx.audioRate()`, ver «Velocidad de reproducción»). Como
  cada pantalla tiene como mucho una interacción, basta una única referencia "activa" a
  nivel de módulo. `flashcards` ya narraba así desde siempre (sin `seen` persistente, el
  repaso se repite a propósito: cada «Mostrar respuesta» es su propio revelado).
- **Validación**: `NARR_ITEM_NO_AUDIO` (info) — ítem con texto pero sin `audio_src`,
  mismo criterio que `NARR_NO_AUDIO` pero por ítem.

## Reproductor de la narración (barra inferior)
El bloque `#me-audio-player` de `src/runtime/index.html` (dentro de `.me-toolbar-center`,
junto a Anterior/progreso/Siguiente — ver `arquitectura-runtime.md`) es un reproductor
completo de la narración de **pantalla**: play/pause, barra de progreso + tiempo
(`#me-audio-seek`/`#me-audio-time`), botón de sonido (mute) con selector de volumen y
selector de velocidad. Se oculta entero si la pantalla actual no tiene `audio_src`
(`refreshAudioPlayer()` en `app.js`, llamada tras cada `goTo`).
- **Play/pause** (`togglePlayPause`/`reflectPlayPause`): el transporte actúa sobre el
  `<audio>` real de la pantalla. `.paused` NO es fuente de verdad (el navegador lo pone a
  `false` en cuanto se llama a `.play()`, aunque el recurso no llegue a sonar nunca — ruta
  sin archivo subido, ver más arriba, o archivo roto): el icono se rige por un flag propio
  (`narrationPlaying`) que solo el evento `'playing'` pone a `true`, y `'pause'`/`'ended'`/
  `'error'` ponen a `false`. Así el botón nunca se queda mostrando «pausa» sin sonar nada.
- **Progreso/seek**: `#me-audio-seek` (input range) se actualiza en `timeupdate`/
  `loadedmetadata`; arrastrarlo mueve `currentTime`. Mientras se arrastra
  (`pointerdown`/`pointerup`) no se pisa el valor desde `timeupdate`.
- **Volumen**: `#me-audio-volume` (0..1), persistido en `localStorage` `me-audio-volume`
  igual que `me-audio-enabled`/`me-audio-rate`. El botón 🔊/🔇 sigue siendo el mismo
  toggle de siempre (`audioEnabled`/`toggleAudio`) — silencia/reactiva la narración
  entera, no solo el volumen.
- **Velocidad**: `<select id="me-audio-rate">` (1×/1.25×/1.5×/2×), sin cambios respecto a
  antes.
- **Color**: los controles de audio son turquesa (`--me-accent`, `accent-color` en los
  `<input type=range>` y `#me-btn-audio.is-on`), nunca azul — así se distinguen a simple
  vista de Anterior/Siguiente (`--me-primary`).

Velocidad y volumen afectan a **ambas** narraciones (pantalla e ítem):
- **De pantalla**: `playCurrentNarration()` aplica `audioRate`/`audioVolume` al `<audio>`
  de pantalla al reproducir; `setAudioRate()`/`setAudioVolume()` los aplican también al
  vuelo si ya está sonando.
- **De ítem**: `ctx.audioRate()`/`ctx.audioVolume()` (mismo objeto `ctx` que
  `audioEnabled`/`pauseScreenNarration`) los lee `playItemAudio()` en `interactions.js`;
  si un ítem está sonando cuando el alumno cambia la velocidad o el volumen, `app.js`
  llama a `Interactions.setItemAudioRate(rate)`/`setItemAudioVolume(vol)` para aplicarlos
  al vuelo sin cortar la reproducción.

## Duración total del audio generado (en el panel de Narración)
`TtsPanel` muestra, junto al resto de estadísticas, la duración TOTAL de todo el audio de
narración ya generado — de pantalla (`screen.audio_src`) y de ítem/zona (accordion/tabs/
flip_cards/timeline/image_cards/flashcards/hotspots, vía `listNarrationAudioPaths()` en
`tts.ts`) — para hacerse una idea orientativa del tiempo de ESCUCHA del curso narrado (no
confundir con la duración ESTIMADA de completar el curso entero, que es otra cosa — chip
de Toolbar, ver `informes-validacion.md`).

Usa el hook compartido `useDurationSum(paths, kind)` (`src/media/useDurationSum.ts`, sobre
`probeDuration()` en `src/media/probeDuration.ts`) — el mismo que usa el chip de duración
estimada del curso para la parte de audio/vídeo de archivo real:
- **Mide solo metadatos**: crea un `<audio>`/`<video>` oculto por archivo
  (`URL.createObjectURL` sobre el `Blob` del asset) y lee `.duration` en `loadedmetadata`,
  sin reproducir nada. Con tope de 8 s por archivo: si el navegador no puede decodificarlo
  (o no dispara ni `loadedmetadata` ni `error` — pasa con un archivo roto, o con pestañas
  en segundo plano, que algunos navegadores difieren adrede) se cuenta como «no medible» en
  vez de quedarse calculando para siempre.
- **Caché por ruta+tamaño** (en memoria del hook, se pierde al recargar): regenerar un
  audio (nuevo `Blob` en `assets`) invalida sola la entrada vieja. Recalcula con un
  debounce de 400 ms al cambiar las rutas pedidas o `assets`.
- La frase solo aparece si hay algún audio de narración generado (nada que medir, nada que
  mostrar).

## Compresión de audio de locución
45 min de locución en `mp3` (el formato por defecto, el más compatible) pesan fácilmente
40 MB — mucho para un paquete SCORM, cuando la voz hablada apenas pierde calidad perceptible
muy por debajo del bitrate que usan los proveedores de TTS. `course.narration.compressAudio`
(`{enabled, kbps}`, por defecto `{true, 64}`) recomprime el audio de locución a MP3 mono a
un bitrate bajo — **64 kbps es prácticamente indistinguible del original para voz**; 48/32
comprimen más a cambio de algo de aspereza (presets en `TtsPanel`, fieldset «Compresión del
audio de locución» — oculto si el curso no es narrado o no tiene audio todavía).

- **El `.scormproj` conserva SIEMPRE el audio original** a su calidad de generación —la
  compresión nunca toca `assets` ni se guarda en el proyecto. Es una transformación que se
  aplica SOLO al construir lo que de verdad consume el alumno: Vista estudiante y el ZIP
  exportado, las dos igual (si una comprimiera y la otra no, dejaría de cumplirse «lo que se
  ve en Vista estudiante es lo que se exporta», la invariante de `CLAUDE.md`). Cambiar el
  nivel de compresión no exige regenerar nada: se aplica a TODO el audio existente, se haya
  generado hoy o hace meses.
- **Por qué hace falta una dependencia nueva**: el navegador sabe REPRODUCIR mp3 de serie
  pero no CODIFICARLO — no hay `MediaRecorder` ni Web Audio nativo que produzca mp3. De ahí
  `@breezystack/lamejs` (JS puro, cero dependencias propias): `compressToMp3()`
  (`src/media/compressAudio.ts`) decodifica cualquier audio que el navegador entienda
  (`AudioContext.decodeAudioData`), lo mezcla a mono (la locución no se beneficia de
  estéreo) y lo codifica con `Mp3Encoder` al bitrate pedido.
  - **Por qué no `opus`/`aac` recomprimidos en vez de mp3**: la salida tendría que seguir
    siendo `mp3` para no reabrir el problema de compatibilidad de Safari/iOS con `opus`
    (ver «TTS: generación del audio» más abajo) — comprimir manteniendo el formato más
    compatible es justamente la ventaja frente a cambiar el formato de generación.
- **Caché compartida** (`src/media/compressedAudioCache.ts`, `getCompressedAudio(path, val,
  kbps)`): un `Promise<Blob>` por `ruta+tamaño+kbps`, para que el export ZIP y Vista
  estudiante NUNCA compriman el mismo archivo dos veces — comprimir 45 min de locución no es
  instantáneo. No cachea fallos (un archivo que no se pudo comprimir se reintenta la próxima
  vez en vez de quedar atascado).
- **Export ZIP** (`exportScorm.ts`): el resultado SIEMPRE es mp3, así que la ruta del asset
  cambia de extensión (p. ej. `..._narracion.wav` → `..._narracion.mp3`) — y con ella, TODA
  referencia a ese audio dentro de `course` (pantalla o ítem/zona), reescrita ANTES de
  serializar `data/course.json` (si no, el `course.json` exportado apuntaría a una ruta que
  ya no existe en el ZIP). Un fallo de compresión de un archivo concreto no aborta el
  export: ese archivo viaja con su ruta y contenido originales, sin recomprimir.
  **Progreso** (`ExportProgress {label, percent}`, parámetro `onProgress` de
  `buildScormZip`/`downloadScorm`): un curso grande sin nada en caché todavía puede tardar
  un buen rato entre recomprimir audio y generar el ZIP, así que `Toolbar.tsx` muestra una
  modal con barra de progreso (reutiliza `.ed-confirm-backdrop`/`.ed-tts-progress`) en vez
  de solo «Generando…» en el botón. `percent` es relativo a la FASE actual (0-100), no
  acumulado entre fases: primero «Comprimiendo audio de locución (N/M)…» (uno por archivo),
  luego «Generando el ZIP…» con el `onUpdate` nativo de `JSZip.generateAsync()`. Si no hay
  audio que comprimir (o la compresión está desactivada) se salta directo a la fase del ZIP.
- **Vista estudiante** (`StudentPreview.tsx`, `useCompressedAudioUrls` en
  `src/media/useCompressedAudioUrls.ts`): aquí NO hace falta renombrar nada — es un blob URL
  con su propio `type` (`audio/mpeg`), no un archivo servido por extensión — así que la URL
  comprimida sustituye a la del original bajo la MISMA clave (`screen.audio_src` tal cual).
  Mientras un audio se comprime por primera vez se oye el original (nunca se bloquea la
  reproducción); los resultados se publican de uno en uno conforme terminan, lo que puede
  recargar la vista previa más de una vez justo después de generar/cambiar varios audios de
  golpe — una vez en caché, instantáneo.
- **Pensado para VOZ, no para audio de contenido general**: solo se aplica al audio de
  *narración* (`listNarrationAudioPaths()`), nunca a un audio subido a mano como recurso
  visual (`visual_resource` de tipo `audio`) ni a vídeo — ahí la pérdida de un bitrate tan
  bajo sí se notaría.

## TTS (texto→voz): generación del audio
Módulo `src/tts/tts.ts` + sección `NarrationSection` (`src/components/TtsPanel.tsx`),
mostrada en su propia ventana `NarrationModal`, que abre la opción **Narración** del menú
**⚙ Ajustes** de la `Toolbar` (no hay botón de narración suelto en la barra). La sección
informa de `busy` para que la ventana no se cierre mientras genera.
- **Config partida entre proyecto y navegador** (`getTtsConfig`/`setTtsConfig` en
  `tts.ts`, tipo `TtsConfig`): proveedor, `baseUrl`, modelo, voz, formato, velocidad e
  instrucciones/«Vibe» viajan en el proyecto (`course.narration.tts`, ver
  `course.schema.ts`) — así todo el equipo locuta con la misma voz al abrir el mismo
  `.scormproj`/documento-nube, sin reconfigurarla cada uno. La **clave de API** (`keys`,
  una por proveedor vía `setProviderKey`) es la única excepción: vive SOLO en
  `localStorage` de cada navegador (en ElevenLabs, con respaldo en el `.env` solo en
  desarrollo, ver más abajo) y nunca se escribe en el proyecto ni en el ZIP —
  `readProjectTts()`/`readLocalKeys()` leen cada mitad de su sitio y `getTtsConfig()` las
  junta; `readProjectTts()` copia los campos **uno a uno** (nunca con un `{ ...tts }` a
  ciegas) precisamente para que un `keys` que pudiera colarse en `narration.tts` (p. ej.
  un proyecto tocado por una build con este bug ya corregido) se descarte al leer en vez
  de propagarse al siguiente guardado. `setTtsConfig(patch)` separa `patch.keys` (→
  `localStorage`) del resto (→ `updateNarration({tts}, 'tts-config')`, con una clave de
  agrupación para que teclear el «Vibe» o tocar varios selectores seguidos sea **un solo**
  paso de deshacer, igual que un campo de texto). Proyectos de antes de este campo reciben
  los valores por defecto de `course.schema.ts` al cargar — la voz guardada en el
  navegador de quien lo creó NO se migra automáticamente a esos proyectos ya existentes
  (hay que re-elegirla una vez; desde entonces queda en el proyecto). `PROVIDERS` con sus
  `voicesFor`/`modelsFor`/`providerDefaults`.
- **Por pantalla**: `generateForScreen(id)` sintetiza el audio **desde la `transcript`**
  y lo guarda en `audio_src`. Disparador en `ScreenEditor` (botón «Generar audio»);
  requiere clave de API configurada (salvo con Edge, que no la usa).
- **Masivo**: `generateAll` (con `onlyMissing`) genera el audio de todas las pantallas
  con transcripción de una vez; `generateAllItems` hace lo mismo por ítem (ver
  «Narración por ítem»). `TtsPanel.tsx` (`onGenerate`) encadena ambas bajo un único botón
  «Generar N audios» y una única barra de progreso (índice combinado: primero pantallas,
  luego ítems).
- **Tope de tiempo por petición** (`FETCH_TIMEOUT_MS`, 60 s, `withTimeout()` en `tts.ts`):
  sin esto, una petición a la API que se quedase colgada sin responder NI fallar (red
  inestable, servidor que no contesta) dejaba la generación en bloque parada en esa
  pantalla para siempre — sin avisar ni pasar a la siguiente, indistinguible de estar
  generando algo largo. `withTimeout()` combina el `signal` del llamante (botón
  «Cancelar») con un `AbortController` propio: lo que dispare primero aborta el `fetch`.
  Se distingue un aborto por tiempo de uno por cancelación explícita por el `name` del
  error (`TimeoutError` vs `AbortError`) — `generateAll`/`generateAllItems` solo cortan el
  bucle ENTERO con `AbortError` (cancelación real del usuario); un `TimeoutError` se trata
  como un error más de ESE archivo (se apunta en `result.errors`) y el bucle sigue con el
  siguiente, igual que un 429 o una clave rechazada.
- **Coste**: la API de OpenAI cobra por tokens de texto de entrada + tokens de audio de
  salida (sin cargo fijo por petición), así que generar el audio pantalla a pantalla no
  cuesta más en total que uno combinado y cortado luego — y evita el problema de cortar
  con precisión y desincronizar `audio_src` por pantalla. `MAX_CHARS` (3800, margen bajo
  el límite de 4096 de OpenAI) ya trocea internamente una transcripción larga en varias
  peticiones dentro de `synthesize()`.
- **Voces de OpenAI** (`OPENAI_VOICES`, `voicesFor(provider, model)`): las 13 voces del
  modelo más nuevo (`gpt-4o-mini-tts`; OpenAI recomienda `marin`/`cedar` para la mejor
  calidad — `marin` es la voz **por defecto** de proyectos nuevos, ver más abajo). Los
  modelos heredados `tts-1`/`tts-1-hd` solo soportan 9
  (`OPENAI_VOICES_LEGACY`, sin `ballad`/`verse`/`marin`/`cedar`) — `voicesFor` ya filtra
  según el modelo, y el `<select>` de modelo en `TtsPanel` reajusta la voz sola si la
  elegida deja de ser válida al cambiar de modelo.
  `voiceLabel()` añade entre paréntesis el género **percibido**, orientativo — OpenAI
  **no** publica el género de estas voces a propósito (varias están pensadas como
  neutras) y la percepción se contradice entre fuentes de comunidad para varias de ellas;
  `OPENAI_VOICE_GENDER` solo etiqueta las que tienen consenso razonable y deja sin
  etiqueta las 4 más nuevas (`ballad`/`verse`/`marin`/`cedar`, aún sin documentación de
  comunidad suficiente) en vez de arriesgar una etiqueta sin base. El panel lo explica con
  un aviso junto al desplegable.
- **Tono/estilo** (`cfg.instructions`, campo «Vibe» en `TtsPanel`): instrucciones en
  lenguaje natural sobre tono/ritmo/emoción/acento, el mismo concepto que el «Vibe» de
  **openai.fm** (demo oficial de OpenAI para probar voces) — se envían tal cual junto al
  texto en cada síntesis (`openaiChunk`), sin «vibes» predefinidos que mantener; las
  admite `gpt-4o-mini-tts` (no `tts-1`/`tts-1-hd`) y, con otro uso, todos los modelos de
  Gemini (`showInstructions` en `TtsPanel.tsx`).
- **Voz y Vibe por defecto** (`DEFAULT_VIBE` en `tts.ts`, duplicado a propósito en el
  `.default()` de `narration.tts.instructions` en `course.schema.ts` — zod no puede
  importar de `tts.ts` sin acoplar el esquema a él, mantener los dos en sync): proyectos
  nuevos arrancan con voz `marin` y un Vibe pensado para narración educativa (afecto claro
  y cercano, ritmo pausado en definiciones, pausas tras preguntas…), pedido explícitamente
  por el cliente. El texto del Vibe se queda en **inglés** a propósito — es el contenido
  que de verdad lee el modelo como instrucciones de estilo, no texto de interfaz, así que
  traducirlo cambiaría lo que el modelo interpreta. Proyectos de antes de este cambio NO se
  migran solos (la voz/Vibe ya guardados en `course.narration.tts` no se tocan): hay que
  cambiarlos a mano una vez desde Ajustes → Narración si se quiere lo mismo en un proyecto
  existente.

- **ElevenLabs** (`elevenlabsChunk`, `/v1/text-to-speech/{voice_id}`, siempre MP3
  44,1 kHz): la voz es un **ID**, no un nombre de catálogo — el proyecto guarda solo el
  ID. `ELEVENLABS_VOICES` lista las conocidas con nombre (por defecto «Lydia - Warm,
  Energetic and Confident», la voz corporativa); «Cargar mis voces»
  (`listElevenLabsVoices`, `/v1/voices`) añade al selector las de la cuenta si la clave
  tiene el permiso `voices_read` (si no, mensaje claro y se pega el ID a mano). «Escuchar
  muestra» reproduce el `preview_url` de la voz cuando se conoce (gratis); si no,
  sintetiza la frase de prueba. `speed` se recorta a 0,7–1,2 (rango de la API); el
  «Vibe» no se envía (ElevenLabs no lo admite así).
  **Valores del `.env`** (`ELEVENLABS_API_KEY`/`_VOICE_ID`/`_MODEL`, sin prefijo `VITE_`):
  `vite.config.ts` los inyecta como `__ELEVENLABS_ENV__`. Voz y modelo son el valor por
  defecto al elegir el proveedor; la **clave solo se inyecta con el servidor de
  desarrollo** (`command === 'serve'`), nunca en un build publicado — un bundle en
  Netlify la expondría a cualquiera. Lo configurado en el editor **siempre manda**: la
  clave del navegador sobre la del `.env` (`keyFor`), la voz del proyecto sobre la del
  `.env`.

- **Microsoft Edge** (`edgeChunk`, proveedor `edge`): las voces neuronales del «Leer en voz
  alta» del navegador Edge — **gratis y sin clave**, pero servicio **no oficial** (Microsoft
  puede limitarlo o cortarlo sin aviso; el panel lo advierte). Solo están las tres de
  España que ofrece el servicio gratuito (`EDGE_VOICES`: Álvaro, Elvira, Ximena; Vera y
  otras son solo de Azure, de pago). Sin modelos (`EDGE_MODELS` = `edge-neural`, valor fijo
  para que `model` siga siendo válido), sin «Vibe»; `speed` 0,5–2 → `prosody rate`
  −50 %…+100 %. Siempre MP3 mono 24 kHz/96 kbps. `needsKey()`/`canSynthesize()` sustituyen a
  «hay clave» en todas las comprobaciones (`hasApiKey()` conserva el nombre).
  **Es el único proveedor que no va directo desde el navegador**: Edge solo acepta el
  WebSocket si llega con el `Origin`/`User-Agent` de su extensión de lectura, y una página
  no puede fijar esas cabeceras (comprobado: falla desde Chrome, funciona desde Node con
  ellas). Por eso pasa por un intermediario, `POST /api/tts-edge`
  (`{text, voice, rate}` → `audio/mpeg`), con un único código en `netlify/lib/edge-tts.mjs`
  (sin dependencias: `WebSocket` nativo de Node ≥ 22, fijado con `engines` en
  `package.json`) que usan tres envoltorios: la función de **Vercel** `api/tts-edge.mjs`
  (producción), la de Netlify `netlify/functions/tts-edge.mjs` (a la que `netlify.toml`
  redirige `/api/tts-edge`) y un middleware de Vite en desarrollo (`ttsEdgeDev` en
  `vite.config.ts`); `vite preview` no lo tiene. El intermediario valida voz, longitud
  (≤ 2.500) y velocidad, y rechaza otro `Origin` para no ser un proxy abierto. Límites que
  marcan el diseño: la función puede cortar a los 10 s → el editor trocea a **2.000 caracteres** (`EDGE_MAX_CHARS`, ~3,5 s cada uno); Edge
  devuelve 429 si se le piden muchas conexiones seguidas → **1,2 s mínimo entre llamadas**
  (`EDGE_GAP_MS`) y, ante 429/502/503/504, reintentos a los 4, 10 y 20 s
  (`EDGE_RETRY_MS`; el servidor además reintenta una vez si la conexión se rechaza de
  entrada). Coste: tarifa `gratis` en `ttsCost.ts`.

- **Muestras guardadas** (`src/tts/sampleCache.ts`): «Probar voz» guarda el audio de la
  frase de prueba en la Cache API del navegador (persistente; en memoria si no hay
  contexto seguro), con clave proveedor+modelo+voz+formato+velocidad+Vibe+texto — repetir
  la prueba con los mismos ajustes no vuelve a llamar a la API. La última lista de voces
  de ElevenLabs cargada también se recuerda en `localStorage`.
- **Estimación de coste** (`src/tts/ttsCost.ts`): antes de «Generar N audios» el panel
  muestra —y el botón pide confirmar— caracteres, minutos aproximados y dinero, a partir de
  `pendingNarrationChars(onlyMissing)` (`tts.ts`, mismos objetivos que `generateAll` +
  `generateAllItems`). Es **orientativa**: tarifas públicas en la tabla `TARIFAS` (una
  sola tabla, con `TARIFAS_FECHA`, para actualizarlas juntas) y ~900 caracteres/min de
  locución en español. OpenAI gpt-4o-mini-tts y Gemini cobran por audio (se estiman por
  minutos); tts-1/-hd por carácter; ElevenLabs en **créditos** (1/carácter, ½ en
  flash/turbo) cuyo precio depende del plan — campo «$ por 1.000 créditos» recordado en
  `localStorage` — y «Ver mis créditos» (`elevenLabsCredits`, permiso `user_read`) avisa si
  no alcanzan.

El panel de generación masiva **respeta el ajuste «Curso narrado»**: con `off` la
generación (audios y transcripciones) queda deshabilitada con una nota — probable
despiste y coste de API. Los contadores incluyen las pantallas **con contenido narrable
sin transcripción** (mismo criterio que `NARR_NO_TRANSCRIPT`: `hasContent`/`skeleton` en
`listNarratable`) y los **ítems narrables sin audio propio** (`listNarratableItems`,
mismo criterio que `NARR_ITEM_NO_AUDIO`), y hay un paso previo masivo «↻ Generar/actualizar
transcripciones desde el contenido» (`fillMissingTranscripts` en el store, solo a nivel de
pantalla): rellena las vacías y regenera las desactualizadas — nunca una editada a mano
que siga al día, por eso no pide confirmación (detalle en «Desactualizado» más abajo) — y
hace un único snapshot (un solo deshacer). El flujo completo queda: marcar curso narrado →
transcripciones en bloque → revisarlas → audios en bloque (pantallas + ítems), con los
números cuadrando con la pestaña Validación.

Consecuencia: un `transcript` completo (texto del estudiante + enunciado e índice
hablado de títulos de la interacción) más el audio de cada ítem revelable generado ⇒ una
narración completa. Ver criterios de contenido en `ingesta-gpt.md`.
