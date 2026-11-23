// Solo rutas internas: evita salir del portal desde enlaces de autenticación.
export function safeRedirectPath(value: string | null, fallback = "/dashboard"): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || /[\\\u0000-\u0020]/.test(value)) {
    return fallback;
  }
  return value;
}
