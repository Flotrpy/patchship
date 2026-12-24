"use client";

import Image from "next/image";
import Link from "next/link";
import { type ReactNode, useEffect, useId, useState } from "react";
import { formatPrice } from "../lib/price";
import styles from "./BuyButton.module.css";
import { useTheme } from "./theme";

interface Props {
  product: string;
  cents: number;
  tags: string[];
  children: ReactNode;
}

export function BuyButton({ product, cents, tags, children }: Props) {
  const [count, setCount] = useState(0);
  const [ready, setReady] = useState(false);
  const id = useId();
  const theme = useTheme();
  useEffect(() => setReady(true), []);
  return (
    <section data-testid="card" data-ready={ready} aria-labelledby={id}>
      <h2 id={id}>
        {product} {formatPrice(cents)}
      </h2>
      <button
        type="button"
        data-testid="buy"
        className={`${styles.button} ml-0`}
        onClick={() => setCount((now) => now + 1)}
      >
        Add to basket
      </button>
      <p data-testid="count">In your basket: {count}</p>
      <p data-testid="seen-theme">The button sees: {theme.name}</p>
      <p data-testid="tags">{tags.join(", ")}</p>
      <div data-testid="child">{children}</div>
      <Image src="/beans.svg" alt="Coffee beans" width={48} height={48} unoptimized />
      <Link href={product === "Huila" ? "/about" : "/"} data-testid="link">
        Other page
      </Link>
    </section>
  );
}
