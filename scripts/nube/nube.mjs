#!/usr/bin/env node
/**
 * Consulta y organización de la nube de SCORMEditor desde la terminal.
 *
 * Entra con una cuenta propia (email + contraseña) dada de alta a mano en
 * Supabase e inscrita en `scormeditor.global_readers` (ver supabase/schema.sql):
 * lee todas las organizaciones sin ser miembro de ninguna. Para ESCRIBIR necesita además que
 * el propietario la añada al equipo (☁ Nube): «Editor» más acceso a cada carpeta, u «Owner».
 * La barrera real es RLS en el servidor. Ningún documento se borra desde aquí; lo único que se
 * borra son versiones antiguas, con `limpiar`. Las órdenes de escritura solo SIMULAN salvo que se añada `--si`.
 *
 * Credenciales en `.env` (nunca en el chat ni en la línea de órdenes):
 *   VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY   (ya existen, las usa el editor)
 *   NUBE_EMAIL, NUBE_PASSWORD                   (sin prefijo VITE_: no llegan al editor)
 *
 * Descargas en `.nube/` (ignorada por git: los cursos son privados).
 *
 * Uso:
 *   node scripts/nube/nube.mjs yo
 *   node scripts/nube/nube.mjs listar [texto]
 *   node scripts/nube/nube.mjs versiones "<título>"
 *   node scripts/nube/nube.mjs descargar "<título>" [nº versión]
 *   node scripts/nube/nube.mjs diff "<título>" [vA] [vB]        (por defecto: penúltima → última)
 *   node scripts/nube/nube.mjs diff "<título>" --local <fichero.scormproj> [vB]
 *        (qué cambia la versión de la nube respecto a un .scormproj local)
 *
 *   Escritura (simulan; con --si se ejecutan):
 *   node scripts/nube/nube.mjs crear-carpeta "<nombre>" [--en "<carpeta>"] [--si]
 *   node scripts/nube/nube.mjs mover-carpeta "<carpeta>" "<carpeta destino>" [--si]          («/» = primer nivel)
 *   node scripts/nube/nube.mjs renombrar-carpeta "<carpeta>" "<nombre>" [--si]
 *   node scripts/nube/nube.mjs mover "<título>" "<carpeta destino>" [--de "<carpeta>"] [--si]
 *   node scripts/nube/nube.mjs mover-todo "<carpeta origen>" "<carpeta destino>" [--si]
 *   node scripts/nube/nube.mjs subir "<carpeta>" <fichero.scormproj> [...] [--si]    (documentos nuevos)
 *   node scripts/nube/nube.mjs actualizar "<carpeta>" --base <nº> <fichero.scormproj> [...] [--si]
 *        (versión nueva de documentos que ya están; --base = versión de la nube de la que parte el fichero)
 *   node scripts/nube/nube.mjs limpiar "<carpeta>" [--si]      (BORRA versiones: deja la última de cada día, 7 como máximo)
 *   En versiones, descargar y diff, --de "<carpeta>" distingue títulos repetidos.
 *   Una subcarpeta se indica con su ruta: "CURSO / OLD".
 */
import { createClient } from '@supabase/supabase-js'
import JSZip from 'jszip'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const RAIZ = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CACHE = join(RAIZ, '.nube')
const SCHEMA = 'scormeditor'
const BUCKET = 'scormeditor-projects'
const MAX_VERSIONES = 7 // días de historial que conserva `limpiar`

// ---------------------------------------------------------------- entorno
function leerEnv() {
  const env = { ...process.env }
  const f = join(RAIZ, '.env')
  if (existsSync(f)) {
    for (const linea of readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = linea.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)
      if (m && env[m[1]] === undefined) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2')
    }
  }
  return env
}

function fallo(msg) {
  console.error('✗ ' + msg)
  process.exit(1)
}

async function conectar() {
  const env = leerEnv()
  const faltan = ['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY', 'NUBE_EMAIL', 'NUBE_PASSWORD'].filter((k) => !env[k])
  if (faltan.length) fallo(`Faltan en .env: ${faltan.join(', ')}`)
  const sb = createClient(env.VITE_SUPABASE_URL, env.VITE_SUPABASE_ANON_KEY, {
    db: { schema: SCHEMA },
    auth: { persistSession: false, autoRefreshToken: false },
  })
  const { data, error } = await sb.auth.signInWithPassword({ email: env.NUBE_EMAIL, password: env.NUBE_PASSWORD })
  // Nunca se imprime la contraseña; el mensaje de Supabase no la incluye.
  if (error) fallo(`No se pudo iniciar sesión: ${error.message}`)
  return { sb, user: data.user }
}

async function q(promesa) {
  const { data, error } = await promesa
  if (error) fallo(error.message)
  return data
}

// ---------------------------------------------------------------- utilidades
const fecha = (iso) => (iso ? new Date(iso).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : '—')
const kb = (n) => (n == null ? '—' : n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB')
const norm = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()

async function contexto(sb) {
  const orgs = await q(sb.from('organizations').select('*').order('name'))
  const carpetas = await q(sb.from('folders').select('*'))
  const docs = await q(sb.from('documents').select('*').is('deleted_at', null).order('title'))
  // Nombre de los autores: `profiles` es visible para cualquier cuenta autenticada.
  const emails = {}
  const { data: perfiles } = await sb.from('profiles').select('id, display_name')
  for (const p of perfiles ?? []) emails[p.id] = p.display_name
  return { orgs, carpetas, docs, emails }
}

function quien(ctx, id) {
  return id ? ctx.emails[id] ?? id.slice(0, 8) : '—'
}

function rutaCarpeta(ctx, folderId) {
  const partes = []
  let f = ctx.carpetas.find((c) => c.id === folderId)
  while (f) {
    partes.unshift(f.name)
    f = ctx.carpetas.find((c) => c.id === f.parent_folder_id)
  }
  return partes.join(' / ') || '(sin carpeta)'
}

function buscarDoc(ctx, texto) {
  if (!texto) fallo('Indica el título (o parte) del documento.')
  const t = norm(texto)
  const exactos = ctx.docs.filter((d) => norm(d.title) === t)
  const hits = exactos.length ? exactos : ctx.docs.filter((d) => norm(d.title).includes(t) || norm(d.course_slug).includes(t))
  if (!hits.length) fallo(`Ningún documento contiene «${texto}».`)
  if (hits.length > 1) {
    console.error(`Hay ${hits.length} documentos que contienen «${texto}»; afina el texto:`)
    for (const d of hits) console.error(`  · ${d.title}  [${rutaCarpeta(ctx, d.folder_id)}]`)
    process.exit(1)
  }
  return hits[0]
}

async function versiones(sb, docId) {
  return q(sb.from('document_versions').select('*').eq('document_id', docId).order('version_no', { ascending: true }))
}

async function bajarVersion(sb, doc, v) {
  const dir = join(CACHE, doc.course_slug || doc.id)
  const fichero = join(dir, `v${v.version_no}.scormproj`)
  // La caché va por curso y nº de versión, que NO identifican una versión: si se sube de
  // nuevo el mismo curso como documento nuevo, su v1 tiene el mismo nombre que la v1 del
  // documento anterior. Por eso se guarda al lado el id de la versión y se vuelve a bajar
  // si no coincide.
  const marca = fichero + '.id'
  if (!existsSync(fichero) || !existsSync(marca) || readFileSync(marca, 'utf8').trim() !== v.id) {
    const { data, error } = await sb.storage.from(BUCKET).download(v.storage_path)
    if (error) fallo(`No se pudo descargar la versión ${v.version_no}: ${error.message}`)
    mkdirSync(dir, { recursive: true })
    writeFileSync(fichero, Buffer.from(await data.arrayBuffer()))
    writeFileSync(marca, v.id)
  }
  return fichero
}

/**
 * Lee SOLO `course.json` de una versión sin bajar el ZIP entero (los proyectos
 * con vídeo pesan decenas de MB): URL firmada + peticiones Range al directorio
 * central del ZIP y a la entrada concreta. Devuelve el objeto ya parseado.
 */
async function leerCourseJson(sb, storagePath) {
  const { data, error } = await sb.storage.from(BUCKET).createSignedUrl(storagePath, 600)
  if (error) fallo(`No se pudo firmar ${storagePath}: ${error.message}`)
  const url = data.signedUrl
  const rango = async (desde, hasta) => {
    const r = await fetch(url, { headers: { Range: hasta == null ? `bytes=${desde}` : `bytes=${desde}-${hasta}` } })
    if (!r.ok && r.status !== 206) fallo(`HTTP ${r.status} al leer ${storagePath}`)
    return Buffer.from(await r.arrayBuffer())
  }
  const cola = await rango(-65558)
  const eocd = cola.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (eocd < 0) fallo(`${storagePath}: no parece un ZIP`)
  const cdTam = cola.readUInt32LE(eocd + 12)
  const cdIni = cola.readUInt32LE(eocd + 16)
  const cd = await rango(cdIni, cdIni + cdTam - 1)
  for (let p = 0; p < cd.length && cd.readUInt32LE(p) === 0x02014b50; ) {
    const metodo = cd.readUInt16LE(p + 10)
    const comp = cd.readUInt32LE(p + 20)
    const lNom = cd.readUInt16LE(p + 28)
    const lExtra = cd.readUInt16LE(p + 30)
    const lCom = cd.readUInt16LE(p + 32)
    const offLocal = cd.readUInt32LE(p + 42)
    const nombre = cd.toString('utf8', p + 46, p + 46 + lNom)
    if (nombre === 'course.json') {
      const cab = await rango(offLocal, offLocal + 29)
      const ini = offLocal + 30 + cab.readUInt16LE(26) + cab.readUInt16LE(28)
      const bruto = await rango(ini, ini + comp - 1)
      const { inflateRawSync } = await import('node:zlib')
      const json = metodo === 8 ? inflateRawSync(bruto) : bruto
      return JSON.parse(json.toString('utf8'))
    }
    p += 46 + lNom + lExtra + lCom
  }
  fallo(`${storagePath}: sin course.json`)
}

async function abrirProyecto(fichero) {
  const zip = await JSZip.loadAsync(readFileSync(fichero))
  const cj = zip.file('course.json')
  if (!cj) fallo(`${fichero} no tiene course.json`)
  const course = JSON.parse(await cj.async('string'))
  const assets = {}
  for (const [nombre, f] of Object.entries(zip.files)) {
    if (!f.dir && nombre !== 'course.json') assets[nombre] = (await f.async('uint8array')).length
  }
  return { course, assets }
}

// ---------------------------------------------------------------- diff
/** Todas las pantallas con su ubicación legible, por id. */
function pantallas(course) {
  const out = new Map()
  let orden = 0
  const add = (lista, donde) => {
    for (const s of lista ?? []) out.set(s.id, { s, donde, orden: orden++ })
  }
  add(course.intro_screens, 'Inicio')
  for (const m of course.modules ?? []) {
    add(m.screens, m.title)
    for (const u of m.units ?? []) add(u.screens, `${m.title} › ${u.title}`)
    add(m.closing_screens, `${m.title} (cierre)`)
  }
  add(course.closing_screens, 'Cierre')
  return out
}

/** Subsecuencia común más larga de dos listas. */
function lcs(A, B) {
  const L = Array.from({ length: A.length + 1 }, () => new Uint16Array(B.length + 1))
  for (let i = A.length - 1; i >= 0; i--) for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const out = []
  for (let i = 0, j = 0; i < A.length && j < B.length; ) {
    if (A[i] === B[j]) {
      out.push(A[i])
      i++
      j++
    } else if (L[i + 1][j] >= L[i][j + 1]) i++
    else j++
  }
  return out
}

/** Diff de líneas (LCS) con contexto mínimo: solo las líneas que cambian. */
function diffLineas(a, b) {
  const A = String(a ?? '').split('\n')
  const B = String(b ?? '').split('\n')
  const n = A.length
  const m = B.length
  const L = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const res = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) {
      i++
      j++
    } else if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) res.push('      + ' + B[j++])
    else res.push('      - ' + A[i++])
  }
  return res
}

const corto = (v) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s === undefined ? '(nada)' : s.length > 160 ? s.slice(0, 157) + '…' : s
}

/** Parecido 0–1 entre dos valores (palabras en común); 2 si son idénticos. */
function parecido(x, y) {
  const sx = JSON.stringify(x)
  const sy = JSON.stringify(y)
  if (sx === sy) return 2
  const pal = (s) => new Set(norm(s).match(/[a-z0-9ñ]{3,}/g) ?? [])
  const a = pal(sx)
  const b = pal(sy)
  if (!a.size && !b.size) return 0
  let comun = 0
  for (const w of a) if (b.has(w)) comun++
  return comun / Math.max(a.size, b.size)
}

/**
 * Empareja los elementos de dos listas por contenido (alineación monótona que
 * maximiza el parecido), para que insertar o quitar un elemento no haga parecer
 * cambiados todos los de detrás. Devuelve [iA|null, iB|null] en orden.
 */
function alinear(A, B) {
  const n = A.length
  const m = B.length
  const S = Array.from({ length: n + 1 }, () => new Float64Array(m + 1))
  const sim = Array.from({ length: n }, (_, i) => B.map((_, j) => parecido(A[i], B[j])))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) {
      const emparejar = sim[i][j] >= 0.4 ? sim[i][j] + S[i + 1][j + 1] : -1
      S[i][j] = Math.max(S[i + 1][j], S[i][j + 1], emparejar)
    }
  const pares = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (sim[i][j] >= 0.4 && S[i][j] === sim[i][j] + S[i + 1][j + 1]) pares.push([i++, j++])
    else if (S[i][j] === S[i + 1][j]) pares.push([i++, null])
    else pares.push([null, j++])
  }
  while (i < n) pares.push([i++, null])
  while (j < m) pares.push([null, j++])
  return pares
}

function diffValor(a, b, ruta, out) {
  if (JSON.stringify(a) === JSON.stringify(b)) return
  if (Array.isArray(a) && Array.isArray(b)) {
    for (const [i, j] of alinear(a, b)) {
      if (i !== null && j !== null) diffValor(a[i], b[j], `${ruta}[${j}]`, out)
      else if (j !== null) out.push(`    · ${ruta}[${j}] (nuevo)`, `      + ${corto(b[j])}`)
      else out.push(`    · ${ruta}[${i}] (quitado)`, `      - ${corto(a[i])}`)
    }
    return
  }
  const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
  if (obj(a) && obj(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])]) diffValor(a[k], b[k], ruta ? `${ruta}.${k}` : k, out)
    return
  }
  out.push(`    · ${ruta}`)
  const multilinea = (typeof a === 'string' && a.includes('\n')) || (typeof b === 'string' && b.includes('\n'))
  if (multilinea) out.push(...diffLineas(a, b))
  else out.push(`      - ${corto(a)}`, `      + ${corto(b)}`)
}

function diffCampos(a, b) {
  const lineas = []
  diffValor(a, b, '', lineas)
  return lineas
}

function informeDiff(A, B, etiquetaA, etiquetaB) {
  console.log(`\nDiferencias: ${etiquetaA}  →  ${etiquetaB}\n`)
  const pa = pantallas(A.course)
  const pb = pantallas(B.course)
  let cambios = 0

  const nuevas = [...pb.keys()].filter((id) => !pa.has(id))
  const quitadas = [...pa.keys()].filter((id) => !pb.has(id))
  if (nuevas.length) {
    console.log('PANTALLAS NUEVAS')
    for (const id of nuevas) console.log(`  + «${pb.get(id).s.title}»  [${pb.get(id).donde}]`)
    cambios += nuevas.length
  }
  if (quitadas.length) {
    console.log('PANTALLAS QUITADAS')
    for (const id of quitadas) console.log(`  - «${pa.get(id).s.title}»  [${pa.get(id).donde}]`)
    cambios += quitadas.length
  }

  const comunes = [...pb.keys()].filter((id) => pa.has(id))
  // Movidas: cambia de bloque, o queda fuera de la subsecuencia común más larga
  // (así mover una pantalla marca solo esa, no todas las que van detrás).
  const ordenA = comunes.slice().sort((x, y) => pa.get(x).orden - pa.get(y).orden)
  const quietas = new Set(lcs(ordenA, comunes))
  const movidas = comunes.filter((id) => pa.get(id).donde !== pb.get(id).donde || !quietas.has(id))
  if (movidas.length) {
    console.log('PANTALLAS MOVIDAS O REORDENADAS')
    for (const id of movidas) console.log(`  ↕ «${pb.get(id).s.title}»  [${pa.get(id).donde} → ${pb.get(id).donde}]`)
    cambios += movidas.length
  }

  const modificadas = []
  for (const id of comunes) {
    const l = diffCampos(pa.get(id).s, pb.get(id).s)
    if (l.length) modificadas.push([id, l])
  }
  if (modificadas.length) {
    console.log('PANTALLAS MODIFICADAS')
    for (const [id, l] of modificadas) {
      console.log(`  ~ «${pb.get(id).s.title}»  [${pb.get(id).donde}]`)
      console.log(l.join('\n'))
    }
    cambios += modificadas.length
  }

  // Resto del curso (ajustes, glosario, bibliografía, evaluaciones…), sin las pantallas.
  const sinPantallas = (c) => {
    const { intro_screens, closing_screens, modules, ...resto } = c
    return { ...resto, modules: (modules ?? []).map((m) => ({ id: m.id, title: m.title, units: (m.units ?? []).map((u) => ({ id: u.id, title: u.title, summary: u.summary })) })) }
  }
  const resto = diffCampos(sinPantallas(A.course), sinPantallas(B.course))
  if (resto.length) {
    console.log('RESTO DEL CURSO (ajustes, estructura, glosario, bibliografía, evaluación…)')
    console.log(resto.join('\n'))
    cambios++
  }

  const recursos = []
  for (const k of [...new Set([...Object.keys(A.assets), ...Object.keys(B.assets)])].sort()) {
    if (!(k in A.assets)) recursos.push(`  + ${k} (${kb(B.assets[k])})`)
    else if (!(k in B.assets)) recursos.push(`  - ${k}`)
    else if (A.assets[k] !== B.assets[k]) recursos.push(`  ~ ${k} (${kb(A.assets[k])} → ${kb(B.assets[k])})`)
  }
  if (recursos.length) {
    console.log('RECURSOS (imágenes, audio, adjuntos)')
    console.log(recursos.join('\n'))
    cambios++
  }

  if (!cambios) console.log('Sin diferencias de contenido.')
}

// ---------------------------------------------------------------- escritura
function buscarCarpeta(ctx, nombre) {
  // Por ruta completa; el nombre suelto vale si no se repite.
  const ruta = ctx.carpetas.filter((c) => norm(rutaCarpeta(ctx, c.id)) === norm(nombre))
  const hits = ruta.length ? ruta : ctx.carpetas.filter((c) => norm(c.name) === norm(nombre))
  if (!nombre || !hits.length) fallo(`No existe la carpeta «${nombre ?? ''}».`)
  if (hits.length > 1) fallo(`Hay ${hits.length} carpetas llamadas «${nombre}»: indica la ruta completa («CURSO / ${nombre}»).`)
  return hits[0]
}

/** Con RLS, un UPDATE sin permiso no da error: afecta a 0 filas. Por eso se piden de vuelta. */
async function moverDoc(sb, d, carpeta) {
  const filas = await q(sb.from('documents').update({ folder_id: carpeta.id }).eq('id', d.id).select('id, folder_id'))
  if (filas.length !== 1 || filas[0].folder_id !== carpeta.id) fallo(`Sin permiso para mover «${d.title}» (hace falta «Editor» en las dos carpetas).`)
}

/** Alguien con el documento abierto seguiría trabajando sobre lo anterior: no se toca. */
async function exigirLibre(sb, user, ctx, d) {
  const bloqueo = await q(sb.rpc('get_document_lock', { p_document_id: d.id }))
  if (bloqueo?.length && bloqueo[0].holder_id !== user.id) fallo(`«${d.title}» lo está editando ${quien(ctx, bloqueo[0].holder_id)}.`)
}

/** Igual que `createCloudDocument` (src/cloud/documents.ts): fila, ZIP y versión. */
async function subirNuevo(sb, carpeta, fichero, title, slug) {
  const doc = await q(sb.from('documents').insert({ org_id: carpeta.org_id, folder_id: carpeta.id, title, course_slug: slug }).select().single())
  await subirVersion(sb, carpeta, doc, title, fichero)
}

/** Con `numero`, la versión se registra con ese número exacto: si alguien ha guardado entretanto,
 *  la clave única (documento, número) la rechaza y no se pisa nada. */
async function subirVersion(sb, carpeta, doc, title, fichero, numero) {
  const datos = readFileSync(fichero)
  const id = crypto.randomUUID()
  const ruta = `${carpeta.org_id}/${doc.id}/${id}.zip`
  const { error } = await sb.storage.from(BUCKET).upload(ruta, datos, { contentType: 'application/zip', upsert: false })
  if (error) fallo(`«${title}»: no se pudo subir el contenido (${doc.id}): ${error.message}`)
  const { error: e1 } = await sb.from('document_versions').insert({ id, document_id: doc.id, storage_path: ruta, size_bytes: datos.length, ...(numero ? { version_no: numero } : {}) })
  if (e1) {
    await sb.storage.from(BUCKET).remove([ruta]) // el ZIP recién subido, que ninguna versión usa
    fallo(`«${title}»: no se registró la versión${e1.code === '23505' ? ' porque alguien ha guardado otra entretanto' : ''}: ${e1.message}`)
  }
  const { data, error: e2 } = await sb.storage.from(BUCKET).download(ruta)
  if (e2 || !Buffer.from(await data.arrayBuffer()).equals(datos)) fallo(`«${title}»: lo subido no coincide con el fichero local.`)
}

async function escribir(sb, user, ctx, orden, args) {
  const si = args.includes('--si')
  const opcion = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] ?? fallo(`Falta la carpeta tras ${n}.`) : null)
  const de = opcion('--de')
  const en = opcion('--en')
  const base = Number(opcion('--base'))
  const a = args.filter((x, k) => !['--si', '--de', '--en', '--base'].includes(x) && !['--de', '--en', '--base'].includes(args[k - 1]))
  const hecho = (t) => console.log(`${si ? '✓' : '(simulación)'} ${t}`)
  if (orden === 'crear-carpeta') {
    if (!a[0]) fallo('Indica el nombre de la carpeta.')
    const padre = en ? buscarCarpeta(ctx, en) : null
    if (ctx.carpetas.some((c) => c.parent_folder_id === (padre?.id ?? null) && norm(c.name) === norm(a[0]))) fallo(`Ya existe la carpeta «${a[0]}» ahí.`)
    if (ctx.orgs.length !== 1) fallo('Hay varias organizaciones: crea la carpeta desde el editor.')
    if (si) await q(sb.from('folders').insert({ org_id: ctx.orgs[0].id, name: a[0], parent_folder_id: padre?.id ?? null }).select().single())
    return hecho(`carpeta «${a[0]}» en ${padre ? rutaCarpeta(ctx, padre.id) : ctx.orgs[0].name}`)
  }
  if (orden === 'mover-carpeta' || orden === 'renombrar-carpeta') {
    const carpeta = buscarCarpeta(ctx, a[0])
    if (!a[1]) fallo('Falta el destino o el nombre nuevo.')
    const mover = orden === 'mover-carpeta'
    const padre = mover && a[1] !== '/' ? buscarCarpeta(ctx, a[1]) : null
    for (let p = padre; p; p = ctx.carpetas.find((c) => c.id === p.parent_folder_id)) if (p.id === carpeta.id) fallo('Una carpeta no puede ir dentro de sí misma.')
    const cambio = mover ? { parent_folder_id: padre?.id ?? null } : { name: a[1] }
    if (si && (await q(sb.from('folders').update(cambio).eq('id', carpeta.id).select('id'))).length !== 1) fallo('Sin permiso para cambiar esa carpeta.')
    return hecho(`${mover ? 'mover' : 'renombrar'} carpeta «${rutaCarpeta(ctx, carpeta.id)}» → ${a[1]}`)
  }
  if (orden === 'subir') {
    const carpeta = buscarCarpeta(ctx, a[0])
    const plan = []
    for (const f of a.slice(1)) {
      if (!existsSync(f)) fallo(`No existe ${f}`)
      const { course } = await abrirProyecto(f)
      const t = course.course.title
      if (ctx.docs.some((d) => d.folder_id === carpeta.id && norm(d.title) === norm(t)) || plan.some((p) => norm(p.t) === norm(t))) fallo(`«${t}» ya está en «${carpeta.name}»: mueve antes el anterior.`)
      plan.push({ f, t, slug: course.course.id })
    }
    if (!plan.length) fallo('Indica al menos un fichero .scormproj.')
    for (const p of plan) {
      if (si) await subirNuevo(sb, carpeta, p.f, p.t, p.slug)
      hecho(`subir «${p.t}» a «${carpeta.name}»`)
    }
    return
  }
  if (orden === 'actualizar') {
    const carpeta = buscarCarpeta(ctx, a[0])
    if (!Number.isInteger(base) || base < 1) fallo('Indica con --base la versión de la nube de la que parten los ficheros.')
    const plan = []
    for (const f of a.slice(1)) {
      if (!existsSync(f)) fallo(`No existe ${f}`)
      const { course } = await abrirProyecto(f)
      const docs = ctx.docs.filter((d) => d.folder_id === carpeta.id && norm(d.title) === norm(course.course.title))
      if (docs.length !== 1 || plan.some((p) => p.d === docs[0])) fallo(`«${course.course.title}»: ${docs.length ? 'está repetido' : 'no está'} en «${carpeta.name}».`)
      const u = (await versiones(sb, docs[0].id)).at(-1)
      if (u.version_no !== base) fallo(`«${docs[0].title}» va por la v${u.version_no} (${quien(ctx, u.created_by)}, ${fecha(u.created_at)}), no por la v${base}.`)
      await exigirLibre(sb, user, ctx, docs[0])
      plan.push({ f, d: docs[0] })
    }
    if (!plan.length) fallo('Indica al menos un fichero .scormproj.')
    for (const { f, d } of plan) {
      if (si) await subirVersion(sb, carpeta, d, d.title, f, base + 1)
      hecho(`«${d.title}»: v${base} → v${base + 1}`)
    }
    return
  }
  if (orden === 'limpiar') {
    const carpeta = buscarCarpeta(ctx, a[0])
    let n = 0, bytes = 0
    for (const d of ctx.docs.filter((x) => x.folder_id === carpeta.id)) {
      const vs = await versiones(sb, d.id)
      const porDia = new Map() // de más antigua a más reciente: queda la última de cada día
      for (const v of vs) porDia.set(new Date(v.created_at).toLocaleDateString('sv-SE'), v)
      const quedan = new Set([...porDia.values()].slice(-MAX_VERSIONES))
      const sobran = vs.filter((v) => !quedan.has(v))
      if (!quedan.has(vs.at(-1))) fallo(`«${d.title}»: la última versión no puede sobrar.`)
      if (!sobran.length) continue
      if (si) {
        const { data, error } = await sb.storage.from(BUCKET).remove(sobran.map((v) => v.storage_path))
        if (error || data.length !== sobran.length) fallo(`«${d.title}»: solo se borraron ${data?.length ?? 0} de ${sobran.length} ficheros. ${error?.message ?? ''}`)
        const filas = await q(sb.from('document_versions').delete().in('id', sobran.map((v) => v.id)).select('id'))
        if (filas.length !== sobran.length) fallo(`«${d.title}»: solo se quitaron ${filas.length} de ${sobran.length} versiones.`)
      }
      n += sobran.length
      bytes += sobran.reduce((t, v) => t + v.size_bytes, 0)
      hecho(`«${d.title}»: ${vs.length} versiones → ${quedan.size} (${[...quedan].map((v) => `v${v.version_no} ${new Date(v.created_at).toLocaleDateString('es-ES', { day: 'numeric', month: 'numeric' })}`).join(', ')})`)
    }
    return hecho(`${n} versiones borradas en «${rutaCarpeta(ctx, carpeta.id)}», ${kb(bytes)} libres`)
  }
  const destino = buscarCarpeta(ctx, a[1])
  let docs
  if (orden === 'mover-todo') {
    const origen = buscarCarpeta(ctx, a[0])
    docs = ctx.docs.filter((d) => d.folder_id === origen.id)
  } else docs = [buscarDoc(de ? { ...ctx, docs: ctx.docs.filter((d) => d.folder_id === buscarCarpeta(ctx, de).id) } : ctx, a[0])]
  if (docs.some((d) => d.folder_id === destino.id)) fallo('Origen y destino son la misma carpeta.')
  for (const d of docs) await exigirLibre(sb, user, ctx, d)
  for (const d of docs) {
    if (si) await moverDoc(sb, d, destino)
    hecho(`mover «${d.title}»: ${rutaCarpeta(ctx, d.folder_id)} → ${destino.name}`)
  }
}

// ---------------------------------------------------------------- órdenes
const [orden, ...args] = process.argv.slice(2)

async function main() {
  if (!orden || orden === 'ayuda' || orden === '-h') {
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').match(/Uso:\n([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, ''))
    return
  }
  if (orden === 'comparar') {
    // Sin conexión: compara dos ficheros locales (.scormproj o course.json).
    const abrir = async (f) => (f.endsWith('.json') ? { course: JSON.parse(readFileSync(f, 'utf8')), assets: {} } : abrirProyecto(f))
    if (args.length < 2) fallo('Uso: comparar <A> <B>')
    informeDiff(await abrir(args[0]), await abrir(args[1]), args[0], args[1])
    return
  }

  const { sb, user } = await conectar()

  if (orden === 'yo') {
    console.log(`Sesión iniciada como ${user.email}`)
    const mem = await q(sb.from('memberships').select('org_id, role').eq('user_id', user.id))
    const orgs = await q(sb.from('organizations').select('id, name'))
    for (const m of mem) console.log(`  organización «${orgs.find((o) => o.id === m.org_id)?.name ?? m.org_id}»: ${m.role}`)
    const acc = await q(sb.from('folder_access').select('folder_id, role').eq('user_id', user.id))
    const carpetas = await q(sb.from('folders').select('id, name'))
    for (const a of acc) console.log(`  carpeta «${carpetas.find((c) => c.id === a.folder_id)?.name ?? a.folder_id}»: ${a.role}`)
    if (!mem.length && orgs.length) console.log(`  lector global: ve ${orgs.length} organizaciones y ${carpetas.length} carpetas (solo lectura: para escribir, el propietario debe añadirla al equipo)`)
    else if (!mem.length) console.log('  (no ve ninguna organización: falta darla de alta en scormeditor.global_readers)')
    return
  }

  const ctx = await contexto(sb)

  if (['crear-carpeta', 'mover-carpeta', 'renombrar-carpeta', 'mover', 'mover-todo', 'subir', 'actualizar', 'limpiar'].includes(orden)) return escribir(sb, user, ctx, orden, args)

  if (orden === 'listar') {
    const filtro = norm(args.join(' '))
    for (const o of ctx.orgs) {
      const docs = ctx.docs.filter((d) => d.org_id === o.id && (!filtro || norm(d.title).includes(filtro) || norm(rutaCarpeta(ctx, d.folder_id)).includes(filtro)))
      if (!docs.length) continue
      console.log(`\n■ ${o.name}`)
      const porCarpeta = new Map()
      for (const d of docs) {
        const r = rutaCarpeta(ctx, d.folder_id)
        if (!porCarpeta.has(r)) porCarpeta.set(r, [])
        porCarpeta.get(r).push(d)
      }
      for (const [r, ds] of [...porCarpeta].sort()) {
        console.log(`  ▸ ${r}`)
        for (const d of ds) {
          const vs = await versiones(sb, d.id)
          const u = vs.at(-1)
          console.log(`     · ${d.title}  — v${u?.version_no ?? '?'} · ${fecha(u?.created_at)} · ${quien(ctx, u?.created_by)} · ${kb(u?.size_bytes)}`)
        }
      }
    }
    return
  }

  if (orden === 'exportar') {
    // Para analizar la evolución: metadatos de todas las versiones + course.json
    // de la primera y la última de cada documento (incluidos los de BORRADOS).
    const filtro = norm(args.join(' '))
    const base = join(CACHE, 'analisis')
    for (const d of ctx.docs) {
      const carpeta = rutaCarpeta(ctx, d.folder_id)
      if (filtro && !norm(d.title).includes(filtro) && !norm(carpeta).includes(filtro)) continue
      const vs = await versiones(sb, d.id)
      if (!vs.length) continue
      const dir = join(base, d.id)
      mkdirSync(dir, { recursive: true })
      const meta = {
        titulo: d.title,
        carpeta,
        slug: d.course_slug,
        versiones: vs.map((v) => ({ v: v.version_no, fecha: v.created_at, autor: quien(ctx, v.created_by), kb: Math.round(v.size_bytes / 1024) })),
      }
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 1))
      // «Base» = última versión antes de la primera subida de otra persona que no
      // sea quien sube lo generado (jarruego): lo más parecido a «lo entregado».
      const generador = vs[0].created_by
      const k = vs.findIndex((v) => v.created_by !== generador)
      const baseV = k > 0 ? vs[k - 1] : vs[0]
      meta.base = baseV.version_no
      writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta, null, 1))
      for (const v of new Set([vs[0], baseV, vs.at(-1)])) {
        const f = join(dir, `v${v.version_no}.json`)
        if (!existsSync(f)) writeFileSync(f, JSON.stringify(await leerCourseJson(sb, v.storage_path)))
      }
      console.log(`✓ ${carpeta} · ${d.title} (v${vs[0].version_no} y v${vs.at(-1).version_no})`)
    }
    return
  }

  // --de "<carpeta>": el mismo título puede estar también en una subcarpeta OLD.
  const iDe = args.indexOf('--de')
  const [, deCarpeta] = iDe >= 0 ? args.splice(iDe, 2) : []
  const doc = buscarDoc(deCarpeta ? { ...ctx, docs: ctx.docs.filter((d) => d.folder_id === buscarCarpeta(ctx, deCarpeta).id) } : ctx, args[0])
  const vs = await versiones(sb, doc.id)
  if (!vs.length) fallo('El documento no tiene versiones.')
  const porNumero = (n) => vs.find((v) => v.version_no === Number(n)) ?? fallo(`No existe la versión ${n} (hay ${vs[0].version_no}–${vs.at(-1).version_no}).`)

  if (orden === 'versiones') {
    console.log(`${doc.title}  [${rutaCarpeta(ctx, doc.folder_id)}]`)
    for (const v of vs) console.log(`  v${v.version_no}  ${fecha(v.created_at)}  ${quien(ctx, v.created_by)}  ${kb(v.size_bytes)}`)
    return
  }

  if (orden === 'descargar') {
    const v = args[1] ? porNumero(args[1]) : vs.at(-1)
    console.log(`✓ ${await bajarVersion(sb, doc, v)}`)
    return
  }

  if (orden === 'diff') {
    const iLocal = args.indexOf('--local')
    if (iLocal >= 0) {
      const local = resolve(args[iLocal + 1] ?? fallo('Falta el fichero tras --local.'))
      if (!existsSync(local)) fallo(`No existe ${local}`)
      const resto = args.slice(1).filter((_, k) => k + 1 !== iLocal && k + 1 !== iLocal + 1)
      const vB = resto[0] ? porNumero(resto[0]) : vs.at(-1)
      const B = await abrirProyecto(await bajarVersion(sb, doc, vB))
      informeDiff(await abrirProyecto(local), B, `local ${local.replace(RAIZ, '.')}`, `nube v${vB.version_no} (${fecha(vB.created_at)}, ${quien(ctx, vB.created_by)})`)
      return
    }
    if (vs.length < 2 && !args[1]) fallo('Solo hay una versión; usa --local para comparar con un fichero.')
    const vA = args[1] ? porNumero(args[1]) : vs.at(-2)
    const vB = args[2] ? porNumero(args[2]) : vs.at(-1)
    const A = await abrirProyecto(await bajarVersion(sb, doc, vA))
    const B = await abrirProyecto(await bajarVersion(sb, doc, vB))
    informeDiff(A, B, `v${vA.version_no} (${fecha(vA.created_at)}, ${quien(ctx, vA.created_by)})`, `v${vB.version_no} (${fecha(vB.created_at)}, ${quien(ctx, vB.created_by)})`)
    return
  }

  fallo(`Orden desconocida: ${orden}. Usa «ayuda».`)
}

main().catch((e) => fallo(e?.message ?? String(e)))
