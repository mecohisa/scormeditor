/**
 * Traduce los errores de la nube (Supabase: Postgres, Storage, Auth, red) a un
 * mensaje que entienda quien edita, en vez del texto técnico en inglés
 * («new row violates row-level security policy», «Failed to fetch»…). El
 * detalle original se conserva entre paréntesis al final, por si hay que
 * diagnosticarlo.
 */
export function cloudErrorMessage(e: unknown, extra = ''): string {
  // `extra`: texto propio de quien llama (p. ej. «tu trabajo sigue a salvo…»),
  // que va antes del detalle técnico para que este quede siempre al final.
  const raw = e instanceof Error ? e.message : typeof e === 'object' && e && 'message' in e
    ? String((e as { message: unknown }).message) : String(e)
  const code = typeof e === 'object' && e ? String((e as { code?: unknown; statusCode?: unknown }).code ?? (e as { statusCode?: unknown }).statusCode ?? '') : ''
  const t = raw.toLowerCase()
  const detalle = (extra ? `\n\n${extra}` : '') + (raw ? `\n\n(Detalle técnico: ${raw})` : '')

  // Las políticas RLS rechazan la escritura: no tienes permiso de edición.
  if (t.includes('row-level security') || code === '42501' || code === '403' || t.includes('permission denied')) {
    return 'No tienes permiso de edición para hacer este cambio en la nube: tu acceso a esta carpeta es ' +
      'de solo lectura. Pide a la persona propietaria de la organización que te dé acceso de ' +
      'edición a la carpeta («Gestionar quién tiene acceso a esta carpeta», en ☁ Nube) y vuelve a intentarlo.' + detalle
  }
  // Sesión caducada o cerrada en otra pestaña.
  if (t.includes('jwt') || t.includes('not authenticated') || t.includes('invalid refresh token') || code === '401') {
    return 'Tu sesión de la nube ha caducado. Vuelve a entrar desde ☁ Nube y reinténtalo.' + detalle
  }
  // Sin conexión o servidor inaccesible.
  if (t.includes('failed to fetch') || t.includes('networkerror') || t.includes('network request failed') || t.includes('load failed')) {
    return 'No hay conexión con la nube. Comprueba tu conexión a internet y reinténtalo.' + detalle
  }
  // Tamaño máximo del archivo superado.
  if (t.includes('maximum allowed size') || t.includes('payload too large') || code === '413') {
    return 'El proyecto es demasiado grande para subirlo a la nube. Reduce el tamaño de imágenes, audios o vídeos y reinténtalo.' + detalle
  }
  return (raw || 'Error desconocido.') + (extra ? `\n\n${extra}` : '')
}
