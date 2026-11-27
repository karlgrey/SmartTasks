import { and, eq } from 'drizzle-orm';
import type { Db } from './db';
import { tasks, comments } from './db/schema';
import { ServiceError } from './errors';
import type { SafeUser } from './auth';
import type { CommentDTO, TaskDTO } from '$lib/types';
import { assertTaskVisible } from './visibility';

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
	return { comment, task };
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
		tx.delete(comments).where(eq(comments.id, commentId)).run();
		return tx.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).returning().get();
	});
	return { comment, task };
}
