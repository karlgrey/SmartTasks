import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { run, requireUser } from '$lib/server/api-utils';
import { deleteComment } from '$lib/server/comments-service';
import { emit } from '$lib/server/events';

export const DELETE: RequestHandler = ({ locals, params }) =>
	run(() => {
		const user = requireUser(locals);
		const { comment, task } = deleteComment(db, user, Number(params.id), Number(params.commentId));
		emit({ type: 'comment.deleted', task, comment });
		return json({ ok: true });
	});
