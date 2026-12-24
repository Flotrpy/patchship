import { BuyButton } from "../../components/BuyButton";

export default function About() {
  return (
    <main>
      <h1 className="text-3xl font-bold">About us</h1>
      <BuyButton product="Yirgacheffe" cents={1600} tags={[]}>
        <em>About page child</em>
      </BuyButton>
    </main>
  );
}
