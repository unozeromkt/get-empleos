/**
 * Habilidad que la IA revisó contra el CV original sin encontrar respaldo.
 * Conserva el estado `not_found` (cuenta como 0 y como brecha si es
 * indispensable); matchType "unknown" solo distingue la etiqueta del informe.
 */
export function isReviewedWithoutEvidence(r: { type: string; status: string; matchType: string }) {
  return r.type === "skill" && r.status === "not_found" && r.matchType === "unknown";
}
