import { describe, it, expect } from 'vitest';
import { addComment, deleteComment } from './comments-service';
import { createTask, getTask } from './tasks-service';
import { createProject } from './projects-service';
import { createUser } from './auth';
import { testDb, seedUsers } from './test-utils';

describe('addComment', () => {
	it('adds a comment, bumps the task updatedAt, and returns both', () => {
		const db = testDb();
		const { micha, claude } = seedUsers(db);
		const t = createTask(db, micha, { title: 'Discuss' });
		const { comment, task } = addComment(db, claude, t.id, 'Result: done, see attachment.');
		expect(comment.authorId).toBe(claude.id);
		expect(comment.body).toBe('Result: done, see attachment.');
		expect(task.updatedAt >= t.updatedAt).toBe(true);
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
	});

	it('rejects empty bodies and missing tasks', () => {
		const db = testDb();
		const { micha } = seedUsers(db);
		const t = createTask(db, micha, { title: 'x' });
		expect(() => addComment(db, micha, t.id, '  ')).toThrowError('body is required');
		expect(() => addComment(db, micha, 999, 'hi')).toThrowError('task not found');
	});

	it('rejects non-string bodies instead of throwing a TypeError', () => {
		const db = testDb();
		const { micha } = seedUsers(db);
		const t = createTask(db, micha, { title: 'x' });
		// @ts-expect-error invalid type on purpose
		expect(() => addComment(db, micha, t.id, 5)).toThrowError('body is required');
	});
});

describe('private projects', () => {
	function privateSetup() {
		const db = testDb();
		const { micha, claude } = seedUsers(db);
		const ulf = createUser(db, { name: 'Ulf', type: 'human' });
		const priv = createProject(db, micha, { name: 'Privat', ownerId: micha.id });
		const t = createTask(db, micha, { title: 'geheim', projectId: priv.id });
		return { db, micha, claude, ulf, priv, t };
	}

	it('rejects comments on tasks in foreign private projects with 404', () => {
		const { db, ulf, t } = privateSetup();
		expect(() => addComment(db, ulf, t.id, 'hi')).toThrowError('task not found');
	});

	it('rejects deleting comments on tasks in foreign private projects with 404', () => {
		const { db, micha, ulf, t } = privateSetup();
		const { comment } = addComment(db, micha, t.id, 'geheim');
		expect(() => deleteComment(db, ulf, t.id, comment.id)).toThrowError('task not found');
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
	});
});

describe('deleteComment', () => {
	it('deletes a single comment, keeps the others, bumps the task updatedAt', () => {
		const db = testDb();
		const { micha, claude } = seedUsers(db);
		const t = createTask(db, micha, { title: 'Discuss' });
		const { comment: keep } = addComment(db, claude, t.id, 'keep me');
		const { comment: drop, task: before } = addComment(db, claude, t.id, 'delete me');
		const { comment, task } = deleteComment(db, micha, t.id, drop.id);
		expect(comment.id).toBe(drop.id);
		expect(task.id).toBe(t.id);
		expect(task.updatedAt >= before.updatedAt).toBe(true);
		const remaining = getTask(db, micha, t.id).comments;
		expect(remaining.map((c) => c.id)).toEqual([keep.id]);
	});

	it('rejects AI users with 403 and leaves the comment in place', () => {
		const db = testDb();
		const { micha, claude } = seedUsers(db);
		const t = createTask(db, micha, { title: 'x' });
		const { comment } = addComment(db, claude, t.id, 'mine');
		expect(() => deleteComment(db, claude, t.id, comment.id)).toThrowError(
			'AI users cannot delete comments'
		);
		try {
			deleteComment(db, claude, t.id, comment.id);
		} catch (e) {
			expect((e as { status: number }).status).toBe(403);
		}
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
	});

	it('returns 404 for unknown comments, unknown tasks and comments of another task', () => {
		const db = testDb();
		const { micha } = seedUsers(db);
		const a = createTask(db, micha, { title: 'a' });
		const b = createTask(db, micha, { title: 'b' });
		const { comment } = addComment(db, micha, a.id, 'on a');
		expect(() => deleteComment(db, micha, a.id, 999)).toThrowError('comment not found');
		expect(() => deleteComment(db, micha, 999, comment.id)).toThrowError('task not found');
		expect(() => deleteComment(db, micha, b.id, comment.id)).toThrowError('comment not found');
		expect(getTask(db, micha, a.id).comments).toHaveLength(1);
	});
});
