"use client";

import { useTransition } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Loader2, X } from "lucide-react";

import { AGE_OPTIONS, GENDER_OPTIONS, LEVEL_OPTIONS } from "@/lib/directory/filters";

interface CityOption {
  value: string;
  label: string;
  total: number;
}

/**
 * Filtros rápidos del listado. Cada cambio actualiza la URL, así la página
 * sigue siendo un server component y el filtro se puede compartir o recargar.
 */
export function CandidateFilters({ cities }: { cities: CityOption[] }) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();

  const current = {
    city: params.get("city") ?? "",
    gender: params.get("gender") ?? "",
    age: params.get("age") ?? "",
    level: params.get("level") ?? "",
  };
  const active = Object.values(current).some(Boolean);

  const update = (changes: Record<string, string>) => {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    next.delete("page"); // un filtro nuevo vuelve a la primera página
    const qs = next.toString();
    startTransition(() => router.push(qs ? `${pathname}?${qs}` : pathname));
  };

  const selectClass = (value: string) =>
    `text-sm rounded-xl border px-3 py-2 min-h-[40px] focus:outline-none focus:ring-2 focus:ring-brand-blue/30 ${
      value ? "border-brand-blue bg-brand-blue/5 text-brand-navy font-medium" : "border-gray-200 bg-white text-gray-600"
    }`;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="sr-only" htmlFor="filter-city">Ciudad</label>
      <select
        id="filter-city"
        value={current.city}
        onChange={(e) => update({ city: e.target.value })}
        className={selectClass(current.city)}
      >
        <option value="">Todas las ciudades</option>
        {cities.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label} ({c.total})
          </option>
        ))}
      </select>

      <label className="sr-only" htmlFor="filter-gender">Género</label>
      <select
        id="filter-gender"
        value={current.gender}
        onChange={(e) => update({ gender: e.target.value })}
        className={selectClass(current.gender)}
      >
        <option value="">Género: todos</option>
        {GENDER_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>

      <label className="sr-only" htmlFor="filter-age">Edad</label>
      <select
        id="filter-age"
        value={current.age}
        onChange={(e) => update({ age: e.target.value })}
        className={selectClass(current.age)}
      >
        <option value="">Edad: todas</option>
        {AGE_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>

      <label className="sr-only" htmlFor="filter-level">Nivel educativo</label>
      <select
        id="filter-level"
        value={current.level}
        onChange={(e) => update({ level: e.target.value })}
        className={selectClass(current.level)}
      >
        <option value="">Nivel: todos</option>
        {LEVEL_OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>

      {active && (
        <button
          type="button"
          onClick={() => update({ city: "", gender: "", age: "", level: "" })}
          className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-brand-blue px-2 py-2"
        >
          <X className="w-3.5 h-3.5" />
          Limpiar filtros
        </button>
      )}

      {pending && <Loader2 className="w-4 h-4 animate-spin text-brand-blue" aria-label="Filtrando" />}
    </div>
  );
}
