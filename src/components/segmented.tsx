"use client";

import { useId } from "react";

export function Segmented<T extends string | number>({ options, value, onChange, label }: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1 self-start rounded-lg bg-sf2 p-1">
      {options.map((o) => (
        <label key={o.value} className="cursor-pointer">
          <input type="radio" name={name} checked={value === o.value} onChange={() => onChange(o.value)} className="peer sr-only" />
          <span className={`inline-block rounded-md px-3 py-1.5 text-sm peer-focus-visible:outline-2 peer-focus-visible:outline-acc ${value === o.value ? "bg-sf font-medium shadow-sm" : "text-mut"}`}>
            {o.label}
          </span>
        </label>
      ))}
    </div>
  );
}
