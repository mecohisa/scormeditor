import { getSupabase, CLOUD_BUCKET } from './client'
import type { CloudOrganization, CloudDocument, CloudDocumentVersion, EffectiveRole } from './types'

function requireSupabase() {
  return getSupabase().then((s) => {
    if (!s) throw new Error('La nube no está configurada en este editor.')
    return s
  })
}

/** Tu rol EFECTIVO sobre un documento concreto: 'owner' (administras la
 *  organización), 'editor'/'viewer' (concesión de `folder_access` sobre la
 *  carpeta que lo contiene) o null (sin acceso — no debería ocurrir si el
 *  documento se pudo listar/abrir, pero un documento sin carpeta es siempre
 *  null para quien no sea owner). Es el mismo cálculo que hace el servidor
 *  en cada política RLS (`scormeditor.document_role`), expuesto para que el
 *  cliente pueda decidir qué mostrar (p. ej. el botón «Tomar el control»,
 *  ver `src/cloud/watch.ts`) sin adivinar ni duplicar la lógica. */
export async function documentRole(documentId: string): Promise<EffectiveRole> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase.rpc('document_role', { p_document_id: documentId })
  if (error) throw error
  return (data as EffectiveRole) ?? null
}

export async function listOrganizations(): Promise<CloudOrganization[]> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase.from('organizations').select('*').order('name')
  if (error) throw error
  return data
}

/** Crea la organización y te hace `owner` (RPC: ver comentario en la migración sobre por qué no es un INSERT directo). */
export async function createOrganization(name: string, slug: string): Promise<string> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase.rpc('create_organization', { p_name: name, p_slug: slug })
  if (error) throw error
  return data as string
}

/** Documentos vivos (sin papelera) de una organización, más recientes primero. */
export async function listDocuments(orgId: string): Promise<CloudDocument[]> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase
    .from('documents')
    .select('*')
    .eq('org_id', orgId)
    .is('deleted_at', null)
    .order('updated_at', { ascending: false })
  if (error) throw error
  return data
}

export async function getLatestVersion(documentId: string): Promise<CloudDocumentVersion | null> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase
    .from('document_versions')
    .select('*')
    .eq('document_id', documentId)
    .order('version_no', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (error) throw error
  return data
}

export async function downloadVersionBlob(storagePath: string): Promise<Blob> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase.storage.from(CLOUD_BUCKET).download(storagePath)
  if (error) throw error
  return data
}

/**
 * Sube una versión nueva de un documento ya existente. La ruta de Storage usa
 * un id de versión generado en el cliente (no `version_no`, que lo asigna un
 * trigger en el servidor y no se conoce todavía cuando hace falta subir el
 * blob) — así se sube primero al Storage y se registra la fila después, sin
 * ida y vuelta extra. Si el registro en Postgres fallara tras subir el
 * blob, queda un objeto huérfano en Storage (caso raro, sin limpieza
 * automática todavía).
 */
export async function uploadVersion(orgId: string, documentId: string, blob: Blob): Promise<string> {
  const supabase = await requireSupabase()
  const versionId = crypto.randomUUID()
  const storagePath = `${orgId}/${documentId}/${versionId}.zip`
  const { error: upErr } = await supabase.storage.from(CLOUD_BUCKET).upload(storagePath, blob, {
    contentType: 'application/zip',
    upsert: false,
  })
  if (upErr) throw upErr
  const { error: dbErr } = await supabase
    .from('document_versions')
    .insert({ id: versionId, document_id: documentId, storage_path: storagePath, size_bytes: blob.size })
  if (dbErr) throw dbErr
  return versionId
}

/** Crea el documento (fila) y sube su primera versión. Devuelve el id del documento y de esa versión. */
export async function createCloudDocument(opts: {
  orgId: string
  folderId: string | null
  title: string
  courseSlug: string
  blob: Blob
}): Promise<{ documentId: string; versionId: string }> {
  const supabase = await requireSupabase()
  const { data: doc, error: docErr } = await supabase
    .from('documents')
    .insert({ org_id: opts.orgId, folder_id: opts.folderId, title: opts.title, course_slug: opts.courseSlug })
    .select()
    .single()
  if (docErr) throw docErr
  const versionId = await uploadVersion(opts.orgId, doc.id, opts.blob)
  return { documentId: doc.id as string, versionId }
}

/** Mueve un documento a otra carpeta (o a «sin carpeta» con `null`). */
export async function moveDocumentToFolder(documentId: string, folderId: string | null): Promise<void> {
  const supabase = await requireSupabase()
  const { error } = await supabase.from('documents').update({ folder_id: folderId }).eq('id', documentId)
  if (error) throw error
}

export async function renameDocument(documentId: string, title: string): Promise<void> {
  const supabase = await requireSupabase()
  const { error } = await supabase.from('documents').update({ title }).eq('id', documentId)
  if (error) throw error
}

/** Papelera: no borra en firme, solo marca `deleted_at` (se oculta de `listDocuments`). */
export async function trashDocument(documentId: string): Promise<void> {
  const supabase = await requireSupabase()
  const { error } = await supabase
    .from('documents')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', documentId)
  if (error) throw error
}

/** Varios a la papelera de una vez. Si alguno no se pudo marcar (RLS lo omite sin dar error), falla. */
export async function trashDocuments(documentIds: string[]): Promise<void> {
  if (!documentIds.length) return
  const supabase = await requireSupabase()
  const { data, error } = await supabase
    .from('documents')
    .update({ deleted_at: new Date().toISOString() })
    .in('id', documentIds)
    .select('id')
  if (error) throw error
  if (data.length < documentIds.length)
    throw new Error('No se han podido eliminar todos los proyectos de la carpeta, así que la carpeta no se ha borrado. Los eliminados están en la papelera.')
}

/** Documentos en la papelera de una organización, más recientes primero. */
export async function listTrashedDocuments(orgId: string): Promise<CloudDocument[]> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase
    .from('documents')
    .select('*')
    .eq('org_id', orgId)
    .not('deleted_at', 'is', null)
    .order('updated_at', { ascending: false })
  if (error) throw error
  return data
}

/** Saca un documento de la papelera (vuelve a aparecer en `listDocuments`). */
export async function restoreDocument(documentId: string): Promise<void> {
  const supabase = await requireSupabase()
  const { error } = await supabase.from('documents').update({ deleted_at: null }).eq('id', documentId)
  if (error) throw error
}

export async function listVersions(documentId: string): Promise<CloudDocumentVersion[]> {
  const supabase = await requireSupabase()
  const { data, error } = await supabase.from('document_versions').select('*').eq('document_id', documentId)
  if (error) throw error
  return data
}

/**
 * Borra el documento EN FIRME: primero los ZIP de Storage (Postgres no los
 * conoce, así que un `ON DELETE CASCADE` sobre `document_versions` no los
 * tocaría) y después la fila (que arrastra sus versiones por cascade).
 * Irreversible — solo lo permite RLS al owner.
 */
export async function purgeDocument(documentId: string): Promise<void> {
  const supabase = await requireSupabase()
  const versions = await listVersions(documentId)
  if (versions.length > 0) {
    const { error: storageErr } = await supabase.storage.from(CLOUD_BUCKET).remove(versions.map((v) => v.storage_path))
    if (storageErr) throw storageErr
  }
  const { error } = await supabase.from('documents').delete().eq('id', documentId)
  if (error) throw error
}

/**
 * Vacía la papelera: borra en firme los documentos `ids` (los que la persona ha visto y
 * confirmado). Relee cada uno justo antes, para no borrar lo que otro acabe de restaurar.
 * Uno que falle no detiene al resto; devuelve cuántos han fallado.
 */
export async function emptyTrash(ids: string[], onProgress?: (done: number) => void): Promise<number> {
  const supabase = await requireSupabase()
  let failed = 0
  for (const [i, id] of ids.entries()) {
    onProgress?.(i)
    try {
      const { data, error } = await supabase.from('documents').select('deleted_at').eq('id', id).maybeSingle()
      if (error) throw error
      if (data?.deleted_at) await purgeDocument(id)
    } catch (e) {
      failed++
      console.warn('[nube] No se pudo vaciar de la papelera', id, e)
    }
  }
  return failed
}

/** Días que un proyecto pasa en la papelera antes de borrarse en firme. */
export const TRASH_DAYS = 30

/** Hora del servidor (la de emisión de la sesión, como mucho una hora atrasada): el
 *  borrado en firme no puede depender del reloj de este ordenador. */
async function serverNow(): Promise<number | null> {
  const supabase = await requireSupabase()
  const { data } = await supabase.auth.getSession()
  const payload = data.session?.access_token.split('.')[1]
  if (!payload) return null
  const iat = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))).iat
  return typeof iat === 'number' ? iat * 1000 : null
}

/**
 * Borra en firme lo que lleva más de `TRASH_DAYS` en la papelera. La lanza el editor de
 * un owner al abrir ☁ Nube: Postgres no puede borrar los ZIP de Storage por su cuenta.
 * Lo que falle se reintenta la próxima vez.
 */
export async function purgeExpiredTrash(orgId: string): Promise<void> {
  const now = await serverNow()
  if (now === null) return
  const limit = now - TRASH_DAYS * 86_400_000
  for (const d of await listTrashedDocuments(orgId)) {
    if (!d.deleted_at || Date.parse(d.deleted_at) >= limit) continue
    try {
      await purgeDocument(d.id)
    } catch (e) {
      console.warn('[nube] No se pudo vaciar de la papelera', d.id, e)
    }
  }
}
