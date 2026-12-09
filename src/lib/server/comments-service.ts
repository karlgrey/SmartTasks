import { and, eq } from 'drizzle-orm';
import type { Db } from './db';
import { tasks, comments, commentEvents, users } from './db/schema';
import { ServiceError } from './errors';
import type { SafeUser } from './auth';
import type { CommentDTO, TaskDTO, CommentEventAction } from '$lib/types';
import { assertTaskVisible } from './visibility';

type CommentRow = typeof comments.$inferSelect;

// Roh-Spalten des Löschantrags (#1546) werden nie flach ausgeliefert.
export function toCommentDTO(row: CommentRow): CommentDTO {
	const { deleteRequestedBy, deleteReason, deleteRequestedAt, ...rest } = row;
	return {
		...rest,
		deleteRequest:
			deleteRequestedBy !== null && deleteReason !== null && deleteRequestedAt !== null
				? { reason: deleteReason, requestedBy: deleteRequestedBy, requestedAt: deleteRequestedAt }
				: null
	};
}

export function addComment(
	db: Db,
	user: SafeUser,
	taskId: number,
	body: string
): { comment: CommentDTO; task: TaskDTO } {
	if (typeof body !== 'string' || !body.trim()) throw new ServiceError(400, 'body is required');
	const existing = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
	if (!existing) throw new ServiceError(404, 'task not found');
	assertTaskVisible(db, user, existing);
	const now = new Date().toISOString();
	const comment = db
		.insert(comments)
		.values({ taskId, authorId: user.id, body: body.trim(), createdAt: now })
		.returning()
		.get();
	const task = db
		.update(tasks)
		.set({ updatedAt: now })
		.where(eq(tasks.id, taskId))
		.returning()
		.get();
	return { comment: toCommentDTO(comment), task };
}

// Delete a single comment (#1370). Same guard order as deleteTask: unknown or
// invisible task → 404, AI user → 403; a comment of another task counts as unknown.
export function deleteComment(
	db: Db,
	user: SafeUser,
	taskId: number,
	commentId: number
): { comment: CommentDTO; task: TaskDTO } {
	const existing = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
	if (!existing) throw new ServiceError(404, 'task not found');
	assertTaskVisible(db, user, existing);
	if (user.type === 'ai') throw new ServiceError(403, 'AI users cannot delete comments');
	const comment = db
		.select()
		.from(comments)
		.where(and(eq(comments.id, commentId), eq(comments.taskId, taskId)))
		.get();
	if (!comment) throw new ServiceError(404, 'comment not found');
	const now = new Date().toISOString();
	const task = db.transaction((tx) => {
		if (comment.deleteRequestedBy !== null) {
			// offener Löschantrag wird durch das Löschen bestätigt (#1546)
			writeEvent(tx, taskId, commentId, user.id, 'delete_confirmed', null, now);
		}
		tx.delete(comments).where(eq(comments.id, commentId)).run();
		return tx.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).returning().get();
	});
	return { comment: toCommentDTO(comment), task };
}

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

function writeEvent(
	tx: Tx,
	taskId: number,
	commentId: number,
	userId: number,
	action: CommentEventAction,
	reason: string | null,
	createdAt: string
) {
	// Der Kommentartext wird bewusst nie kopiert (nur die Begründung des Antrags).
	tx.insert(commentEvents).values({ taskId, commentId, userId, action, reason, createdAt }).run();
}

// Gemeinsame Guards der Löschantrag-Funktionen: Task unbekannt/unsichtbar → 404.
function loadTask(db: Db, user: SafeUser, taskId: number) {
	const existing = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
	if (!existing) throw new ServiceError(404, 'task not found');
	assertTaskVisible(db, user, existing);
}

function loadComment(db: Db, taskId: number, commentId: number): CommentRow {
	const comment = db
		.select()
		.from(comments)
		.where(and(eq(comments.id, commentId), eq(comments.taskId, taskId)))
		.get();
	if (!comment) throw new ServiceError(404, 'comment not found');
	return comment;
}

// Schreibt den neuen Antrags-Zustand (oder null-Spalten) samt Event, bumpt den Task.
function applyRequestChange(
	db: Db,
	user: SafeUser,
	taskId: number,
	commentId: number,
	set: Partial<Pick<CommentRow, 'deleteRequestedBy' | 'deleteReason' | 'deleteRequestedAt'>>,
	action: CommentEventAction,
	reason: string | null
): { comment: CommentDTO; task: TaskDTO } {
	const now = new Date().toISOString();
	return db.transaction((tx) => {
		const row = tx.update(comments).set(set).where(eq(comments.id, commentId)).returning().get();
		writeEvent(tx, taskId, commentId, user.id, action, reason, now);
		const task = tx.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).returning().get();
		return { comment: toCommentDTO(row), task };
	});
}

const CLEARED = { deleteRequestedBy: null, deleteReason: null, deleteRequestedAt: null } as const;

// Löschantrag einer KI (#1546): nur auf Kommentare von KI-Usern (auch fremder).
export function requestCommentDelete(
	db: Db,
	user: SafeUser,
	taskId: number,
	commentId: number,
	reason: string
): { comment: CommentDTO; task: TaskDTO } {
	loadTask(db, user, taskId);
	if (user.type !== 'ai')
		throw new ServiceError(403, 'only AI users file delete requests; humans delete directly');
	if (typeof reason !== 'string' || !reason.trim()) throw new ServiceError(400, 'reason is required');
	const comment = loadComment(db, taskId, commentId);
	const author = db.select().from(users).where(eq(users.id, comment.authorId)).get();
	if (author?.type !== 'ai')
		throw new ServiceError(403, 'delete requests are only allowed on comments by AI users');
	if (comment.deleteRequestedBy !== null) throw new ServiceError(409, 'delete request already open');
	const text = reason.trim();
	const now = new Date().toISOString();
	return applyRequestChange(
		db, user, taskId, commentId,
		{ deleteRequestedBy: user.id, deleteReason: text, deleteRequestedAt: now },
		'delete_requested', text
	);
}

export function withdrawCommentDelete(
	db: Db,
	user: SafeUser,
	taskId: number,
	commentId: number
): { comment: CommentDTO; task: TaskDTO } {
	loadTask(db, user, taskId);
	const comment = loadComment(db, taskId, commentId);
	if (comment.deleteRequestedBy === null) throw new ServiceError(409, 'no open delete request');
	if (comment.deleteRequestedBy !== user.id)
		throw new ServiceError(403, 'only the requester can withdraw a delete request');
	return applyRequestChange(db, user, taskId, commentId, CLEARED, 'delete_withdrawn', null);
}

export function confirmCommentDelete(
	db: Db,
	user: SafeUser,
	taskId: number,
	commentId: number
): { comment: CommentDTO; task: TaskDTO } {
	loadTask(db, user, taskId);
	if (user.type === 'ai') throw new ServiceError(403, 'AI users cannot confirm delete requests');
	const comment = loadComment(db, taskId, commentId);
	if (comment.deleteRequestedBy === null) throw new ServiceError(409, 'no open delete request');
	return deleteComment(db, user, taskId, commentId);
}

export function rejectCommentDelete(
	db: Db,
	user: SafeUser,
	taskId: number,
	commentId: number
): { comment: CommentDTO; task: TaskDTO } {
	loadTask(db, user, taskId);
	if (user.type === 'ai') throw new ServiceError(403, 'AI users cannot reject delete requests');
	const comment = loadComment(db, taskId, commentId);
	if (comment.deleteRequestedBy === null) throw new ServiceError(409, 'no open delete request');
	return applyRequestChange(db, user, taskId, commentId, CLEARED, 'delete_rejected', null);
}
