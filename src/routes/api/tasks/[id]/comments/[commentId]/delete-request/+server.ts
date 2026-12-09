import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { db } from '$lib/server/db';
import { run, requireUser } from '$lib/server/api-utils';
import { requestCommentDelete, withdrawCommentDelete } from '$lib/server/comments-service';
import { emit } from '$lib/server/events';

// Löschantrag stellen (#1546): nur KI-User, nur auf Kommentare von KI-Usern.
export const POST: RequestHandler = ({ locals, params, request }) =>
	run(async () => {
		const user = requireUser(locals);
		const body = await request.json().catch(() => ({}));
		const { comment, task } = requestCommentDelete(
			db, user, Number(params.id), Number(params.commentId), body?.reason
		);
		emit({ type: 'comment.updated', task, comment });
		return json(comment, { status: 201 });
	});

// Antrag zurückziehen: nur der Antragsteller.
export const DELETE: RequestHandler = ({ locals, params }) =>
	run(() => {
		const user = requireUser(locals);
		const { comment, task } = withdrawCommentDelete(db, user, Number(params.id), Number(params.commentId));
		emit({ type: 'comment.updated', task, comment });
		return json(comment);
	});
