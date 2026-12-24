import { BuyButton } from "../components/BuyButton";
import { ThemeToggle } from "../components/ThemeToggle";

export default function Home() {
  return (
    <main>
      <h1 className="text-3xl font-bold">Coffee beans</h1>
      <BuyButton product="Huila" cents={1450} tags={["washed", "2026"]}>
        <em>Rendered on the server</em>
      </BuyButton>
      <ThemeToggle />
    </main>
  );
}
