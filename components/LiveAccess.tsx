"use client";
import { Field, inputCls } from "./ui";

export function LiveAccess({ value, onChange }: { value: string; onChange: (code: string) => void }) {
  return (
    <div className="no-print my-4 max-w-md text-left">
      <Field label="Код доступа к исследованиям" hint="Используйте код от владельца приложения. Никогда не вводите ключи API.">
        <input type="password" autoComplete="off" maxLength={128} value={value}
          className={inputCls} onChange={(e) => onChange(e.target.value)} />
      </Field>
    </div>
  );
}
