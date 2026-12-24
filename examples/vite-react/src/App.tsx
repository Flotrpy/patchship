import { lazy, Suspense, useState } from "react";
import { BuyButton } from "./BuyButton";

const Details = lazy(() => import("./Details"));

export function App() {
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <h1 className="text-3xl font-bold">Coffee beans</h1>
      <p className="my-4 text-gray-700">One kilo, roasted this week.</p>
      <BuyButton onClick={() => setCount(count + 1)} />
      <p data-testid="count">In your basket: {count}</p>
      <button type="button" className="underline" onClick={() => setOpen(true)}>
        Show details
      </button>
      {open && (
        <Suspense fallback={<p>Loading</p>}>
          <Details />
        </Suspense>
      )}
    </main>
  );
}
