import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { CheckCircle2, X } from 'lucide-react';

interface ToastOptions {
  /** shown instead of the check mark */
  icon?: ReactNode;
  /** makes the message a button, e.g. to open what it is about */
  onClick?: () => void;
}

interface ToastItem extends ToastOptions {
  id: number;
  message: string;
}

const ToastContext = createContext<(message: string, options?: ToastOptions) => void>(() => {});

let nextId = 1;

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);

  const dismiss = useCallback((id: number) => setItems((list) => list.filter((t) => t.id !== id)), []);
  const show = useCallback(
    (message: string, options: ToastOptions = {}) => {
      const id = nextId++;
      setItems((list) => [...list, { id, message, ...options }]);
      setTimeout(() => dismiss(id), options.onClick ? 7000 : 4000);
    },
    [dismiss],
  );

  return (
    <ToastContext.Provider value={show}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4">
        {items.map((t) => (
          <div
            key={t.id}
            className="pointer-events-auto flex w-full max-w-sm items-center gap-3 rounded-lg bg-slate-900 px-4 py-3 text-sm text-white shadow-lg"
          >
            {t.icon ?? <CheckCircle2 className="size-4 shrink-0 text-emerald-400" aria-hidden />}
            {t.onClick ? (
              <button
                type="button"
                onClick={() => {
                  dismiss(t.id);
                  t.onClick?.();
                }}
                className="min-w-0 flex-1 text-left hover:underline"
              >
                {t.message}
              </button>
            ) : (
              <span className="flex-1">{t.message}</span>
            )}
            <button type="button" onClick={() => dismiss(t.id)} aria-label="Dismiss" className="text-slate-400 hover:text-white">
              <X className="size-4" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export const useToast = () => useContext(ToastContext);
