import type Database from 'better-sqlite3';
import { openStorage } from './storage/schema';
import { ParsedTour, RawMessageContext, StoredTourRecord } from './types/tour';

export class TourDatabase {
  private readonly db: Database.Database;

  public constructor(dbPath: string) {
    this.db = openStorage(dbPath);
  }

  public saveTour(
    context: RawMessageContext,
    parsed: ParsedTour,
    matchedFilters: boolean,
    offerIndex = 0
  ): number | null {
    const statement = this.db.prepare(`
      INSERT OR IGNORE INTO tours (source_channel, message_id, offer_index, raw_text, parsed_json, matched_filters)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const result = statement.run(
      context.sourceChannel,
      context.messageId,
      offerIndex,
      context.text,
      JSON.stringify(parsed),
      matchedFilters ? 1 : 0
    );

    if (result.changes === 0) {
      return null;
    }

    return Number(result.lastInsertRowid);
  }

  public hasNotification(tourId: number): boolean {
    const row = this.db.prepare('SELECT id FROM sent_notifications WHERE tour_id = ?').get(tourId) as { id: number } | undefined;
    return Boolean(row);
  }

  public markNotificationSent(tourId: number): void {
    this.db.prepare('INSERT OR IGNORE INTO sent_notifications (tour_id) VALUES (?)').run(tourId);
  }

  public listTours(limit = 50): StoredTourRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tours ORDER BY created_at DESC LIMIT ?')
      .all(limit) as StoredTourRecord[];
    return rows;
  }

  public close(): void {
    this.db.close();
  }
}
