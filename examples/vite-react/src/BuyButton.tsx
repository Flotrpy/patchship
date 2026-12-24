export function BuyButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      data-testid="buy"
      className="ml-0 rounded bg-black px-4 py-2 text-white"
      onClick={onClick}
    >
      Add to basket
    </button>
  );
}
