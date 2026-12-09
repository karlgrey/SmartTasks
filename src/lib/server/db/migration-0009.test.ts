import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { readdirSync, readFileSync } from 'node:fs';

// 0009_comment_delete_requests.sql (#1546): drei Spalten an comments und die neue
// Tabelle comment_events — ohne bestehende Daten anzufassen.
function applyMigration(db: Database.Database, file: string) {
	const sql = readFileSync(`drizzle/${file}`, 'utf-8').replace(/--> statement-breakpoint/g, '');
	db.exec(sql);
}

function dbBefore0009() {
	const db = new Database(':memory:');
	db.pragma('foreign_keys = ON');
	for (const f of readdirSync('drizzle').filter((f) => f.endsWith('.sql') && f < '0009').sort())
		applyMigration(db, f);
	return db;
}

describe('migration 0009: comment delete requests', () => {
	it('keeps existing comments with NULL in the new columns', () => {
		const db = dbBefore0009();
		db.prepare(`INSERT INTO users (name, type, color) VALUES ('Micha', 'human', '#6b7280')`).run();
		db.prepare(
			`INSERT INTO tasks (title, description, status, created_by, created_at, updated_at) VALUES ('Alt', '', 'To Do', 1, 'x', 'x')`
		).run();
		db.prepare(`INSERT INTO comments (task_id, author_id, body, created_at) VALUES (1, 1, 'Hallo', 'x')`).run();
		applyMigration(db, '0009_comment_delete_requests.sql');

		const c = db
			.prepare('SELECT body, delete_requested_by, delete_reason, delete_requested_at FROM comments')
			.get() as Record<string, unknown>;
		expect(c).toEqual({
			body: 'Hallo',
			delete_requested_by: null,
			delete_reason: null,
			delete_requested_at: null
		});
		expect(db.prepare('SELECT count(*) AS n FROM comment_events').get()).toEqual({ n: 0 });
		db.close();
	});

	it('creates comment_events with its columns', () => {
		const db = dbBefore0009();
		applyMigration(db, '0009_comment_delete_requests.sql');
		const cols = (db.prepare(`PRAGMA table_info(comment_events)`).all() as { name: string }[]).map((c) => c.name);
		expect(cols).toEqual(
			expect.arrayContaining(['id', 'task_id', 'comment_id', 'user_id', 'action', 'reason', 'created_at'])
		);
		db.close();
	});
});
