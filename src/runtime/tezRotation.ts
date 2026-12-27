/** Least recently attempted first. A failed attempt consumes its turn, not the next one. */
export class TezRotation {
  private readonly turns = new Map<string, number>();
  private sequence = 0;

  ordered<T>(items: T[], key: (item: T) => string) {
    const rank = (item: T) => this.turns.get(key(item)) ?? 0;
    return items.sort((a, b) => rank(a) - rank(b));
  }

  attempted(key: string) {
    this.turns.delete(key);
    this.turns.set(key, ++this.sequence);
    if (this.turns.size > 16_384) this.turns.delete(this.turns.keys().next().value!);
  }
}
