import type { CloudFolder } from './types'

/**
 * Árbol de carpetas de la nube. La lista llega plana y filtrada por RLS: cada
 * carpeta tiene su propio acceso, así que se puede ver una subcarpeta sin ver
 * la carpeta que la contiene. Esas «huérfanas» se tratan como de primer nivel
 * para que nunca queden inalcanzables.
 */
export function visibleParentId(folders: CloudFolder[], folder: CloudFolder): string | null {
  return folders.some((f) => f.id === folder.parent_folder_id) ? folder.parent_folder_id : null
}

/** Carpetas directamente dentro de `parentId` (`null` = primer nivel). */
export function childFolders(folders: CloudFolder[], parentId: string | null): CloudFolder[] {
  return folders.filter((f) => visibleParentId(folders, f) === parentId)
}

/** Cadena desde el primer nivel hasta la carpeta, ella incluida. */
export function folderChain(folders: CloudFolder[], folderId: string | null): CloudFolder[] {
  const chain: CloudFolder[] = []
  let current = folders.find((f) => f.id === folderId)
  // `includes`: el servidor no impide un ciclo (dos personas moviendo a la vez).
  while (current && !chain.includes(current)) {
    chain.unshift(current)
    const parentId = current.parent_folder_id
    current = folders.find((f) => f.id === parentId)
  }
  return chain
}

/** «Curso / OLD»: con subcarpetas, el nombre suelto ya no identifica la carpeta. */
export function folderPath(folders: CloudFolder[], folderId: string | null): string {
  return folderChain(folders, folderId).map((f) => f.name).join(' / ')
}

/** Destinos válidos para mover `folder`: ni ella misma ni nada de lo que contiene. */
export function folderMoveTargets(folders: CloudFolder[], folder: CloudFolder): CloudFolder[] {
  return folders.filter((f) => !folderChain(folders, f.id).some((c) => c.id === folder.id))
}
