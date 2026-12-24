/** Server components are not replaced, so nothing is recorded for them. */
export function provide(): void {}

export function swappable<T>(_id: string, _name: string, original: T): T {
  return original;
}
