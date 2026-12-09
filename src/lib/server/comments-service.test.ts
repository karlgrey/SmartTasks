import { describe, it, expect } from 'vitest';
import {
	addComment,
	deleteComment,
	requestCommentDelete,
	withdrawCommentDelete,
	confirmCommentDelete,
	rejectCommentDelete
} from './comments-service';
import { createTask, getTask } from './tasks-service';
import { createProject } from './projects-service';
import { createUser } from './auth';
import { testDb, seedUsers } from './test-utils';
import { deleteTask } from './tasks-service';
import { commentEvents } from './db/schema';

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

describe('delete requests (#1546)', () => {
	function status(fn: () => unknown): number | null {
		try {
			fn();
		} catch (e) {
			return (e as { status: number }).status;
		}
		return null;
	}
	function setup() {
		const db = testDb();
		const { micha, claude } = seedUsers(db);
		const other = createUser(db, { name: 'Anderer', type: 'ai' });
		const t = createTask(db, micha, { title: 'T' });
		const { comment: aiC } = addComment(db, claude, t.id, 'KI-Text geheim');
		const events = () => getTask(db, micha, t.id).commentEvents;
		return { db, micha, claude, other, t, aiC, events };
	}

	it('normal comments have deleteRequest null', () => {
		const { db, micha, t } = setup();
		expect(getTask(db, micha, t.id).comments[0].deleteRequest).toBeNull();
		const { comment } = addComment(db, micha, t.id, 'x');
		expect(comment.deleteRequest).toBeNull();
	});

	it('AI files a request on its own comment', () => {
		const { db, micha, claude, t, aiC, events } = setup();
		const { comment, task } = requestCommentDelete(db, claude, t.id, aiC.id, '  falsch gepostet ');
		expect(comment.deleteRequest).toEqual({
			reason: 'falsch gepostet',
			requestedBy: claude.id,
			requestedAt: expect.any(String)
		});
		expect(comment).not.toHaveProperty('deleteReason');
		expect(task.id).toBe(t.id);
		expect(getTask(db, micha, t.id).comments[0].deleteRequest?.reason).toBe('falsch gepostet');
		expect(events()).toMatchObject([
			{ commentId: aiC.id, userId: claude.id, action: 'delete_requested', reason: 'falsch gepostet' }
		]);
	});

	it('AI may file a request on a comment of another AI user', () => {
		const { db, other, t, aiC } = setup();
		const { comment } = requestCommentDelete(db, other, t.id, aiC.id, 'doppelt');
		expect(comment.deleteRequest?.requestedBy).toBe(other.id);
	});

	it('rejects requests on human comments (403, nothing changed)', () => {
		const { db, micha, claude, t, events } = setup();
		const { comment } = addComment(db, micha, t.id, 'Mensch');
		expect(status(() => requestCommentDelete(db, claude, t.id, comment.id, 'x'))).toBe(403);
		expect(getTask(db, micha, t.id).comments.every((c) => c.deleteRequest === null)).toBe(true);
		expect(events()).toHaveLength(0);
	});

	it('humans cannot file requests (403)', () => {
		const { db, micha, t, aiC } = setup();
		expect(status(() => requestCommentDelete(db, micha, t.id, aiC.id, 'x'))).toBe(403);
	});

	it('rejects empty, whitespace and non-string reasons with 400', () => {
		const { db, claude, t, aiC } = setup();
		expect(status(() => requestCommentDelete(db, claude, t.id, aiC.id, ''))).toBe(400);
		expect(status(() => requestCommentDelete(db, claude, t.id, aiC.id, '   '))).toBe(400);
		// @ts-expect-error invalid type on purpose
		expect(status(() => requestCommentDelete(db, claude, t.id, aiC.id, 5))).toBe(400);
		// @ts-expect-error invalid type on purpose
		expect(status(() => requestCommentDelete(db, claude, t.id, aiC.id, undefined))).toBe(400);
	});

	it('a second request is 409', () => {
		const { db, claude, other, t, aiC } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		expect(status(() => requestCommentDelete(db, claude, t.id, aiC.id, 'b'))).toBe(409);
		expect(status(() => requestCommentDelete(db, other, t.id, aiC.id, 'b'))).toBe(409);
	});

	it('requester withdraws: columns cleared, body untouched, event written', () => {
		const { db, micha, claude, t, aiC, events } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		const { comment } = withdrawCommentDelete(db, claude, t.id, aiC.id);
		expect(comment.deleteRequest).toBeNull();
		const c = getTask(db, micha, t.id).comments[0];
		expect(c.deleteRequest).toBeNull();
		expect(c.body).toBe('KI-Text geheim');
		expect(events().map((e) => [e.action, e.reason])).toEqual([
			['delete_requested', 'a'],
			['delete_withdrawn', null]
		]);
	});

	it('withdraw by another AI or a human is 403; without request 409', () => {
		const { db, micha, claude, other, t, aiC } = setup();
		expect(status(() => withdrawCommentDelete(db, claude, t.id, aiC.id))).toBe(409);
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		expect(status(() => withdrawCommentDelete(db, other, t.id, aiC.id))).toBe(403);
		expect(status(() => withdrawCommentDelete(db, micha, t.id, aiC.id))).toBe(403);
		expect(getTask(db, micha, t.id).comments[0].deleteRequest).not.toBeNull();
	});

	it('human confirms: comment gone, events stay, no event holds the comment text', () => {
		const { db, micha, claude, t, aiC, events } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'falsch');
		const { comment } = confirmCommentDelete(db, micha, t.id, aiC.id);
		expect(comment.id).toBe(aiC.id);
		expect(getTask(db, micha, t.id).comments).toHaveLength(0);
		const ev = events();
		expect(ev.map((e) => [e.action, e.userId])).toEqual([
			['delete_requested', claude.id],
			['delete_confirmed', micha.id]
		]);
		expect(JSON.stringify(ev)).not.toContain('KI-Text geheim');
	});

	it('AI cannot confirm or reject (403), comment stays', () => {
		const { db, micha, claude, other, t, aiC } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		expect(status(() => confirmCommentDelete(db, other, t.id, aiC.id))).toBe(403);
		expect(status(() => confirmCommentDelete(db, claude, t.id, aiC.id))).toBe(403);
		expect(status(() => rejectCommentDelete(db, claude, t.id, aiC.id))).toBe(403);
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
		expect(getTask(db, micha, t.id).comments[0].deleteRequest).not.toBeNull();
	});

	it('human rejects: request gone, comment stays, event written', () => {
		const { db, micha, claude, t, aiC, events } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		const { comment } = rejectCommentDelete(db, micha, t.id, aiC.id);
		expect(comment.deleteRequest).toBeNull();
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
		expect(events().map((e) => e.action)).toEqual(['delete_requested', 'delete_rejected']);
		expect(events()[1].userId).toBe(micha.id);
	});

	it('confirm/reject without an open request is 409', () => {
		const { db, micha, t, aiC } = setup();
		expect(status(() => confirmCommentDelete(db, micha, t.id, aiC.id))).toBe(409);
		expect(status(() => rejectCommentDelete(db, micha, t.id, aiC.id))).toBe(409);
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
	});

	it('direct delete by AI stays 403 even with an open request', () => {
		const { db, micha, claude, t, aiC } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		expect(status(() => deleteComment(db, claude, t.id, aiC.id))).toBe(403);
		expect(getTask(db, micha, t.id).comments).toHaveLength(1);
	});

	it('direct delete by a human with an open request writes delete_confirmed', () => {
		const { db, micha, claude, t, aiC, events } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		deleteComment(db, micha, t.id, aiC.id);
		expect(events().map((e) => e.action)).toEqual(['delete_requested', 'delete_confirmed']);
	});

	it('direct delete without a request writes no event', () => {
		const { db, micha, t, aiC, events } = setup();
		deleteComment(db, micha, t.id, aiC.id);
		expect(events()).toHaveLength(0);
	});

	it('deleteTask works with comment_events present', () => {
		const { db, micha, claude, t, aiC } = setup();
		requestCommentDelete(db, claude, t.id, aiC.id, 'a');
		deleteTask(db, micha, t.id);
		expect(db.select().from(commentEvents).all()).toHaveLength(0);
	});

	it('foreign private tasks are 404; unknown comments and other-task comments too', () => {
		const { db, micha, claude, t, aiC } = setup();
		const ulf = createUser(db, { name: 'Ulf', type: 'human' });
		const priv = createProject(db, micha, { name: 'Privat', ownerId: micha.id });
		const pt = createTask(db, micha, { title: 'geheim', projectId: priv.id });
		const { comment: pc } = addComment(db, micha, pt.id, 'x');
		// AI users see all projects; foreign-private is hidden from other humans (404)
		expect(status(() => requestCommentDelete(db, ulf, pt.id, pc.id, 'x'))).toBe(404);
		expect(status(() => withdrawCommentDelete(db, ulf, pt.id, pc.id))).toBe(404);
		expect(status(() => confirmCommentDelete(db, ulf, pt.id, pc.id))).toBe(404);
		expect(status(() => rejectCommentDelete(db, ulf, pt.id, pc.id))).toBe(404);
		expect(status(() => requestCommentDelete(db, claude, 999, aiC.id, 'x'))).toBe(404);
		expect(status(() => requestCommentDelete(db, claude, t.id, 999, 'x'))).toBe(404);
		expect(status(() => requestCommentDelete(db, claude, pt.id, aiC.id, 'x'))).toBe(404); // comment of another task
	});
});
